/**
 * voice-tts.js
 * Keeps the Pocket TTS process (server/voice-tts.py) running for Anvil's spoken replies, and talks to it.
 * Pocket is the first choice for speech: on the desktop GPU when the card has room, else on the CPU. When
 * neither is up, voice.js speaks with Kokoro in the voice child (voice-worker.js), which stays the last resort.
 *
 * Ladder: Pocket CUDA -> Pocket CPU -> unavailable (Kokoro). A process that dies in the middle of a request
 * rejects that request with `fallback` set, so voice.js can speak that sentence with Kokoro, and the process is
 * restarted one step down. In auto mode a process on the CPU (or none at all) is retried on the same timer and
 * backoff as the voice child's GPU retry, and only while voice is idle. The card guard moves Pocket to the CPU
 * when the card is too full. ANVIL_TTS=kokoro never starts the Python process.
 *
 * Protocol (newline-delimited JSON, see the header of voice-tts.py): requests go to its stdin, its answers come
 * from its stdout, and its logs go to stderr. Only this module reads that output.
 */
const { spawn } = require('child_process');
const vdev = require('./voice-device');

/** Pocket audio is 16-bit mono PCM. Samples are scaled to -1..1 for voice.js. */
const PCM_SCALE = 32768;
/** The engine name voice.js logs and speak() reports. */
const ENGINE = 'pocket';
/** Default sample rate, until the process says ready. */
const DEFAULT_RATE = 24000;
/** A process that has not said ready after this long is given up (ANVIL_TTS_START_MS overrides). */
const START_MS = 60000;
/** A process we stop is killed this long after its stdin closes, if it has not exited by then. */
const KILL_MS = 1000;
/** A process that was replaced keeps its last request for at most this long before it is stopped. */
const DRAIN_MS = 60000;
/** close() waits this long for the processes to exit. */
const CLOSE_MS = 3000;

/**
 * An error that tells voice.js to speak the sentence with Kokoro instead.
 * @param {string} message
 * @returns {Error} with `fallback` set to true
 */
function fallbackError(message) {
  const e = new Error(message);
  e.fallback = true;
  return e;
}

/**
 * Decode base64 16-bit little-endian PCM into floats between -1 and 1.
 * @param {string} b64
 * @returns {Float32Array}
 */
function decodePcm(b64) {
  const buf = Buffer.from(String(b64 || ''), 'base64');
  const out = new Float32Array(Math.floor(buf.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(2 * i) / PCM_SCALE;
  return out;
}

/**
 * Minutes for a log line, two decimals at most.
 * @param {number} ms
 * @returns {number}
 */
function minutes(ms) {
  return Number((ms / 60000).toFixed(2));
}

/**
 * Build the Pocket TTS supervisor. It starts nothing until start() is called, keeps one process in service,
 * and retries the better device on a timer. It never throws; a missing process just means speech uses Kokoro.
 * @param {object} [opts] - test seams and settings. log(msg); env; mode ('pocket'|'kokoro'); deviceMode; voice;
 *   python; script; hfHome; uuid; runSmi; guardMs; startMs; retryMs; idle() (true when voice is idle);
 *   systemd; ready (the files are in place); plan(device, systemd) (the launch plan)
 * @returns {{start: Function, speak: Function, cancel: Function, state: Function, retryState: Function, close: Function}}
 */
function create(opts = {}) {
  const env = opts.env || process.env;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const mode = opts.mode || vdev.ttsEngine(env);
  const devMode = opts.deviceMode || vdev.deviceMode(env);
  const voice = opts.voice || env.ANVIL_TTS_VOICE || vdev.TTS_VOICE;
  const python = opts.python || env.ANVIL_TTS_PYTHON || vdev.TTS_PYTHON;
  const script = opts.script || vdev.TTS_SCRIPT;
  const hfHome = opts.hfHome || vdev.POCKET_HF_HOME;
  // The card (ANVIL_VOICE_GPU). Null when none is set: Pocket then runs on the CPU and never retries the card.
  const uuid = opts.uuid || env.ANVIL_VOICE_GPU || vdev.DEFAULT_GPU || null;
  const runSmi = opts.runSmi || vdev.runSmi;
  const guardMs = opts.guardMs || vdev.GUARD_MS;
  const startMs = opts.startMs || Number(env.ANVIL_TTS_START_MS) || START_MS;
  const retryBase = opts.retryMs || vdev.retryBaseMs(env);
  const idle = opts.idle || (() => true);
  const useSystemd = opts.systemd !== undefined ? !!opts.systemd : env.ANVIL_VOICE_SYSTEMD !== '0';
  const installed = opts.ready !== undefined ? !!opts.ready : vdev.ttsReady({ python, script, hfHome });
  // Pocket runs only when it is asked for and its files are in place.
  const usable = mode === 'pocket' && installed;

  /**
   * The launch plan for a device (opts.plan is the test seam).
   * @param {'cuda'|'cpu'} dev
   * @param {boolean} systemd - start a CUDA process inside a systemd scope
   * @returns {object} plan for spawn
   */
  function planFor(dev, systemd) {
    if (opts.plan) return opts.plan(dev, systemd);
    return vdev.ttsPlan({ device: dev, env, uuid, voice, python, script, hfHome, systemd });
  }

  // The process in service, or null while Pocket is down.
  let cur = null;
  // Processes that are starting and not yet loaded, so close() can stop them.
  const starting = new Set();
  // True while a launch or a retry runs. Only one at a time.
  let opBusy = false;
  let closed = false;
  let reqSeq = 0;
  let guardTimer = null;
  // The GPU retry: the timer, failed attempts so far, and the wait of the scheduled check.
  const retry = { timer: null, fails: 0, nextMs: 0 };

  /**
   * Start one Pocket process and wire its output. It is not in service until it says ready (see install).
   * @param {'cuda'|'cpu'} dev
   * @param {boolean} systemd - start a CUDA process inside a systemd scope
   * @returns {object} process record
   */
  function launch(dev, systemd) {
    const plan = planFor(dev, systemd);
    const child = spawn(plan.cmd, plan.args, { stdio: ['pipe', 'pipe', 'inherit'], env: plan.env });
    const rec = {
      device: dev,
      child,
      systemd: !!plan.systemd,
      alive: true,
      ready: false,
      trial: true,
      retired: false,
      timedOut: false,
      sawOutput: false,
      sampleRate: DEFAULT_RATE,
      exitReason: '',
      buf: '',
      pending: new Map(),
      loaded: null,
      settle: null,
    };
    rec.loaded = new Promise((resolve) => {
      rec.settle = resolve;
    });
    starting.add(rec);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text) => onOutput(rec, text));
    // A dead process cannot take requests. Its exit is what reports that, so the write error is not needed.
    child.stdin.on('error', () => {});
    child.on('error', (e) => finish(rec, 'could not start: ' + e.message));
    child.on('exit', (code, signal) => finish(rec, `stopped (${signal ? 'signal ' + signal : 'code ' + code})`));
    return rec;
  }

  /**
   * Collect output from a process and hand each complete line on.
   * @param {object} rec - process record
   * @param {string} text - a chunk of stdout
   */
  function onOutput(rec, text) {
    rec.buf += text;
    let at = rec.buf.indexOf('\n');
    while (at >= 0) {
      const line = rec.buf.slice(0, at).trim();
      rec.buf = rec.buf.slice(at + 1);
      if (line) onLine(rec, line);
      at = rec.buf.indexOf('\n');
    }
  }

  /**
   * Handle one line of output: ready, fatal, or an answer to a request (chunk, done, error).
   * Answers for unknown or cancelled ids are ignored.
   * @param {object} rec - process record
   * @param {string} line - one JSON object
   */
  function onLine(rec, line) {
    rec.sawOutput = true;
    let msg = null;
    try {
      msg = JSON.parse(line);
    } catch {
      log('voice: Pocket TTS printed a line that is not JSON');
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') return onReady(rec, msg);
    if (msg.type === 'fatal') {
      rec.exitReason = 'failed to load: ' + String(msg.message || '').slice(0, 200);
      return;
    }
    const req = rec.pending.get(msg.id);
    if (!req) return;
    if (msg.type === 'chunk') return onChunk(rec, req, msg);
    if (msg.type === 'done') {
      rec.pending.delete(msg.id);
      req.resolve({ engine: ENGINE, device: rec.device, cancelled: req.cancelled || !!msg.cancelled, chunks: req.chunks });
      return checkDrain(rec);
    }
    if (msg.type === 'error') {
      rec.pending.delete(msg.id);
      req.reject(fallbackError('Pocket TTS error'));
      checkDrain(rec);
    }
  }

  /**
   * The process has loaded its model. Its sample rate is taken from the message.
   * @param {object} rec - process record
   * @param {object} msg - the ready message
   */
  function onReady(rec, msg) {
    rec.ready = true;
    rec.sampleRate = Number(msg.sampleRate) || rec.sampleRate;
    rec.settle('');
  }

  /**
   * One audio chunk of a request. Chunks after a cancel, or when the caller says the speech was stopped, are dropped.
   * @param {object} rec - process record
   * @param {object} req - the request record
   * @param {object} msg - the chunk message
   */
  function onChunk(rec, req, msg) {
    if (req.cancelled) return;
    if (req.isCancelled()) return cancelReq(rec, req);
    const samples = decodePcm(msg.pcm);
    req.chunks += 1;
    try {
      req.onChunk(samples, rec.sampleRate);
    } catch (e) {
      log('voice: Pocket TTS chunk handler failed: ' + e.message);
      cancelReq(rec, req);
    }
  }

  /**
   * A process is gone, or never came up. Every request still waiting on it fails with the fallback marker.
   * A process that was never in service is left to its launcher, which reports it. The rest is a crash.
   * @param {object} rec - process record
   * @param {string} reason - how it ended
   */
  function finish(rec, reason) {
    if (!rec.alive) return;
    rec.alive = false;
    starting.delete(rec);
    const why = rec.exitReason || reason;
    rec.settle(rec.ready ? '' : why);
    for (const req of rec.pending.values()) req.reject(fallbackError(`Pocket TTS ${why}`));
    rec.pending.clear();
    if (rec.retired || closed || rec.trial) return;
    onCrash(rec, why);
  }

  /**
   * An adopted process died. A CUDA one restarts on the CPU at once. A CPU one leaves speech to Kokoro until
   * a retry brings Pocket back.
   * @param {object} rec - process record
   * @param {string} why - how it ended
   */
  function onCrash(rec, why) {
    if (cur === rec) {
      cur = null;
      stopGuard();
    }
    if (rec.device === 'cuda' && !opBusy) {
      log(`voice: Pocket TTS on CUDA ${why}; restarting on the CPU`);
      bring(['cpu']).catch((e) => log('voice: Pocket TTS restart failed: ' + e.message));
      return;
    }
    log(`voice: Pocket TTS ${why}; speech uses Kokoro until it is back`);
    afterChange();
  }

  /**
   * Start a process on one device and wait until it is ready. A CUDA process whose systemd launch fails before
   * it prints anything is started again without systemd, as the voice child does. Gives null when it did not start.
   * @param {'cuda'|'cpu'} dev
   * @returns {Promise<object|null>} the ready process record (not yet in service), or null
   */
  async function tryLaunch(dev) {
    let rec = null;
    try {
      rec = launch(dev, useSystemd && dev === 'cuda');
    } catch (e) {
      log(`voice: Pocket TTS did not start on ${dev} (${e.message})`);
      return null;
    }
    let why = await waitLoaded(rec);
    if (why && rec.systemd && !rec.sawOutput && !rec.timedOut && !closed) {
      log(`voice: Pocket TTS systemd launch failed (${why}); starting it without systemd`);
      try {
        rec = launch(dev, false);
      } catch (e) {
        log(`voice: Pocket TTS did not start on ${dev} (${e.message})`);
        return null;
      }
      why = await waitLoaded(rec);
    }
    if (why) {
      log(`voice: Pocket TTS did not start on ${dev} (${why})`);
      return null;
    }
    return rec;
  }

  /**
   * Wait for a launched process to say ready. A process that does not say so in time is killed.
   * @param {object} rec - process record
   * @returns {Promise<string>} '' when it is ready, else the reason
   */
  async function waitLoaded(rec) {
    let timer = null;
    const limit = new Promise((resolve) => {
      timer = setTimeout(() => {
        rec.timedOut = true;
        resolve(`no ready message after ${Math.round(startMs / 1000)} s`);
      }, startMs);
    });
    const why = await Promise.race([rec.loaded, limit]);
    clearTimeout(timer);
    starting.delete(rec);
    if (why) retireRec(rec);
    return why;
  }

  /**
   * Try the devices in order and return the first process that loads. Holds opBusy while it runs.
   * @param {Array<'cuda'|'cpu'>} devs
   * @returns {Promise<object|null>} the ready process record (not yet in service), or null
   */
  async function probe(devs) {
    opBusy = true;
    try {
      for (const dev of devs) {
        if (closed) return null;
        const rec = await tryLaunch(dev);
        if (rec) return rec;
      }
      return null;
    } finally {
      opBusy = false;
    }
  }

  /**
   * Start the first device in the list that loads, and put it in service. Used at startup and after a crash.
   * @param {Array<'cuda'|'cpu'>} devs
   * @returns {Promise<object|null>} the process in service, or null
   */
  async function bring(devs) {
    const rec = await probe(devs);
    if (rec && closed) {
      retireRec(rec);
      return null;
    }
    if (rec) install(rec);
    afterChange();
    return rec;
  }

  /**
   * Put a ready process in service. A process it replaces finishes its last request, then stops.
   * A CUDA process takes the card guard.
   * @param {object} rec - ready process record
   */
  function install(rec) {
    rec.trial = false;
    const old = cur;
    cur = rec;
    if (old && old !== rec) {
      old.retired = true;
      checkDrain(old);
      const limit = setTimeout(() => stopProcess(old), DRAIN_MS);
      if (limit.unref) limit.unref();
    }
    if (rec.device === 'cuda') startGuard(rec);
    log(`voice: Pocket TTS ready on ${rec.device}`);
    afterChange();
  }

  /**
   * Take a process out of service at once. Its requests fail with the fallback marker, so voice.js uses Kokoro for them.
   * @param {object} rec - process record
   */
  function retireRec(rec) {
    rec.retired = true;
    starting.delete(rec);
    for (const req of rec.pending.values()) req.reject(fallbackError('Pocket TTS was stopped'));
    rec.pending.clear();
    stopProcess(rec);
  }

  /**
   * Stop a process: close its stdin (it exits on end of input), and kill it if it has not gone after a moment.
   * @param {object} rec - process record
   */
  function stopProcess(rec) {
    if (!rec.alive) return;
    try {
      rec.child.stdin.end();
    } catch {
      // The pipe is already closed.
    }
    const t = setTimeout(() => {
      if (rec.alive) rec.child.kill('SIGTERM');
    }, KILL_MS);
    if (t.unref) t.unref();
  }

  /**
   * A process that was replaced stops once its last request has answered.
   * @param {object} rec - process record
   */
  function checkDrain(rec) {
    if (rec.retired && rec.pending.size === 0) stopProcess(rec);
  }

  /**
   * While Pocket runs on the card, check the card every guardMs and move Pocket to the CPU when it is too full.
   * @param {object} rec - the CUDA process in service
   */
  function startGuard(rec) {
    stopGuard();
    guardTimer = setInterval(() => {
      guardCheck(rec).catch((e) => log('voice: Pocket TTS card check failed: ' + e.message));
    }, guardMs);
    if (guardTimer.unref) guardTimer.unref();
  }

  /** Stop the card check. */
  function stopGuard() {
    if (guardTimer) clearInterval(guardTimer);
    guardTimer = null;
  }

  /**
   * One card check. Above the limit the CUDA process is stopped (its speech falls back to Kokoro) and Pocket restarts on the CPU.
   * @param {object} rec - the CUDA process being watched
   * @returns {Promise<void>}
   */
  async function guardCheck(rec) {
    if (cur !== rec || rec.retired) return;
    const card = await vdev.queryCard(uuid, runSmi);
    if (cur !== rec || rec.retired) return;
    if (!vdev.guardTripped(card)) return;
    log(`voice: card at ${card.used} MiB, over the desktop limit; moving Pocket TTS to the CPU`);
    cur = null;
    stopGuard();
    retireRec(rec);
    await bring(['cpu']);
  }

  /**
   * True when Pocket should be retried: it is usable and either down, or on the CPU in auto mode.
   * @returns {boolean}
   */
  function retryWanted() {
    if (closed || !usable) return false;
    if (!cur) return true;
    return cur.device === 'cpu' && devMode === 'auto' && !!uuid;
  }

  /**
   * Called after Pocket changes state. Schedules the next retry when one is wanted and none is scheduled.
   */
  function afterChange() {
    if (!retryWanted() || retry.timer || opBusy) return;
    scheduleRetry(vdev.retryWaitMs(retryBase, retry.fails));
  }

  /**
   * Set the one retry timer.
   * @param {number} ms
   */
  function scheduleRetry(ms) {
    clearTimeout(retry.timer);
    retry.nextMs = ms;
    retry.timer = setTimeout(retryTick, ms);
    if (retry.timer.unref) retry.timer.unref();
  }

  /** Stop the retry timer. */
  function clearRetry() {
    clearTimeout(retry.timer);
    retry.timer = null;
  }

  /**
   * One retry check. It does something only when Pocket is wanted, voice is idle, and the card has room
   * (or Pocket is down and has to come back on the CPU). Otherwise it waits and looks again.
   * @returns {Promise<void>}
   */
  async function retryTick() {
    retry.timer = null;
    if (!retryWanted() || opBusy) return;
    if (!idle()) return scheduleRetry(vdev.busyWaitMs(retryBase));
    const card = devMode === 'cpu' ? null : await vdev.queryCard(uuid, runSmi);
    if (!retryWanted() || opBusy) return;
    if (cur && !vdev.cardReady(card)) return scheduleRetry(vdev.retryWaitMs(retryBase, retry.fails));
    if (!idle()) return scheduleRetry(vdev.busyWaitMs(retryBase));
    const roomForCuda = devMode !== 'cpu' && vdev.cardReady(card);
    const devs = cur ? ['cuda'] : roomForCuda ? ['cuda', 'cpu'] : ['cpu'];
    const before = cur;
    log(`voice: retrying Pocket TTS on the ${devs[0]}`);
    const rec = await probe(devs);
    if (closed) {
      if (rec) retireRec(rec);
      return;
    }
    if (!rec) {
      retry.fails += 1;
      const next = vdev.retryWaitMs(retryBase, retry.fails);
      log(`voice: Pocket TTS retry failed, next in ${minutes(next)} min`);
      return scheduleRetry(next);
    }
    // Speech may have started while the process loaded, or the process in service may have changed.
    if (cur !== before || !idle()) {
      retireRec(rec);
      return scheduleRetry(vdev.busyWaitMs(retryBase));
    }
    retry.fails = 0;
    install(rec);
  }

  /**
   * Start Pocket: the best device the card allows, then the CPU. Logs the choice. Never throws.
   * Nothing starts when ANVIL_TTS=kokoro or the files are missing.
   * @returns {Promise<object>} state() once the first attempt is over
   */
  async function start() {
    if (mode !== 'pocket' || closed) return state();
    if (!installed) {
      log('voice: Pocket TTS is not set up (no Python at ' + python + '); speech uses Kokoro');
      return state();
    }
    const card = devMode === 'cpu' ? null : await vdev.queryCard(uuid, runSmi);
    if (closed) return state();
    const pick = vdev.chooseDevice(devMode, { libsReady: true, card });
    log(`voice: Pocket TTS starting on ${pick.device} (${pick.reason})`);
    await bring(pick.device === 'cuda' ? ['cuda', 'cpu'] : ['cpu']);
    return state();
  }

  /**
   * Write one request to a process.
   * @param {object} rec - process record
   * @param {object} msg - the request
   * @throws {Error} when the process cannot take it
   */
  function write(rec, msg) {
    if (!rec.alive || !rec.child.stdin.writable) throw new Error('Pocket TTS is not running');
    rec.child.stdin.write(JSON.stringify(msg) + '\n');
  }

  /**
   * Ask a process to stop one request. Its last chunk is not delivered, and it ends with done (cancelled).
   * @param {object} rec - process record
   * @param {object} req - the request record
   */
  function cancelReq(rec, req) {
    if (req.cancelled) return;
    req.cancelled = true;
    try {
      write(rec, { id: req.id, op: 'cancel' });
    } catch {
      // The process is gone; its exit ends the request.
    }
  }

  /**
   * Speak one sentence through Pocket. Audio chunks come to onChunk as they are made. Rejects with `fallback` set
   * when Pocket is not running or fails, so the caller can speak the sentence another way.
   * @param {string} text - one sentence, already cleaned
   * @param {object} [o]
   * @param {(samples: Float32Array, sampleRate: number) => void} [o.onChunk] - called for each audio chunk, in order
   * @param {() => boolean} [o.isCancelled] - checked before each chunk; once true, nothing more is delivered
   * @returns {Promise<{engine: string, device: string, cancelled: boolean, chunks: number}>}
   */
  function speak(text, o = {}) {
    const rec = cur;
    if (!rec || !rec.alive || !rec.ready) return Promise.reject(fallbackError('Pocket TTS is not running'));
    const onChunk = typeof o.onChunk === 'function' ? o.onChunk : () => {};
    const isCancelled = typeof o.isCancelled === 'function' ? o.isCancelled : () => false;
    if (isCancelled()) return Promise.resolve({ engine: ENGINE, device: rec.device, cancelled: true, chunks: 0 });
    const id = ++reqSeq;
    return new Promise((resolve, reject) => {
      const req = { id, onChunk, isCancelled, resolve, reject, chunks: 0, cancelled: false };
      rec.pending.set(id, req);
      try {
        write(rec, { id, op: 'generate', text: String(text) });
      } catch (e) {
        rec.pending.delete(id);
        reject(fallbackError(e.message));
      }
    });
  }

  /**
   * Stop whatever Pocket is generating now. Used when the user stops speech or presses to talk.
   * Queued sentences are not Pocket's: voice.js drops those itself.
   */
  function cancel() {
    if (!cur) return;
    for (const req of cur.pending.values()) cancelReq(cur, req);
  }

  /**
   * What speech runs on now. engine is 'pocket' only while a Pocket process is in service and ready.
   * @returns {{engine: 'pocket'|'kokoro', device: string, ready: boolean}}
   */
  function state() {
    const ok = !!(cur && cur.alive && cur.ready);
    return { engine: ok ? ENGINE : 'kokoro', device: ok ? cur.device : '', ready: ok };
  }

  /**
   * The retry state, for the tests: failed attempts so far, the wait of the scheduled check, whether a check is
   * scheduled, and whether a launch or retry is running.
   * @returns {{fails: number, nextMs: number, scheduled: boolean, busy: boolean}}
   */
  function retryState() {
    return { fails: retry.fails, nextMs: retry.nextMs, scheduled: retry.timer !== null, busy: opBusy };
  }

  /**
   * Wait until a process has exited, or CLOSE_MS has passed.
   * @param {object} rec - process record
   * @returns {Promise<void>}
   */
  function waitExit(rec) {
    if (!rec.alive) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(resolve, CLOSE_MS);
      rec.child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  /**
   * Stop every Pocket process and the timers. Speech after this uses Kokoro.
   * @returns {Promise<void>}
   */
  async function close() {
    closed = true;
    stopGuard();
    clearRetry();
    const recs = [...starting];
    if (cur) recs.push(cur);
    cur = null;
    for (const rec of recs) retireRec(rec);
    await Promise.all(recs.map(waitExit));
  }

  return { start, speak, cancel, state, retryState, close };
}

module.exports = { create, decodePcm, ENGINE };
