'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Local model controller tests (server/local-model.js): a fake clock, fake nvidia-smi, systemctl, health and slots
// endpoints, cgroups, kills and an in-memory file system. Nothing here touches a GPU, systemd, nvidia-smi, opencode or a
// real process.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { createLocalModel, isLocalModel } = require('../server/local-model.js');
const config = require('../server/config.js');

const HOME = '/fake/anvil-home';
const STATE_FILE = path.join(HOME, 'qwen4', 'state.json');
// Test card UUIDs only (not a real card): the model's card and the display card.
const GPU = 'GPU-00000000-0000-4000-8000-000000000001';
const DISPLAY = 'GPU-00000000-0000-4000-8000-000000000002';
const UNIT = 'anvil-qwen4';
const SELF = 4242;        // stands in for Anvil's own process id
const SERVER_PID = 5000;  // the llama-server process inside our unit
const TOTAL = 24564;
const MIN = 60000;

const BASE_CFG = {
  gguf: '/models/qwen4.gguf', serverBin: '/bin/llama-server', gpuUuid: GPU, gpuLabel: '04:00', displayGpuUuid: DISPLAY, configured: true,
  port: 8816, ctxSize: 65536, cpuMoe: 22, needMiB: 18000, effort: 'low', unit: UNIT, pauseMinMiB: 512,
  pollMs: 10000, wakeTimeoutMs: 300000, idleMinutes: 20,
};
const ALLOWED_CMDS = new Set(['nvidia-smi', 'systemctl', 'systemd-run']);
const ALLOWED_SYSTEMCTL = new Set(['is-active', 'freeze', 'thaw', 'stop']);
const ALLOWED_SIGNALS = new Set(['SIGSTOP', 'SIGCONT']);

// Jobs on our card. Anvil's own process is listed too, so the tests can see it is left alone.
const BIG = { pid: 701, name: 'python3', mib: 3000, cgroup: '/system.slice/job-16.service' };
const XORG = { pid: 300, name: '/usr/lib/xorg/Xorg', mib: 800, cgroup: '/user.slice/user-1000.slice/session-2.scope' };
const TINY = { pid: 702, name: 'tiny', mib: 100, cgroup: '/system.slice/tiny.service' };
const ANVIL = { pid: SELF, name: 'node', mib: 2000, cgroup: '/system.slice/anvil.service' };

// A fake clock. advance(ms) runs every timer due by then, in order, and lets the pending promises settle between them.
function fakeClock(start = 1000000) {
  let t = start;
  let seq = 0;
  const timers = new Set();
  const flush = async () => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  };
  return {
    timers,
    now: () => t,
    setTimeout(fn, ms) {
      const h = { fn, at: t + ms, every: 0, id: ++seq };
      timers.add(h);
      return h;
    },
    clearTimeout(h) { if (h) timers.delete(h); },
    setInterval(fn, ms) {
      const h = { fn, at: t + ms, every: ms, id: ++seq };
      timers.add(h);
      return h;
    },
    clearInterval(h) { if (h) timers.delete(h); },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        await flush();
        let next = null;
        for (const h of timers) {
          if (h.at <= end && (!next || h.at < next.at || (h.at === next.at && h.id < next.id))) next = h;
        }
        if (!next) break;
        t = Math.max(t, next.at);
        if (next.every) next.at += next.every;
        else timers.delete(next);
        next.fn();
      }
      t = end;
      await flush();
    },
  };
}

// The fake machine: the card's jobs, our unit, the health and slots endpoints, the state file, and every call made.
function fakeHost(clock) {
  const host = {
    jobs: [],
    extraMiB: 0,
    dead: new Set(),
    killFails: new Set(),
    files: new Map(),
    calls: [],
    fetches: [],
    kills: [],
    events: [],
    logs: [],
    slots: [],
    slotsFail: false,
    smiFail: false,
    freezeFails: false,
    unit: { active: false, healthy: false, healthAfter: 2000, exitAfter: 0, startFail: false },
  };
  const serverJob = () => ({ pid: SERVER_PID, name: 'llama-server', mib: 16500, cgroup: `/system.slice/${UNIT}.service` });
  const live = () => host.jobs.filter((j) => !host.dead.has(j.pid)).concat(host.unit.active ? [serverJob()] : []);
  const savedState = () => (host.files.has(STATE_FILE) ? JSON.parse(host.files.get(STATE_FILE)) : null);
  const ok = { code: 0, stdout: '', stderr: '' };

  host.exec = async (cmd, args) => {
    host.calls.push({ cmd, args: args.slice() });
    if (cmd === 'nvidia-smi') {
      if (host.smiFail) return { code: 9, stdout: '', stderr: 'NVIDIA-SMI has failed' };
      if (args.some((a) => a.startsWith('--query-gpu='))) {
        const used = host.extraMiB + live().reduce((n, j) => n + j.mib, 0);
        return { code: 0, stdout: `${used}, ${TOTAL}\n`, stderr: '' };
      }
      const rows = live().map((j) => `${GPU}, ${j.pid}, ${j.name}, ${j.mib}`);
      rows.push('GPU-other-card, 999, other, 1000');
      return { code: 0, stdout: `${rows.join('\n')}\n`, stderr: '' };
    }
    if (cmd === 'systemctl') {
      const [sub, unit] = args;
      if (sub === 'is-active') return { code: host.unit.active ? 0 : 3, stdout: '', stderr: '' };
      if (sub === 'stop') {
        host.events.push({ type: 'stop', unit });
        host.unit.active = false;
        host.unit.healthy = false;
        return ok;
      }
      if (sub === 'freeze' || sub === 'thaw') {
        host.events.push({ type: sub, unit, saved: savedState() });
        if (sub === 'freeze' && host.freezeFails) return { code: 1, stdout: '', stderr: 'Failed to freeze unit' };
        return ok;
      }
      return { code: 127, stdout: '', stderr: 'unexpected systemctl call' };
    }
    if (cmd === 'systemd-run') {
      host.events.push({ type: 'start', args: args.slice(), saved: savedState() });
      if (host.unit.startFail) return { code: 1, stdout: '', stderr: 'Failed to start unit' };
      host.unit.active = true;
      host.unit.healthy = false;
      clock.setTimeout(() => { if (host.unit.active) host.unit.healthy = true; }, host.unit.healthAfter);
      if (host.unit.exitAfter) {
        clock.setTimeout(() => { host.unit.active = false; host.unit.healthy = false; }, host.unit.exitAfter);
      }
      return ok;
    }
    return { code: 127, stdout: '', stderr: 'not allowed in these tests' };
  };

  host.fetch = async (url) => {
    host.fetches.push(url);
    if (!host.unit.active) throw new Error('ECONNREFUSED');
    if (url.endsWith('/health')) return { status: host.unit.healthy ? 200 : 503 };
    if (url.endsWith('/slots')) {
      if (host.slotsFail) throw new Error('ECONNRESET');
      return { status: 200, json: async () => host.slots };
    }
    throw new Error(`unknown url ${url}`);
  };

  host.readCgroup = (pid) => {
    if (pid === SERVER_PID) return `/system.slice/${UNIT}.service`;
    const job = host.jobs.find((j) => j.pid === pid);
    return job ? job.cgroup : null;
  };

  host.killPid = (pid, sig) => {
    host.kills.push({ pid, sig, saved: savedState() });
    host.events.push({ type: 'kill', pid, sig, saved: savedState() });
    const alive = pid === SERVER_PID ? host.unit.active : host.jobs.some((j) => j.pid === pid && !host.dead.has(j.pid));
    if (!alive || host.killFails.has(pid)) {
      const e = new Error('kill ESRCH');
      e.code = 'ESRCH';
      throw e;
    }
  };

  host.fs = {
    readFileSync(p) {
      if (!host.files.has(p)) {
        const e = new Error('ENOENT');
        e.code = 'ENOENT';
        throw e;
      }
      return host.files.get(p);
    },
    writeFileSync(p, data) { host.files.set(p, data); },
    renameSync(from, to) {
      host.files.set(to, host.files.get(from));
      host.files.delete(from);
    },
    mkdirSync() {},
  };

  host.log = (msg) => host.logs.push(msg);
  return host;
}

// A controller on the fake machine. `cfg` overrides the config fields and `deps` the other dependencies.
function makeCtrl(clock, host, { cfg = {}, deps = {} } = {}) {
  return createLocalModel({
    config: { home: HOME, localModel: { ...BASE_CFG, ...cfg } },
    exec: host.exec,
    fetch: host.fetch,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    fs: host.fs,
    killPid: host.killPid,
    readCgroup: host.readCgroup,
    log: host.log,
    selfPid: SELF,
    ...deps,
  });
}

// Waits for a promise while the fake clock runs (the wake polls /health once a second of fake time).
async function settle(clock, promise, max = 400) {
  let done = false;
  let value;
  promise.then((v) => { done = true; value = v; });
  for (let i = 0; i < max && !done; i++) await clock.advance(1000);
  assert.ok(done, 'the promise did not settle');
  return value;
}

const calls = (host, cmd) => host.calls.filter((c) => c.cmd === cmd);
const systemctl = (host, sub) => host.calls.filter((c) => c.cmd === 'systemctl' && c.args[0] === sub).map((c) => c.args[1]);
const eventsOf = (host, type) => host.events.filter((e) => e.type === type);

// A machine where the card has room, job-16 runs a job and the desktop has Xorg. A wake leaves job-16 frozen.
function roomyMachine() {
  const clock = fakeClock();
  const host = fakeHost(clock);
  host.jobs = [BIG, XORG, TINY, ANVIL];
  return { clock, host };
}

test('isLocalModel is true only for local/ ids', () => {
  assert.equal(isLocalModel('local/qwen4-35b-a3b'), true);
  assert.equal(isLocalModel('opencode/glm-5.3-flash-free'), false);
  assert.equal(isLocalModel('codex/gpt-6.2-astra'), false);
  assert.equal(isLocalModel(undefined), false);
  assert.equal(isLocalModel(null), false);
});

test('config gives the local model no paths or card by default, env overrides, and throws on junk', () => {
  const c = config.load({ ANVIL_TOKEN: 'tok' }).localModel;
  assert.equal(c.port, 8816);
  assert.equal(c.ctxSize, 65536);
  assert.equal(c.cpuMoe, 22);
  assert.equal(c.needMiB, 18000);
  assert.equal(c.effort, 'low', 'the default effort is low (the chat template refuses medium)');
  assert.equal(c.effortBad, null);
  assert.equal(c.unit, 'anvil-qwen4');
  assert.equal(c.gguf, null);
  assert.equal(c.serverBin, null);
  assert.equal(c.gpuUuid, null);
  assert.equal(c.gpuLabel, null);
  assert.equal(c.displayGpuUuid, null);
  assert.equal(c.configured, false, 'not set up until its file, server and card are given');
  const set = config.load({
    ANVIL_TOKEN: 'tok', ANVIL_LOCAL_GGUF: '/models/qwen4.gguf', ANVIL_LOCAL_SERVER_BIN: '/bin/llama-server',
    ANVIL_LOCAL_GPU_UUID: GPU, ANVIL_LOCAL_GPU_LABEL: '04:00', ANVIL_DISPLAY_GPU_UUID: DISPLAY,
  }).localModel;
  assert.equal(set.configured, process.platform !== 'win32');
  assert.equal(set.gpuUuid, GPU);
  assert.equal(set.gpuLabel, '04:00');
  assert.equal(set.displayGpuUuid, DISPLAY);
  // The model's card can not be the display card.
  const onDisplay = config.load({
    ANVIL_TOKEN: 'tok', ANVIL_LOCAL_GGUF: '/models/qwen4.gguf', ANVIL_LOCAL_SERVER_BIN: '/bin/llama-server',
    ANVIL_LOCAL_GPU_UUID: DISPLAY, ANVIL_DISPLAY_GPU_UUID: DISPLAY,
  }).localModel;
  assert.equal(onDisplay.configured, false);
  assert.equal(c.pauseMinMiB, 512);
  assert.equal(c.pollMs, 10000);
  assert.equal(c.wakeTimeoutMs, 300000);
  assert.equal(c.idleMinutes, 20);
  const o = config.load({ ANVIL_TOKEN: 'tok', ANVIL_LOCAL_PORT: '9001', ANVIL_LOCAL_NEED_MIB: '12000', ANVIL_LOCAL_EFFORT: 'high' }).localModel;
  assert.equal(o.port, 9001);
  assert.equal(o.needMiB, 12000);
  assert.equal(o.effort, 'high');
  assert.throws(() => config.load({ ANVIL_TOKEN: 'tok', ANVIL_LOCAL_PORT: 'abc' }), /bad ANVIL_LOCAL_PORT/);
  assert.throws(() => config.load({ ANVIL_TOKEN: 'tok', ANVIL_LOCAL_CTX: '0' }), /bad ANVIL_LOCAL_CTX/);
  // Only the four words the chat template takes; anything else falls back to low and keeps the bad word for one log line.
  for (const good of ['xhigh', 'high', 'low', 'off']) {
    const e = config.load({ ANVIL_TOKEN: 'tok', ANVIL_LOCAL_EFFORT: good }).localModel;
    assert.equal(e.effort, good, `accepted: ${good}`);
    assert.equal(e.effortBad, null);
  }
  for (const bad of ['medium', 'max', 'Low']) {
    const e = config.load({ ANVIL_TOKEN: 'tok', ANVIL_LOCAL_EFFORT: bad }).localModel;
    assert.equal(e.effort, 'low', `falls back to low for ${bad}`);
    assert.equal(e.effortBad, bad, 'the bad word is kept for the log');
  }
});

test('a bad effort is logged once when the controller starts, and the server gets low', async () => {
  const { clock, host } = roomyMachine();
  const ctrl = makeCtrl(clock, host, { cfg: { effort: 'low', effortBad: 'medium' } });
  const lines = host.logs.filter((m) => m.includes('ANVIL_LOCAL_EFFORT'));
  assert.deepEqual(lines, ['ANVIL_LOCAL_EFFORT "medium" is not xhigh, high, low or off; using low.']);
  await settle(clock, ctrl.wake());
  const start = eventsOf(host, 'start')[0].args;
  assert.ok(start.includes('--reasoning-effort') && start.includes('low'));
  assert.ok(!start.includes('medium'), 'medium never reaches the server');
  ctrl.stop();
});

test('wake fits the model: freezes the big job, never the desktop, the small one or Anvil, then reports ready', async () => {
  const { clock, host } = roomyMachine();
  const ctrl = makeCtrl(clock, host);
  const res = await settle(clock, ctrl.wake());
  assert.equal(res.ok, true);
  assert.ok(res.wakeMs > 0);
  assert.equal(res.baseURL, 'http://127.0.0.1:8816/v1');
  assert.deepEqual(res.paused.map((p) => [p.name, p.how, p.unit]), [['job-16', 'freeze', 'job-16.service']]);
  assert.equal(res.paused[0].proc, 'python3', 'the process name is kept beside the display name');
  assert.deepEqual(systemctl(host, 'freeze'), ['job-16.service']);
  assert.deepEqual(host.kills, [], 'no job is signalled: job-16 is frozen as a unit, and the rest are left alone');
  const start = eventsOf(host, 'start')[0].args;
  assert.ok(start.includes('--unit=anvil-qwen4'));
  assert.ok(start.includes('--setenv=CUDA_VISIBLE_DEVICES=' + GPU));
  assert.ok(start.includes('--setenv=CUDA_DEVICE_ORDER=PCI_BUS_ID'));
  assert.ok(start.includes('--n-cpu-moe') && start.includes('22'));
  assert.ok(start.includes('--reasoning-effort') && start.includes('low'));
  assert.ok(start.includes('8816'));
  const st = ctrl.status();
  assert.equal(st.state, 'ready');
  assert.equal(st.model, 'local/qwen4-35b-a3b');
  assert.equal(st.idleMinutes, 20);
  assert.equal(st.idleAt, clock.now() + 20 * MIN);
  assert.match(st.text, /ready on card 04:00, paused: job-16/);
  ctrl.stop();
});

test('fit check: not enough free memory blocks the wake, names each holder, and pauses or stops nothing', async () => {
  const clock = fakeClock();
  const host = fakeHost(clock);
  host.jobs = [{ ...BIG, mib: 6000 }, XORG];
  host.extraMiB = 9000; // 15800 used, 8764 free: below the 18000 the model needs
  const ctrl = makeCtrl(clock, host);
  const res = await settle(clock, ctrl.wake());
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no-room');
  assert.match(res.text, /job-16 \(6 GB, unit job-16\.service\)/);
  assert.match(res.text, /nothing was paused or stopped/);
  assert.match(res.text, /Free the card/);
  assert.equal(calls(host, 'systemd-run').length, 0);
  assert.equal(host.events.length, 0, 'no freeze, stop or start');
  assert.equal(host.kills.length, 0);
  const st = ctrl.status();
  assert.equal(st.state, 'blocked');
  assert.equal(st.blocked.reason, 'no-room');
  assert.equal(st.blocked.needMiB, 18000);
  assert.equal(st.blocked.freeMiB, 24564 - 15800);
  assert.deepEqual(st.blocked.holders.map((h) => h.name), ['job-16', 'session-2']);
  assert.deepEqual(st.paused, []);
  // Once the card has room, a new wake (the next message or a re-select) starts the model.
  host.extraMiB = 0;
  host.jobs = [];
  const again = await settle(clock, ctrl.wake());
  assert.equal(again.ok, true);
  assert.equal(ctrl.status().blocked, null);
  ctrl.stop();
});

test('freeze or SIGSTOP: a dedicated service unit is frozen, other cgroups get SIGSTOP on the pid only', async () => {
  const clock = fakeClock();
  const host = fakeHost(clock);
  host.jobs = [
    { pid: 801, name: 'batch', mib: 800, cgroup: '/system.slice/batch.service' },
    { pid: 802, name: 'worker', mib: 800, cgroup: '/user.slice/user-1000.slice/session-3.scope' },
    { pid: 803, name: 'shelljob', mib: 800, cgroup: '/user.slice/user-1000.slice/user@1000.service/tmux-spawn-9.scope' },
    { pid: 804, name: 'daemon', mib: 800, cgroup: '/user.slice/user-1000.slice/user@1000.service' },
    { pid: 805, name: 'initchild', mib: 800, cgroup: '/init.scope' },
  ];
  const ctrl = makeCtrl(clock, host);
  const res = await settle(clock, ctrl.wake());
  assert.equal(res.ok, true);
  assert.deepEqual(res.paused.map((p) => [p.pid, p.how]), [[801, 'freeze'], [802, 'sigstop'], [803, 'sigstop'], [804, 'sigstop'], [805, 'sigstop']]);
  assert.deepEqual(systemctl(host, 'freeze'), ['batch.service']);
  assert.deepEqual(host.kills.map((k) => [k.pid, k.sig]), [[802, 'SIGSTOP'], [803, 'SIGSTOP'], [804, 'SIGSTOP'], [805, 'SIGSTOP']]);
  ctrl.stop();
});

test('a failed freeze falls back to SIGSTOP on that pid', async () => {
  const clock = fakeClock();
  const host = fakeHost(clock);
  host.jobs = [BIG];
  host.freezeFails = true;
  const ctrl = makeCtrl(clock, host);
  const res = await settle(clock, ctrl.wake());
  assert.equal(res.ok, true);
  assert.equal(res.paused[0].how, 'sigstop');
  assert.deepEqual(host.kills.map((k) => [k.pid, k.sig]), [[701, 'SIGSTOP']]);
  ctrl.stop();
});

test('the desktop and graphics jobs are never paused, however big', async () => {
  const clock = fakeClock();
  const host = fakeHost(clock);
  host.jobs = [
    { pid: 300, name: '/usr/lib/xorg/Xorg', mib: 3000, cgroup: '/user.slice/session-2.scope' },
    { pid: 310, name: 'gnome-shell', mib: 1000, cgroup: '/user.slice/session-2.scope' },
    { pid: 320, name: '/opt/firefox/firefox', mib: 1000, cgroup: '/user.slice/session-2.scope' },
    { pid: 330, name: 'Discord', mib: 1000, cgroup: '/user.slice/session-2.scope' },
    { pid: 340, name: 'electron', mib: 1000, cgroup: '/user.slice/session-2.scope' },
    { pid: 350, name: 'chrome', mib: 1000, cgroup: '/user.slice/session-2.scope' },
  ];
  // A smaller need, so the card has room and the desktop jobs are the only big ones on it.
  const ctrl = makeCtrl(clock, host, { cfg: { needMiB: 8000 } });
  const res = await settle(clock, ctrl.wake());
  assert.equal(res.ok, true);
  assert.deepEqual(res.paused, []);
  assert.equal(host.kills.length, 0);
  assert.equal(calls(host, 'systemctl').filter((c) => c.args[0] === 'freeze').length, 0);
  ctrl.stop();
});

test('a job is written to the state file before it is paused', async () => {
  const { clock, host } = roomyMachine();
  const ctrl = makeCtrl(clock, host);
  await settle(clock, ctrl.wake());
  const freeze = eventsOf(host, 'freeze')[0];
  assert.ok(freeze, 'the job was frozen');
  assert.deepEqual(freeze.saved.paused.map((p) => p.pid), [BIG.pid], 'the state file already lists the job when it is frozen');
  assert.equal(freeze.saved.paused[0].how, 'freeze');
  const sigstopHost = fakeHost(clock);
  sigstopHost.jobs = [{ ...BIG, cgroup: '/user.slice/session-9.scope' }];
  const second = makeCtrl(clock, sigstopHost);
  await settle(clock, second.wake());
  const kill = eventsOf(sigstopHost, 'kill')[0];
  assert.deepEqual(kill.saved.paused.map((p) => p.pid), [BIG.pid], 'the state file lists the job before its SIGSTOP');
  ctrl.stop();
  second.stop();
});

test('release stops the unit, thaws what it paused, and goes off', async () => {
  const { clock, host } = roomyMachine();
  const ctrl = makeCtrl(clock, host);
  await settle(clock, ctrl.wake());
  const out = await ctrl.release('manual');
  assert.deepEqual(out, { resumed: ['job-16'] });
  assert.deepEqual(systemctl(host, 'stop'), [UNIT]);
  assert.deepEqual(systemctl(host, 'thaw'), ['job-16.service']);
  assert.deepEqual(host.kills.filter((k) => k.sig === 'SIGCONT'), []);
  const st = ctrl.status();
  assert.equal(st.state, 'off');
  assert.deepEqual(st.paused, []);
  assert.equal(st.idleAt, null);
  assert.deepEqual(JSON.parse(host.files.get(STATE_FILE)).paused, []);
  ctrl.stop();
});

test('release resumes a SIGSTOP job with SIGCONT, and safe when already off', async () => {
  const clock = fakeClock();
  const host = fakeHost(clock);
  host.jobs = [{ pid: 802, name: 'worker', mib: 800, cgroup: '/user.slice/session-3.scope' }];
  const ctrl = makeCtrl(clock, host);
  const idle = await ctrl.release('switched');
  assert.deepEqual(idle, { resumed: [] }, 'release while off resolves with nothing resumed');
  assert.equal(host.kills.length, 0);
  await settle(clock, ctrl.wake());
  await ctrl.release('switched');
  assert.deepEqual(host.kills.map((k) => [k.pid, k.sig]), [[802, 'SIGSTOP'], [802, 'SIGCONT']]);
  ctrl.stop();
});

test('a pid that is gone is skipped on release, and the release still resolves', async () => {
  const clock = fakeClock();
  const host = fakeHost(clock);
  host.jobs = [{ pid: 802, name: 'worker', mib: 800, cgroup: '/user.slice/session-3.scope' }, { pid: 803, name: 'other', mib: 800, cgroup: '/user.slice/session-4.scope' }];
  const ctrl = makeCtrl(clock, host);
  await settle(clock, ctrl.wake());
  host.killFails.add(802);
  const out = await ctrl.release('manual');
  assert.deepEqual(out, { resumed: ['session-4'] });
  assert.equal(ctrl.status().state, 'off');
  ctrl.stop();
});

test('a job with no cgroup unit is shown by its process name; a unit is shown without .service or .scope', async () => {
  const clock = fakeClock();
  const host = fakeHost(clock);
  host.jobs = [{ pid: 810, name: 'python3', mib: 900, cgroup: null }, { pid: 811, name: 'render', mib: 900, cgroup: '/system.slice/job-fluid-train-t0.scope' }];
  const ctrl = makeCtrl(clock, host);
  const res = await settle(clock, ctrl.wake());
  assert.equal(res.ok, true);
  const byPid = Object.fromEntries(res.paused.map((p) => [p.pid, p]));
  assert.equal(byPid[810].name, 'python3', 'no unit: the process name is the display name');
  assert.equal(byPid[810].unit, null);
  assert.equal(byPid[810].proc, 'python3');
  assert.equal(byPid[811].name, 'job-fluid-train-t0', 'a scope unit: its name without .scope');
  assert.equal(byPid[811].proc, 'render', 'proc is still the process name');
  ctrl.stop();
});

test('a pid that cannot be paused is left out of the paused list, and the wake goes on', async () => {
  const clock = fakeClock();
  const host = fakeHost(clock);
  host.jobs = [{ pid: 802, name: 'worker', mib: 800, cgroup: '/user.slice/session-3.scope' }, { pid: 803, name: 'other', mib: 800, cgroup: '/user.slice/session-4.scope' }];
  host.killFails.add(802);
  const ctrl = makeCtrl(clock, host);
  const res = await settle(clock, ctrl.wake());
  assert.equal(res.ok, true);
  assert.deepEqual(res.paused.map((p) => p.pid), [803]);
  ctrl.stop();
});

test('a failed start resumes the paused jobs and goes off', async () => {
  const { clock, host } = roomyMachine();
  host.unit.startFail = true;
  const ctrl = makeCtrl(clock, host);
  const res = await settle(clock, ctrl.wake());
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'start-failed');
  assert.match(res.text, /paused jobs were resumed/);
  assert.deepEqual(systemctl(host, 'thaw'), ['job-16.service']);
  assert.equal(ctrl.status().state, 'off');
  assert.deepEqual(ctrl.status().paused, []);
  ctrl.stop();
});

test('a unit that exits while starting is a start failure, and the jobs are resumed', async () => {
  const { clock, host } = roomyMachine();
  host.unit.healthAfter = 5000;
  host.unit.exitAfter = 1500;
  const ctrl = makeCtrl(clock, host);
  const res = await settle(clock, ctrl.wake());
  assert.equal(res.reason, 'start-failed');
  assert.deepEqual(systemctl(host, 'stop'), [UNIT]);
  assert.deepEqual(systemctl(host, 'thaw'), ['job-16.service']);
  ctrl.stop();
});

test('a wake that never gets /health times out, stops the unit, and resumes the jobs', async () => {
  const { clock, host } = roomyMachine();
  host.unit.healthAfter = 1e12;
  const ctrl = makeCtrl(clock, host, { cfg: { wakeTimeoutMs: 5000 } });
  const res = await settle(clock, ctrl.wake());
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'timeout');
  assert.match(res.text, /did not answer within 5 s/);
  assert.deepEqual(systemctl(host, 'stop'), [UNIT]);
  assert.deepEqual(systemctl(host, 'thaw'), ['job-16.service']);
  assert.equal(ctrl.status().state, 'off');
  ctrl.stop();
});

test('no nvidia-smi, or the desktop card, is a no-gpu failure with nothing started', async () => {
  const clock = fakeClock();
  const host = fakeHost(clock);
  host.smiFail = true;
  const ctrl = makeCtrl(clock, host);
  const res = await settle(clock, ctrl.wake());
  assert.equal(res.reason, 'no-gpu');
  assert.match(res.text, /could not read card 04:00/);
  assert.equal(calls(host, 'systemd-run').length, 0);
  assert.equal(ctrl.status().state, 'off');
  ctrl.stop();

  const clock2 = fakeClock();
  const host2 = fakeHost(clock2);
  const display = makeCtrl(clock2, host2, { cfg: { gpuUuid: DISPLAY } });
  const res2 = await settle(clock2, display.wake());
  assert.equal(res2.reason, 'no-gpu');
  assert.equal(calls(host2, 'nvidia-smi').length, 0, 'the desktop card is not even queried');
  assert.equal(calls(host2, 'systemd-run').length, 0);
  display.stop();
});

test('not set up: wake refuses with the setup message and runs nothing', async () => {
  const clock = fakeClock();
  const host = fakeHost(clock);
  const ctrl = makeCtrl(clock, host, { cfg: { configured: false, gpuLabel: null } });
  const res = await settle(clock, ctrl.wake());
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'not-set-up');
  assert.match(res.text, /ANVIL_LOCAL_GGUF, ANVIL_LOCAL_SERVER_BIN and ANVIL_LOCAL_GPU_UUID/);
  assert.equal(calls(host, 'nvidia-smi').length, 0);
  assert.equal(calls(host, 'systemd-run').length, 0);
  assert.equal(ctrl.status().state, 'off');
  ctrl.stop();
});

test('concurrent wakes share one run', async () => {
  const { clock, host } = roomyMachine();
  const ctrl = makeCtrl(clock, host);
  const a = ctrl.wake();
  const b = ctrl.wake();
  assert.equal(a, b);
  const res = await settle(clock, a);
  assert.equal(res.ok, true);
  assert.equal(calls(host, 'systemd-run').length, 1);
  const again = await ctrl.wake();
  assert.equal(again.ok, true);
  assert.equal(calls(host, 'systemd-run').length, 1, 'a wake while ready does not start the unit again');
  ctrl.stop();
});

test('a release while the wake is still starting ends the wake and leaves the model off', async () => {
  const { clock, host } = roomyMachine();
  host.unit.healthAfter = 5000;
  const ctrl = makeCtrl(clock, host);
  const w = ctrl.wake();
  await clock.advance(1000);
  const rel = ctrl.release('switched');
  const res = await settle(clock, w);
  assert.equal(res.ok, false);
  await rel;
  assert.equal(ctrl.status().state, 'off');
  assert.ok(systemctl(host, 'stop').length >= 1);
  assert.deepEqual(ctrl.status().paused, []);
  ctrl.stop();
});

test('the idle timer releases after the idle limit, and not before', async () => {
  const { clock, host } = roomyMachine();
  const ctrl = makeCtrl(clock, host);
  await settle(clock, ctrl.wake());
  await clock.advance(19 * MIN);
  assert.equal(ctrl.status().state, 'ready');
  await clock.advance(2 * MIN);
  assert.equal(ctrl.status().state, 'off');
  assert.deepEqual(systemctl(host, 'thaw'), ['job-16.service']);
  ctrl.stop();
});

test('touch restarts the idle count', async () => {
  const { clock, host } = roomyMachine();
  const ctrl = makeCtrl(clock, host);
  await settle(clock, ctrl.wake());
  await clock.advance(15 * MIN);
  ctrl.touch();
  await clock.advance(15 * MIN);
  assert.equal(ctrl.status().state, 'ready', '15 minutes after the touch is not idle yet');
  await clock.advance(6 * MIN);
  assert.equal(ctrl.status().state, 'off');
  ctrl.stop();
});

test('a working slot, or a slots answer that cannot be read, keeps the model loaded', async () => {
  const { clock, host } = roomyMachine();
  const ctrl = makeCtrl(clock, host);
  await settle(clock, ctrl.wake());
  host.slots = [{ id: 0, is_processing: true }];
  await clock.advance(25 * MIN);
  assert.equal(ctrl.status().state, 'ready');
  host.slots = [{ id: 0, is_processing: false }];
  await clock.advance(2 * MIN);
  assert.equal(ctrl.status().state, 'off');
  ctrl.stop();

  const clock2 = fakeClock();
  const host2 = fakeHost(clock2);
  host2.jobs = [BIG];
  const ctrl2 = makeCtrl(clock2, host2);
  await settle(clock2, ctrl2.wake());
  host2.slotsFail = true;
  await clock2.advance(25 * MIN);
  assert.equal(ctrl2.status().state, 'ready', 'an unreadable slots answer counts as busy');
  ctrl2.stop();
});

test('the PM idle setting is read through the getter', async () => {
  const { clock, host } = roomyMachine();
  let minutes = 5;
  const ctrl = makeCtrl(clock, host, { deps: { idleMinutes: () => minutes } });
  await settle(clock, ctrl.wake());
  assert.equal(ctrl.status().idleMinutes, 5);
  await clock.advance(6 * MIN);
  assert.equal(ctrl.status().state, 'off');
  ctrl.stop();
});

test('the poll pauses a job that shows up while the model is ready', async () => {
  const { clock, host } = roomyMachine();
  const ctrl = makeCtrl(clock, host);
  await settle(clock, ctrl.wake());
  host.jobs.push({ pid: 750, name: 'newjob', mib: 1000, cgroup: '/system.slice/newjob.service' });
  await clock.advance(10000);
  assert.deepEqual(ctrl.status().paused.map((p) => p.name), ['job-16', 'newjob']);
  assert.deepEqual(systemctl(host, 'freeze'), ['job-16.service', 'newjob.service']);
  ctrl.stop();
});

test('a unit that dies while ready is released, so its paused jobs come back', async () => {
  const { clock, host } = roomyMachine();
  const ctrl = makeCtrl(clock, host);
  await settle(clock, ctrl.wake());
  host.unit.active = false;
  host.unit.healthy = false;
  await clock.advance(10000);
  assert.equal(ctrl.status().state, 'off');
  assert.deepEqual(systemctl(host, 'thaw'), ['job-16.service']);
  ctrl.stop();
});

test('recover resumes jobs left paused by a crash', async () => {
  const clock = fakeClock();
  const host = fakeHost(clock);
  host.files.set(STATE_FILE, JSON.stringify({ paused: [{ pid: 701, unit: 'job-16.service', name: 'job-16', proc: 'python3', mib: 3000, how: 'freeze', since: 1 }] }));
  const ctrl = makeCtrl(clock, host);
  const out = await ctrl.recover();
  assert.deepEqual(out, { adopted: false, resumed: ['job-16'] });
  assert.deepEqual(systemctl(host, 'thaw'), ['job-16.service']);
  assert.deepEqual(JSON.parse(host.files.get(STATE_FILE)).paused, []);
  assert.equal(ctrl.status().state, 'off');
  ctrl.stop();
});

test('recover adopts a unit that is still running as ready, with its paused list', async () => {
  const clock = fakeClock();
  const host = fakeHost(clock);
  host.unit.active = true;
  host.unit.healthy = true;
  host.files.set(STATE_FILE, JSON.stringify({ paused: [{ pid: 701, unit: 'job-16.service', name: 'job-16', proc: 'python3', mib: 3000, how: 'freeze', since: 1 }] }));
  const ctrl = makeCtrl(clock, host);
  const out = await ctrl.recover();
  assert.deepEqual(out, { adopted: true, resumed: [] });
  const st = ctrl.status();
  assert.equal(st.state, 'ready');
  assert.deepEqual(st.paused.map((p) => p.name), ['job-16']);
  assert.equal(host.events.filter((e) => e.type === 'thaw').length, 0);
  await ctrl.release('manual');
  assert.deepEqual(systemctl(host, 'thaw'), ['job-16.service']);
  ctrl.stop();
});

test('recover ignores a damaged state file', async () => {
  const clock = fakeClock();
  const host = fakeHost(clock);
  host.files.set(STATE_FILE, '{not json');
  const ctrl = makeCtrl(clock, host);
  assert.deepEqual(await ctrl.recover(), { adopted: false, resumed: [] });
  assert.equal(host.events.length, 0);
  ctrl.stop();
});

test('stop clears the timers and does not release', async () => {
  const { clock, host } = roomyMachine();
  const ctrl = makeCtrl(clock, host);
  await settle(clock, ctrl.wake());
  ctrl.stop();
  assert.equal([...clock.timers].filter((t) => t.every).length, 0);
  assert.equal(host.events.filter((e) => e.type === 'thaw' || e.type === 'stop').length, 0);
  assert.equal(ctrl.status().state, 'ready');
});

test('listeners hear each change, and an unsubscribed one hears nothing more', async () => {
  const { clock, host } = roomyMachine();
  const ctrl = makeCtrl(clock, host);
  const seen = [];
  const off = ctrl.onChange((s) => seen.push(s.state));
  await settle(clock, ctrl.wake());
  assert.ok(seen.includes('waking'));
  assert.equal(seen[seen.length - 1], 'ready');
  off();
  await ctrl.release('manual');
  assert.equal(seen[seen.length - 1], 'ready', 'no call after unsubscribing');
  ctrl.stop();
});

test('the status has the agreed fields, and the sentence for the owner matches the state', async () => {
  const { clock, host } = roomyMachine();
  const ctrl = makeCtrl(clock, host);
  assert.deepEqual(Object.keys(ctrl.status()).sort(), ['baseURL', 'blocked', 'idleAt', 'idleMinutes', 'model', 'paused', 'since', 'state', 'text', 'wakeMs'].sort());
  assert.match(ctrl.status().text, /off/);
  await settle(clock, ctrl.wake());
  await ctrl.release('manual');
  assert.match(ctrl.status().text, /off/);
  ctrl.stop();
});

test('across a full run the module only calls nvidia-smi, systemctl and systemd-run, and only signals SIGSTOP or SIGCONT', async () => {
  const { clock, host } = roomyMachine();
  host.jobs.push({ pid: 802, name: 'worker', mib: 800, cgroup: '/user.slice/session-3.scope' });
  const ctrl = makeCtrl(clock, host);
  await settle(clock, ctrl.wake());
  host.slots = [];
  await clock.advance(25 * MIN);
  await settle(clock, ctrl.wake());
  await ctrl.release('manual');
  for (const c of host.calls) {
    if (c.cmd === 'fetch') continue;
    assert.ok(ALLOWED_CMDS.has(c.cmd), `unexpected command ${c.cmd}`);
    if (c.cmd === 'systemctl') assert.ok(ALLOWED_SYSTEMCTL.has(c.args[0]), `unexpected systemctl ${c.args[0]}`);
  }
  for (const k of host.kills) {
    assert.ok(ALLOWED_SIGNALS.has(k.sig), `unexpected signal ${k.sig}`);
    assert.notEqual(k.pid, SELF, 'never signal Anvil');
  }
  ctrl.stop();
});
