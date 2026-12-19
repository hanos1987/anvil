'use strict';
// Local model controller (server/pm.js drives it): wakes Qwen4 on its own GPU card for a PM turn, pauses the other jobs on
// that card when that is safe, and unloads the model after a quiet spell. Every side effect comes in through `deps`, so the
// tests run it with fakes (no GPU, no systemctl, no opencode). The design is in docs/local-model.md.
const os = require('os');
const path = require('path');

const MODEL_ID = 'local/qwen4-35b-a3b';
const HEALTH_MS = 2000;      // one /health or /slots request gives up after this long
const WAKE_POLL_MS = 1000;   // while the server loads, /health is asked this often
const IDLE_CHECK_MS = 30000; // how often the idle timer compares the last touch with the idle limit
const DEFAULT_IDLE_MIN = 20;
const MIN_IDLE_MIN = 1;
const MAX_IDLE_MIN = 240;
const LOG_TAIL_LINES = 12;
const THREADS = 12;          // -t for the server (the proven command)
const MEMORY_MAX = '44G';    // systemd memory limit for the server unit
// The message when the local model's file, server or card is not set (config.localModel.configured is false).
const NOT_SET_UP = 'The local model is not set up: ANVIL_LOCAL_GGUF, ANVIL_LOCAL_SERVER_BIN and ANVIL_LOCAL_GPU_UUID.';
// Jobs that are never paused: desktop and graphics processes. They only count as used memory.
const DESKTOP_RE = /Xorg|gnome-shell|firefox|chrome|discord|electron/i;
// A job's whole unit is frozen only when its cgroup is a dedicated service or scope that is not one of these.
const FREEZE_RE = /\.(service|scope)$/;
const NEVER_FREEZE_RE = [/^session-.*\.scope$/, /^user@/, /^init\.scope$/, /^anvil\.service$/, /tmux|terminal|vte|konsole/i];

// Builds the controller. `deps`: config, exec(cmd, args) -> {code, stdout, stderr}, fetch(url, opts), now(), setInterval,
// clearInterval, setTimeout, clearTimeout, fs (readFileSync, writeFileSync, renameSync, mkdirSync), killPid(pid, sig),
// log(msg), readCgroup(pid) -> string|null, and optionally selfPid and idleMinutes (a number or a getter for pm.local.idleMinutes).
function createLocalModel(deps) {
  const cfg = deps.config.localModel;
  const dir = path.join(deps.config.home, 'qwen4');
  const stateFile = path.join(dir, 'state.json');
  const logFile = path.join(dir, 'server.log');
  const baseURL = `http://127.0.0.1:${cfg.port}/v1`;
  const healthURL = `http://127.0.0.1:${cfg.port}/health`;
  const slotsURL = `http://127.0.0.1:${cfg.port}/slots`;
  const selfPid = deps.selfPid || process.pid;
  const ownService = `${cfg.unit}.service`;
  const log = deps.log || (() => {});
  if (cfg.effortBad) log(`ANVIL_LOCAL_EFFORT "${cfg.effortBad}" is not xhigh, high, low or off; using low.`);

  let state = 'off';
  let since = deps.now();
  let paused = []; // { pid, unit, name, proc, mib, how: 'freeze' | 'sigstop', since }
  let blocked = null;
  let wakeMs = null;
  let lastTouch = null;
  let inflight = null;  // the wake in progress (wake() is deduplicated while one runs)
  let releasing = null; // the release in progress
  let gen = 0;          // counts releases, so a wake still starting can see it was released
  let pollTimer = null;
  let idleTimer = null;
  let polling = false;
  const listeners = new Set();

  // The idle limit in minutes, 1 to 240. A getter (from the PM's setting) is read each time; junk falls back to the default.
  function idleMinutes() {
    const raw = typeof deps.idleMinutes === 'function' ? deps.idleMinutes() : deps.idleMinutes;
    const n = Number(raw === undefined || raw === null ? cfg.idleMinutes : raw);
    if (!Number.isFinite(n)) return DEFAULT_IDLE_MIN;
    return Math.min(MAX_IDLE_MIN, Math.max(MIN_IDLE_MIN, Math.round(n)));
  }

  function gb(mib) {
    return Math.round(mib / 1024);
  }

  function holderList(list) {
    return list.map((h) => `${h.name} (${gb(h.mib)} GB, ${h.unit ? `unit ${h.unit}` : `pid ${h.pid}`})`).join('; ');
  }

  // The name the owner reads for a job: its cgroup unit without .service or .scope (worker-16), else the process name (python3).
  function displayName(unit, proc) {
    return unit ? unit.replace(/\.(service|scope)$/, '') : proc;
  }

  // The card's name for the messages: its label when one is set (ANVIL_LOCAL_GPU_LABEL), else plain words.
  function cardName() {
    return cfg.gpuLabel ? `card ${cfg.gpuLabel}` : 'the card';
  }

  function blockedText(b) {
    const held = b.holders.length ? ` Held by ${holderList(b.holders)}.` : '';
    return `Qwen4 needs ${gb(b.needMiB)} GB free on ${cardName()} but only ${gb(b.freeMiB)} GB is free, so it did not start and nothing was paused or stopped.${held} Free the card, or tell me what to do.`;
  }

  // One plain sentence for the owner, for the banner and the PM's notices.
  function describe() {
    const pausedNote = paused.length ? `, paused: ${paused.map((p) => p.name).join(', ')}` : '';
    if (!cfg.configured) return NOT_SET_UP;
    switch (state) {
      case 'waking': return `Qwen4 is waking on ${cardName()}.`;
      case 'ready': return `Qwen4 is ready on ${cardName()}${pausedNote}; it unloads after ${idleMinutes()} idle minutes.`;
      case 'stopping': return 'Qwen4 is unloading.';
      case 'blocked': return blocked ? blockedText(blocked) : 'Qwen4 cannot start right now.';
      default: return 'Qwen4 is off; it wakes when you pick it or send a message.';
    }
  }

  function status() {
    const limit = idleMinutes();
    return {
      state,
      model: MODEL_ID,
      baseURL,
      since,
      wakeMs,
      idleMinutes: limit,
      idleAt: state === 'ready' && lastTouch !== null ? lastTouch + limit * 60000 : null,
      paused: paused.map((p) => ({ ...p })),
      blocked: blocked ? { ...blocked, holders: blocked.holders.map((h) => ({ ...h })) } : null,
      text: describe(),
    };
  }

  function emit() {
    const s = status();
    for (const fn of listeners) {
      try { fn(s); } catch (e) { log(`local model listener failed: ${e.message}`); }
    }
  }

  function setState(next) {
    if (next === state) return;
    state = next;
    since = deps.now();
    emit();
  }

  // Asks the wrapper for a command's result. It never throws: a missing binary counts as a failed command.
  async function run(cmd, args) {
    try {
      return await deps.exec(cmd, args);
    } catch (e) {
      return { code: 1, stdout: '', stderr: String(e && e.message ? e.message : e) };
    }
  }

  async function unitActive() {
    return (await run('systemctl', ['is-active', '--quiet', cfg.unit])).code === 0;
  }

  async function healthOk() {
    try {
      const res = await deps.fetch(healthURL, { signal: AbortSignal.timeout(HEALTH_MS) });
      return res.status === 200;
    } catch (e) {
      return false;
    }
  }

  // True when a slot is working, or when the answer cannot be read: an unknown server is treated as busy, so a turn is never cut.
  async function slotBusy() {
    try {
      const res = await deps.fetch(slotsURL, { signal: AbortSignal.timeout(HEALTH_MS) });
      if (res.status !== 200) return true;
      const slots = await res.json();
      if (!Array.isArray(slots)) return true;
      return slots.some((s) => s && s.is_processing);
    } catch (e) {
      return true;
    }
  }

  // The last path part of a process's cgroup (for example worker-16.service), or null.
  function unitOf(pid) {
    let p = null;
    try {
      p = deps.readCgroup(pid);
    } catch (e) {
      p = null;
    }
    if (!p) return null;
    return String(p).split('/').filter(Boolean).pop() || null;
  }

  // Our own server's processes and Anvil's own: never paused, never counted as holders.
  function isOurs(pid) {
    if (pid === selfPid) return true;
    const unit = unitOf(pid);
    return unit === ownService || unit === 'anvil.service';
  }

  function canFreeze(unit) {
    return !!unit && FREEZE_RE.test(unit) && !NEVER_FREEZE_RE.some((re) => re.test(unit));
  }

  // The card's memory and compute jobs, from nvidia-smi, for our card only. Null when the card cannot be read.
  async function gpuInfo() {
    const q = await run('nvidia-smi', ['-i', cfg.gpuUuid, '--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits']);
    if (q.code !== 0) return null;
    const [used, total] = q.stdout.trim().split(',').map((s) => Number(s.trim()));
    if (!Number.isFinite(used) || !Number.isFinite(total)) return null;
    const a = await run('nvidia-smi', ['--query-compute-apps=gpu_uuid,pid,process_name,used_memory', '--format=csv,noheader,nounits']);
    if (a.code !== 0) return null;
    const jobs = [];
    for (const line of a.stdout.split('\n')) {
      const cols = line.split(',').map((s) => s.trim());
      if (cols.length < 4 || cols[0] !== cfg.gpuUuid) continue;
      const pid = Number(cols[1]);
      if (!Number.isInteger(pid)) continue;
      const name = cols.slice(2, -1).join(',');
      const mib = Number(cols[cols.length - 1]);
      jobs.push({ pid, name: path.basename(name) || name, mib: Number.isFinite(mib) ? mib : 0 });
    }
    return { usedMiB: used, totalMiB: total, freeMiB: total - used, jobs };
  }

  function ensureDir() {
    try {
      deps.fs.mkdirSync(dir, { recursive: true });
      return true;
    } catch (e) {
      log(`could not make ${dir}: ${e.message}`);
      return false;
    }
  }

  // Saves the paused list (crash-safe: written before a pause, and after each change). False when it could not be saved.
  function saveState() {
    if (!ensureDir()) return false;
    try {
      const tmp = `${stateFile}.tmp`;
      deps.fs.writeFileSync(tmp, `${JSON.stringify({ paused, savedAt: deps.now() }, null, 2)}\n`);
      deps.fs.renameSync(tmp, stateFile);
      return true;
    } catch (e) {
      log(`could not save ${stateFile}: ${e.message}`);
      return false;
    }
  }

  function readState() {
    try {
      const data = JSON.parse(deps.fs.readFileSync(stateFile, 'utf8'));
      return data && Array.isArray(data.paused) ? data.paused : [];
    } catch (e) {
      return [];
    }
  }

  function logTail() {
    try {
      const lines = deps.fs.readFileSync(logFile, 'utf8').trimEnd().split('\n');
      return lines.slice(-LOG_TAIL_LINES).join('\n');
    } catch (e) {
      return '';
    }
  }

  // Pauses one job: the whole unit when it can be frozen, else just its pid. Returns false when nothing could be paused.
  async function pauseRec(rec) {
    if (rec.how === 'freeze') {
      const r = await run('systemctl', ['freeze', rec.unit]);
      if (r.code === 0) return true;
      log(`systemctl freeze ${rec.unit} failed; sending SIGSTOP to pid ${rec.pid} instead`);
      rec.how = 'sigstop';
    }
    try {
      deps.killPid(rec.pid, 'SIGSTOP');
      return true;
    } catch (e) {
      log(`could not pause pid ${rec.pid} (${rec.name}): ${e.message}`);
      return false;
    }
  }

  // Records each job as paused, then pauses it. Desktop jobs and our own are left alone, as are small ones and any already paused.
  async function pauseJobs(info) {
    for (const job of info.jobs) {
      if (isOurs(job.pid) || DESKTOP_RE.test(job.name) || job.mib < cfg.pauseMinMiB) continue;
      if (paused.some((p) => p.pid === job.pid)) continue;
      const unit = unitOf(job.pid);
      const rec = { pid: job.pid, unit, name: displayName(unit, job.name), proc: job.name, mib: job.mib, how: canFreeze(unit) ? 'freeze' : 'sigstop', since: deps.now() };
      paused.push(rec);
      if (!saveState()) {
        paused.pop();
        return false;
      }
      emit();
      const ok = await pauseRec(rec);
      if (!ok) {
        paused = paused.filter((p) => p !== rec);
        saveState();
        emit();
      } else {
        log(`paused ${rec.name} (pid ${rec.pid}, ${rec.mib} MiB) by ${rec.how}`);
        saveState();
        emit();
      }
    }
    return true;
  }

  // Resumes one paused job. A pid that is gone is logged and skipped. Returns true when it was resumed.
  async function resumeRec(rec) {
    if (rec.how === 'freeze') {
      const r = await run('systemctl', ['thaw', rec.unit]);
      if (r.code === 0) return true;
      log(`systemctl thaw ${rec.unit} failed; trying SIGCONT on pid ${rec.pid}`);
    }
    try {
      deps.killPid(rec.pid, 'SIGCONT');
      return true;
    } catch (e) {
      log(`skipped pid ${rec.pid} (${rec.name}): ${e.message}`);
      return false;
    }
  }

  // Resumes everything paused. One bad pid never stops the others. Returns the names of the jobs resumed.
  async function resumeAll() {
    const list = paused;
    paused = [];
    saveState();
    const names = [];
    for (const rec of list) {
      if (await resumeRec(rec)) names.push(rec.name);
    }
    emit();
    return names;
  }

  function startArgs() {
    const env = [`HOME=${os.homedir()}`, 'CUDA_DEVICE_ORDER=PCI_BUS_ID', `CUDA_VISIBLE_DEVICES=${cfg.gpuUuid}`];
    const flags = [
      `--unit=${cfg.unit}`, '--collect',
      '-p', `MemoryMax=${MEMORY_MAX}`, '-p', 'OOMScoreAdjust=500', '-p', 'Nice=5', '-p', 'LimitNOFILE=65536',
      '-p', `StandardOutput=append:${logFile}`, '-p', `StandardError=append:${logFile}`,
      ...env.map((e) => `--setenv=${e}`),
    ];
    const server = [
      cfg.serverBin, '-m', cfg.gguf, '--alias', 'qwen4-35b-a3b', '--reasoning-effort', cfg.effort,
      '-ngl', '99', '--n-cpu-moe', String(cfg.cpuMoe), '--fit', 'off', '-fa', 'on', '-c', String(cfg.ctxSize),
      '-np', '1', '-t', String(THREADS), '--jinja', '--host', '127.0.0.1', '--port', String(cfg.port),
    ];
    return ['systemd-run', [...flags, ...server]];
  }

  function sleep(ms) {
    return new Promise((resolve) => deps.setTimeout(resolve, ms));
  }

  // Ends a failed wake: stops the unit when we started it, resumes what we paused, and goes off.
  async function failWake(reason, text, detail, started) {
    const hadPaused = paused.length > 0;
    if (started) await run('systemctl', ['stop', cfg.unit]);
    await resumeAll();
    setState('off');
    const note = hadPaused ? ' The paused jobs were resumed.' : '';
    return { ok: false, reason, text: `${text}${note}`, detail };
  }

  // The wake was released while it was starting: undo anything it did after the release, and leave the state to release.
  async function released(started) {
    if (started) await run('systemctl', ['stop', cfg.unit]);
    await resumeAll();
    return { ok: false, reason: 'start-failed', text: 'Qwen4 was unloaded before it finished starting.', detail: '' };
  }

  function okResult() {
    return { ok: true, wakeMs, paused: paused.map((p) => ({ ...p })), baseURL };
  }

  // The wake steps, in order (docs/local-model.md, "Wake / prioritize / sleep").
  async function doWake() {
    if (!cfg.configured) return { ok: false, reason: 'not-set-up', text: NOT_SET_UP, detail: '' };
    if (releasing) await releasing;
    const begun = deps.now();
    const myGen = gen;
    if (cfg.gpuUuid === cfg.displayGpuUuid) {
      return { ok: false, reason: 'no-gpu', text: 'Qwen4 cannot use the desktop card.', detail: 'ANVIL_LOCAL_GPU_UUID is the display card' };
    }
    if (await unitActive() && await healthOk()) {
      blocked = null;
      setState('ready');
      touch();
      startTimers();
      return okResult();
    }
    setState('waking');
    blocked = null;
    ensureDir();
    const active = await unitActive();
    // A unit that is already running counts as ours: a failed wake stops it, as the timeout rule says.
    let started = active;
    if (!active) {
      const info = await gpuInfo();
      if (gen !== myGen) return released(false);
      if (!info) return failWake('no-gpu', `Qwen4 cannot start: nvidia-smi could not read ${cardName()}.`, '', false);
      // Pausing frees no memory (a paused job keeps its VRAM), so when the card has too little free nothing is paused or stopped.
      if (info.freeMiB < cfg.needMiB) {
        const holders = info.jobs.filter((j) => !isOurs(j.pid)).map((j) => {
          const unit = unitOf(j.pid);
          return { pid: j.pid, name: displayName(unit, j.name), proc: j.name, mib: j.mib, unit };
        });
        blocked = { reason: 'no-room', needMiB: cfg.needMiB, freeMiB: info.freeMiB, holders };
        setState('blocked');
        return { ok: false, reason: 'no-room', text: blockedText(blocked), detail: '' };
      }
      if (!(await pauseJobs(info))) return failWake('start-failed', 'Qwen4 did not start: the paused list could not be saved.', '', false);
      if (gen !== myGen) return released(false);
      const [cmd, args] = startArgs();
      const start = await run(cmd, args);
      if (start.code !== 0) {
        const detail = [String(start.stderr || '').trim(), logTail()].filter(Boolean).join('\n');
        return failWake('start-failed', 'Qwen4 did not start.', detail, false);
      }
      started = true;
    }
    // Wait for /health (the unit may have been started before this call, so the wait runs either way).
    const deadline = deps.now() + cfg.wakeTimeoutMs;
    for (;;) {
      if (gen !== myGen) return released(started);
      if (await healthOk()) break;
      if (!(await unitActive())) return failWake('start-failed', 'Qwen4 stopped while it was starting.', logTail(), started);
      if (deps.now() >= deadline) {
        return failWake('timeout', `Qwen4 did not answer within ${Math.round(cfg.wakeTimeoutMs / 1000)} s.`, logTail(), started);
      }
      await sleep(WAKE_POLL_MS);
    }
    wakeMs = deps.now() - begun;
    setState('ready');
    touch();
    startTimers();
    log(`Qwen4 ready in ${Math.round(wakeMs / 1000)} s`);
    return okResult();
  }

  function wake() {
    if (!inflight) {
      inflight = doWake()
        .catch((e) => ({ ok: false, reason: 'start-failed', text: 'Qwen4 did not start.', detail: String(e && e.message ? e.message : e) }))
        .finally(() => { inflight = null; });
    }
    return inflight;
  }

  function touch() {
    lastTouch = deps.now();
  }

  // Polls while ready: a unit that has exited is released (its pauses resumed); new jobs on the card are paused.
  async function pollReady() {
    if (state !== 'ready' || polling) return;
    polling = true;
    try {
      if (!(await unitActive())) {
        log('Qwen4 unit has exited; resuming the paused jobs');
        await release('exited');
        return;
      }
      const info = await gpuInfo();
      if (info) await pauseJobs(info);
    } catch (e) {
      log(`local model poll failed: ${e.message}`);
    } finally {
      polling = false;
    }
  }

  // Unloads the model after the idle limit, unless a slot is still working.
  async function checkIdle() {
    if (state !== 'ready' || lastTouch === null) return;
    if (deps.now() - lastTouch < idleMinutes() * 60000) return;
    if (await slotBusy()) return;
    await release('idle');
  }

  function startTimers() {
    if (!pollTimer) pollTimer = deps.setInterval(() => { pollReady(); }, cfg.pollMs);
    if (!idleTimer) idleTimer = deps.setInterval(() => { checkIdle(); }, IDLE_CHECK_MS);
  }

  function stopTimers() {
    if (pollTimer) deps.clearInterval(pollTimer);
    if (idleTimer) deps.clearInterval(idleTimer);
    pollTimer = null;
    idleTimer = null;
  }

  // Stops the unit and resumes everything it paused. Safe when already off; resumes even if the stop fails.
  function release(why) {
    if (!releasing) {
      releasing = doRelease(why).finally(() => { releasing = null; });
    }
    return releasing;
  }

  async function doRelease(why) {
    gen++;
    stopTimers();
    setState('stopping');
    await run('systemctl', ['stop', cfg.unit]);
    const resumed = await resumeAll();
    blocked = null;
    lastTouch = null;
    setState('off');
    log(`Qwen4 released (${why}); resumed: ${resumed.join(', ') || 'none'}`);
    return { resumed };
  }

  // At server start: adopts a unit that is still running (it survives a restart), or resumes jobs left paused by a crash.
  async function recover() {
    const saved = readState();
    if (await unitActive()) {
      paused = saved.slice();
      setState('ready');
      touch();
      startTimers();
      log('Qwen4 unit is running; adopted it');
      return { adopted: true, resumed: [] };
    }
    if (saved.length) {
      paused = saved.slice();
      const resumed = await resumeAll();
      log(`Qwen4 unit is not running; resumed: ${resumed.join(', ') || 'none'}`);
      return { adopted: false, resumed };
    }
    return { adopted: false, resumed: [] };
  }

  // Clears the timers only. It does not release anything.
  function stop() {
    stopTimers();
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return { status, wake, touch, release, onChange, recover, stop };
}

// True when a PM model id runs on the local model.
function isLocalModel(id) {
  return typeof id === 'string' && id.startsWith('local/');
}

module.exports = { createLocalModel, isLocalModel };
