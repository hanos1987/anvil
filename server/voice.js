/**
 * voice.js
 * Anvil's voice on the server side. It serves the /audio WebSocket: push-to-talk
 * and hands-free listening (speech in, text out) and speech for the Project Manager's
 * replies (text in, WAV chunks out). Replies are spoken as they stream in, one sentence at
 * a time, and the rest is spoken when the whole reply arrives. Replies are spoken by Pocket TTS
 * (voice-tts.js, a Python process that runs on the GPU or the CPU) when it is up, and by Kokoro
 * otherwise. The heavy sherpa-onnx work runs in voice-worker.js, a child process that runs on the GPU when
 * voice-device.js picks it, and on the CPU otherwise. This file moves messages and keeps state.
 *
 * Audio protocol and message shapes are in SPEC.md, sections 1 and 3.
 */
const path = require('path');
const { spawn } = require('child_process');
const { cleanForSpeech, splitSentences, encodeWav, isFillerOnly, cutSpeakable, quietState } = require('./speech-text');
const vdev = require('./voice-device');
const permissions = require('./permissions');
const voiceTts = require('./voice-tts');
const chatOwner = require('./chat-owner');
const { ownerName } = require('./local');

/** Audio the app sends is 16 kHz mono Float32. */
const SAMPLE_RATE = 16000;
/** Push-to-talk presses shorter than this are ignored. */
const MIN_PTT_SECONDS = 0.3;
/** Push-to-talk recordings stop growing after this many seconds. */
const MAX_PTT_SECONDS = 120;
/** Longest sentence sent to the speech engine in one call. */
const MAX_SENTENCE_CHARS = 300;
/** WebSocket readyState for an open socket. */
const OPEN = 1;
/** The voice child process. */
const WORKER_FILE = path.join(__dirname, 'voice-worker.js');
/** A GPU retry whose models have not loaded after this long is given up. */
const GPU_LOAD_MS = 180000;
/** The old CPU child is stopped after its last request answers, or after this long if one never does. */
const DRAIN_MS = 60000;
/** A client id the page may send on /audio: letters, digits, dash and underscore. */
const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Driving mode adds this much silence before a hands-free sentence ends: driving speech has longer pauses. */
const DRIVING_EXTRA_SILENCE_MS = 600;

/**
 * Keep a client id from the /audio query only when it has the shape the page sends.
 * @param {*} value - the raw query value
 * @returns {string} the id, or '' when it is missing or malformed
 */
function cleanClientId(value) {
  return typeof value === 'string' && CLIENT_ID.test(value) ? value : '';
}

/**
 * Race a promise against a timer. The timer is cleared as soon as the promise settles.
 * @param {Promise} p
 * @param {number} ms
 * @param {string} what - error text when the time runs out
 * @returns {Promise} the promise's result, or an error after ms
 */
function withTimeout(p, ms, what) {
  let timer = null;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(what)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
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
 * Start one voice child process and talk to it with requests and answers.
 * `onExit(reason, beforeReply)` runs once when the child is gone. `beforeReply` is true when it never
 * answered anything, which is how a launcher that failed looks.
 * @param {object} opts
 * @param {object} opts.plan - launch plan from voice-device.childPlan()
 * @param {'cuda'|'cpu'} opts.device - what the plan is for
 * @param {Function} [opts.onExit] - called once when the child is gone
 * @returns {{device: string, plan: object, child: object, alive: boolean, retired: boolean, call: Function, whenIdle: Function, stop: Function}}
 */
function openClient({ plan, device, onExit }) {
  const child = spawn(plan.cmd, plan.args, {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    serialization: 'advanced',
    env: plan.env,
  });
  // Requests waiting for an answer: id -> { resolve, reject }.
  const pending = new Map();
  // Callers waiting for the pending map to empty (see whenIdle).
  const idleWaiters = [];
  let seq = 0;
  let alive = true;
  let replied = false;

  /**
   * Wake the callers waiting for the child to be idle, once no request is pending.
   */
  const checkIdle = () => {
    if (pending.size > 0) return;
    while (idleWaiters.length) idleWaiters.shift()();
  };

  /**
   * The child is gone (or never started): fail everything still waiting and report once.
   * @param {string} reason
   */
  const finish = (reason) => {
    if (!alive) return;
    alive = false;
    for (const p of pending.values()) p.reject(new Error(reason));
    pending.clear();
    checkIdle();
    if (onExit) onExit(reason, !replied);
  };

  child.on('message', (msg) => {
    replied = true;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    checkIdle();
    if (msg.ok) p.resolve(msg);
    else p.reject(new Error(msg.error || 'voice worker error'));
  });
  child.on('error', (e) => finish('voice worker could not start: ' + e.message));
  child.on('exit', (code, signal) => {
    finish(`voice worker exited (${signal ? 'signal ' + signal : 'code ' + code})`);
  });

  const client = {
    device,
    plan,
    child,
    retired: false,
    get alive() {
      return alive;
    },
    /**
     * Send one request to the child and wait for its answer.
     * @param {string} op - worker operation name
     * @param {object} [payload] - extra fields for the operation
     * @returns {Promise<object>} the child's reply
     */
    call(op, payload = {}) {
      return new Promise((resolve, reject) => {
        if (!alive) return reject(new Error('voice worker is not running'));
        const id = ++seq;
        pending.set(id, { resolve, reject });
        try {
          child.send({ id, op, ...payload });
        } catch (e) {
          pending.delete(id);
          reject(e);
        }
      });
    },
    /**
     * A promise that resolves once no request is waiting for an answer from this child.
     * @returns {Promise<void>}
     */
    whenIdle() {
      if (pending.size === 0) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
    /**
     * Stop the child. It exits as soon as the channel closes, and this sends a kill too.
     */
    stop() {
      if (!alive) return;
      try {
        child.disconnect();
      } catch {
        // The channel is already closed.
      }
      child.kill('SIGTERM');
    },
  };
  return client;
}

/**
 * Build the voice module. Picks the device (GPU or CPU), starts the voice child, and loads the
 * models there. Starts the Pocket TTS process too (voice-tts.js) unless ANVIL_TTS=kokoro.
 * ANVIL_VOICE=off turns voice off in the config and nothing starts.
 * @param {object} ctx - shared server context (bus, settings, pm, config, log)
 * @param {object} [hooks] - test seams: runSmi(args), workerFile(device), plan(device, systemd), guardMs, systemd, libsReady,
 *   tts (options for voice-tts.create: mode, ready, plan, startMs, retryMs, guardMs, runSmi, uuid)
 * @returns {{attach: Function, status: Function, speak: Function, close: Function, noteActive: Function, retryState: Function, ttsState: Function, ttsRetryState: Function}}
 */
function create(ctx, hooks = {}) {
  const log = (m) => (typeof ctx.log === 'function' ? ctx.log(m) : console.log('[anvil] ' + m));

  // One record per open /audio socket: { ws, ptt, playing, handsFree, clientId, active, connected, lastState }.
  const sockets = new Set();
  // The current voice child (an openClient record), or null while it is starting or down.
  let client = null;
  let ready = false;
  let error = '';
  // Device the current child runs on.
  let chosen = 'cpu';
  let guardTimer = null;
  // The socket that feeds the VAD, or null. The VAD has one state, so only this socket feeds it (see hfOwner).
  let vadOwner = null;
  // The threshold and silence the VAD was last reset with, as a key (see paramsKey).
  let vadApplied = '';
  // Speech generation: bumping the epoch cancels every queued sentence.
  let ttsEpoch = 0;
  let ttsPending = 0;
  let ttsChain = Promise.resolve();
  let closed = false;
  // The Project Manager message being streamed in right now, or null (see onPartial). A stream with skipped set is a reply
  // in another chat (see replySpoken): its text is not spoken, and neither is its entry.
  let stream = null;
  // The client id of the message that started the next reply, or '' (see noteActive). The reply that uses it takes it.
  let turnClient = '';
  // Audio sockets get a number when they connect and another when they show activity, from one counter.
  let tick = 0;
  // GPU retry: the timer, failed attempts so far, the wait of the next check, and whether an attempt is running.
  const retry = { timer: null, busy: false, fails: 0, nextMs: 0 };
  // The CUDA child an attempt is loading, or null.
  let trial = null;
  // True when a CPU fallback may be retried: auto mode with the GPU libraries set up.
  let gpuRetry = false;

  const mode = vdev.deviceMode();
  // The card (ANVIL_VOICE_GPU). Null when none is set: voice then runs on the CPU and never retries the card.
  const uuid = process.env.ANVIL_VOICE_GPU || vdev.DEFAULT_GPU || null;
  const runSmi = hooks.runSmi || vdev.runSmi;
  const workerFile = hooks.workerFile || (() => WORKER_FILE);
  const guardMs = hooks.guardMs || vdev.GUARD_MS;
  const useSystemd = hooks.systemd !== undefined ? !!hooks.systemd : process.env.ANVIL_VOICE_SYSTEMD !== '0';
  const retryBase = hooks.retryMs || vdev.retryBaseMs();
  // Pocket TTS: its own process, supervised by voice-tts.js. It asks voiceIdle() before a GPU retry.
  const tts = voiceTts.create({ log, idle: () => voiceIdle(), runSmi, uuid, ...(hooks.tts || {}) });

  /**
   * The launch plan for a device.
   * @param {'cuda'|'cpu'} dev
   * @param {boolean} systemd - start the CUDA child inside a systemd scope
   * @returns {object} plan for openClient()
   */
  function planFor(dev, systemd) {
    if (hooks.plan) return hooks.plan(dev, systemd);
    return vdev.childPlan({ device: dev, env: process.env, uuid, workerFile: workerFile(dev), systemd });
  }

  /**
   * Start a child process record. Test seam: hooks.onClient sees every child that starts.
   * @param {'cuda'|'cpu'} dev
   * @param {object} plan - launch plan from planFor()
   * @param {Function} onExit - called once when the child is gone
   * @returns {object} the client record
   */
  function newClient(dev, plan, onExit) {
    const c = openClient({ plan, device: dev, onExit });
    if (hooks.onClient) hooks.onClient(c);
    return c;
  }

  /**
   * Pick the device from the environment and the card, then start the child.
   * Runs once at startup. Never throws; a failure becomes the voice error text.
   */
  async function boot() {
    const libsReady = mode !== 'cpu' && (hooks.libsReady !== undefined ? !!hooks.libsReady : vdev.gpuLibsReady());
    const card = libsReady ? await vdev.queryCard(uuid, runSmi) : null;
    // The switch may have been turned off while the card was asked: then no child starts.
    if (!workerOn || closed) return;
    const pick = vdev.chooseDevice(mode, { libsReady, card });
    // Only a card that is too full is retried. A missing card or missing libraries are not.
    gpuRetry = mode === 'auto' && libsReady && !!uuid;
    log(`voice: starting on ${pick.device} (${pick.reason})`);
    startChild(pick.device, true);
    if (pick.device === 'cpu' && card) noteFallback();
  }

  /**
   * Start a voice child on a device, then ask it to load the models.
   * A CUDA child that fails to start, or dies, is replaced by a CPU child.
   * @param {'cuda'|'cpu'} dev
   * @param {boolean} systemd - use the systemd scope for a CUDA child
   * @returns {object} the new client record
   */
  function startChild(dev, systemd) {
    if (closed) return null;
    chosen = dev;
    const c = newClient(dev, planFor(dev, systemd), (reason, beforeReply) => onChildExit(c, reason, beforeReply));
    client = c;
    if (dev === 'cuda') startGuard(c);
    c.call('init', { modelsDir: ctx.config.modelsDir, device: dev, sherpaDir: vdev.GPU_NODE_DIR })
      .then((r) => {
        if (client !== c) return;
        ready = true;
        error = '';
        chosen = r.device || dev;
        const t = r.loadMs || {};
        log(`voice: models loaded on ${chosen} (asr ${t.asr} ms, vad ${t.vad} ms, tts ${t.tts} ms)`);
      })
      .catch((e) => {
        if (client !== c) return;
        if (dev === 'cuda') {
          log(`voice: CUDA did not start (${e.message}); using the CPU`);
          retire(c);
          startChild('cpu', false);
          noteFallback();
          return;
        }
        error = e.message;
        log('voice: models did not load: ' + error);
      });
    return c;
  }

  /**
   * A child is gone. A CUDA launcher that never answered is retried as a plain child first; any other
   * CUDA child that dies is replaced by a CPU child. A CPU child that dies takes voice down, as before.
   * @param {object} c - the client record that ended
   * @param {string} reason
   * @param {boolean} beforeReply - it never answered anything
   */
  function onChildExit(c, reason, beforeReply) {
    if (c.retired || closed) return;
    // A GPU retry that dies while loading is reported by that retry, not here.
    if (c.trial) return;
    if (client === c) {
      client = null;
      ready = false;
      stopGuard();
    }
    if (c.device === 'cuda' && c.plan.systemd && beforeReply) {
      log(`voice: systemd launch failed (${reason}); starting the CUDA child without systemd`);
      startChild('cuda', false);
      return;
    }
    if (c.device === 'cuda') {
      log(`voice: CUDA child stopped (${reason}); restarting on the CPU`);
      startChild('cpu', false);
      noteFallback();
      return;
    }
    error = reason;
    log('voice: ' + reason);
  }

  /**
   * Take a child out of service on purpose (guard, failed start, shutdown). Its exit is then not an error.
   * @param {object} c - the client record
   */
  function retire(c) {
    c.retired = true;
    if (client === c) {
      client = null;
      ready = false;
    }
    stopGuard();
    c.stop();
  }

  /**
   * While the child runs on the card, check the card every 30 s and move voice to the CPU when it is too full.
   * @param {object} c - the CUDA client record
   */
  function startGuard(c) {
    stopGuard();
    guardTimer = setInterval(() => guardCheck(c), guardMs);
    if (guardTimer.unref) guardTimer.unref();
  }

  /** Stop the card check. */
  function stopGuard() {
    if (guardTimer) clearInterval(guardTimer);
    guardTimer = null;
  }

  /**
   * One card check. Above the limit the CUDA child is retired and voice restarts on the CPU.
   * @param {object} c - the CUDA client record being watched
   */
  async function guardCheck(c) {
    if (c.retired || client !== c) return;
    const card = await vdev.queryCard(uuid, runSmi);
    if (c.retired || client !== c) return;
    if (vdev.guardTripped(card)) {
      log(`voice: card at ${card.used} MiB, over the desktop limit; moving voice to the CPU`);
      retire(c);
      startChild('cpu', false);
      noteFallback();
    }
  }

  /**
   * Wait before the next GPU attempt after a failure: the base wait times 1, 2, 4, then 6.
   * @returns {number} milliseconds
   */
  function retryWait() {
    return vdev.retryWaitMs(retryBase, retry.fails);
  }

  /**
   * Wait before looking again while voice is busy or the card is too full.
   * @returns {number} milliseconds
   */
  function busyWait() {
    return vdev.busyWaitMs(retryBase);
  }

  /**
   * Set the one GPU retry timer.
   * @param {number} ms
   */
  function scheduleRetry(ms) {
    clearTimeout(retry.timer);
    retry.nextMs = ms;
    retry.timer = setTimeout(retryTick, ms);
    if (retry.timer.unref) retry.timer.unref();
  }

  /** Stop the GPU retry timer. */
  function stopRetry() {
    clearTimeout(retry.timer);
    retry.timer = null;
  }

  /**
   * Called whenever voice has just moved to the CPU. Starts the retry timer when retries are allowed.
   */
  function noteFallback() {
    if (!gpuRetry || closed || retry.timer || retry.busy) return;
    scheduleRetry(retryWait());
  }

  /**
   * True when any open audio socket has hands-free on.
   * @returns {boolean}
   */
  function handsFreeOn() {
    for (const s of sockets) {
      if (s.handsFree) return true;
    }
    return false;
  }

  /**
   * True when voice is not in use: no speech queued or playing, no push-to-talk recording, and no hands-free
   * listening. A GPU retry starts only then, so the swap never cuts into a reply or a recording.
   * @returns {boolean}
   */
  function voiceIdle() {
    if (ttsPending > 0 || handsFreeOn()) return false;
    for (const s of sockets) {
      if (s.playing || s.ptt) return false;
    }
    return true;
  }

  /**
   * One GPU check. It does something only while voice runs on the CPU, is idle, and the card has room.
   * Otherwise it waits and looks again.
   */
  async function retryTick() {
    retry.timer = null;
    if (closed || !gpuRetry || retry.busy) return;
    const cpu = client;
    if (!cpu || !cpu.alive || cpu.device !== 'cpu') return;
    if (!ready || !voiceIdle()) return scheduleRetry(busyWait());
    const card = await vdev.queryCard(uuid, runSmi);
    if (closed || client !== cpu) return;
    if (!vdev.cardReady(card)) return scheduleRetry(retryWait());
    if (!voiceIdle()) return scheduleRetry(busyWait());
    await attemptGpu(cpu);
  }

  /**
   * Load the models on the GPU in a new child, next to the running CPU child. If the load works and voice is
   * still idle, the new child takes every new request and the CPU child is stopped once its last request is done.
   * If it fails, the new child is killed, voice stays on the CPU, and the next check waits longer.
   * @param {object} cpu - the CPU client record in service
   */
  async function attemptGpu(cpu) {
    retry.busy = true;
    log('voice: retrying the GPU');
    const t = newClient('cuda', planFor('cuda', true), (reason, beforeReply) => onChildExit(t, reason, beforeReply));
    t.trial = true;
    trial = t;
    let loaded;
    try {
      loaded = await withTimeout(
        t.call('init', { modelsDir: ctx.config.modelsDir, device: 'cuda', sherpaDir: vdev.GPU_NODE_DIR }),
        GPU_LOAD_MS,
        'the GPU load timed out',
      );
    } catch (e) {
      dropTrial(t);
      retry.busy = false;
      if (closed) return;
      retry.fails += 1;
      const next = retryWait();
      log(`voice: GPU retry failed (${e.message}), next in ${minutes(next)} min`);
      scheduleRetry(next);
      return;
    }
    if (closed || client !== cpu || !cpu.alive) {
      dropTrial(t);
      retry.busy = false;
      return;
    }
    if (!voiceIdle()) {
      dropTrial(t);
      retry.busy = false;
      scheduleRetry(busyWait());
      return;
    }
    // Swap: new requests go to the GPU child from here on. The CPU child finishes what it has, then stops.
    trial = null;
    t.trial = false;
    retry.busy = false;
    retry.fails = 0;
    client = t;
    chosen = loaded.device || 'cuda';
    ready = true;
    error = '';
    startGuard(t);
    cpu.retired = true;
    stopWhenIdle(cpu);
    log('voice: back on cuda');
  }

  /**
   * Kill a GPU child that did not make it into service.
   * @param {object} t - the trial client record
   */
  function dropTrial(t) {
    t.retired = true;
    if (trial === t) trial = null;
    t.stop();
  }

  /**
   * Stop a child once its last request has answered, or after DRAIN_MS if one never does.
   * @param {object} c - the client record to stop
   */
  function stopWhenIdle(c) {
    const limit = setTimeout(() => c.stop(), DRAIN_MS);
    if (limit.unref) limit.unref();
    c.whenIdle().then(() => {
      clearTimeout(limit);
      c.stop();
    });
  }

  /**
   * Send a request to the current child.
   * @param {string} op
   * @param {object} [payload]
   * @returns {Promise<object>}
   */
  function call(op, payload = {}) {
    if (!client || !client.alive) return Promise.reject(new Error('voice worker is not running'));
    return client.call(op, payload);
  }

  // The voice worker runs only while the Microphone and voice switch is on (permissions.voice). Turning it on starts the worker,
  // turning it off stops it (see onSettings). ANVIL_VOICE=off never starts it.
  const voiceSwitchOn = () => !!permissions.of(ctx.settings).voice;
  const VOICE_SWITCH_OFF = 'voice is off (the Microphone and voice switch is off)';
  let workerOn = false;

  function startWorker() {
    if (closed || workerOn) return;
    workerOn = true;
    error = '';
    boot().catch((e) => {
      error = e.message;
      log('voice: could not start: ' + error);
    });
  }

  /** Stops the voice worker and its timers, as close() does, but leaves the Pocket TTS process and the listeners alone. */
  function stopWorker() {
    if (!workerOn) return;
    workerOn = false;
    stopGuard();
    stopRetry();
    if (trial) dropTrial(trial);
    const c = client;
    client = null;
    ready = false;
    vadOwner = null;
    error = VOICE_SWITCH_OFF;
    log('voice: stopped (the Microphone and voice switch is off)');
    if (c) {
      c.retired = true;
      c.stop();
    }
  }

  if (ctx.config && ctx.config.voiceEnabled === false) {
    error = 'voice is off (ANVIL_VOICE=off)';
  } else {
    if (voiceSwitchOn()) startWorker();
    else error = VOICE_SWITCH_OFF;
    tts.start().catch((e) => log('voice: Pocket TTS could not start: ' + e.message));
  }

  /**
   * Current settings for the voice section.
   * @returns {object}
   */
  function voiceSettings() {
    return ctx.settings.get().voice || {};
  }

  /**
   * Send a message to one audio socket.
   * @param {object} sock - socket record
   * @param {object} msg
   */
  function send(sock, msg) {
    if (sock.ws.readyState !== OPEN) return;
    try {
      sock.ws.send(JSON.stringify(msg));
    } catch (e) {
      log('voice: send failed: ' + e.message);
    }
  }

  /**
   * Record that the user did something on this socket: a push-to-talk press, speech heard by hands-free, or a
   * page 'active' message. The most recently active socket is the one replies go to, and among hands-free
   * sockets it is the one that feeds the VAD.
   * @param {object} sock - socket record
   */
  function markActive(sock) {
    sock.active = ++tick;
    syncOwner();
  }

  /**
   * The newest open audio socket that belongs to a page (reconnects keep the id, so the newest one wins).
   * @param {string} clientId - '' matches nothing
   * @returns {object|null} socket record
   */
  function socketFor(clientId) {
    if (!clientId) return null;
    let best = null;
    for (const s of sockets) {
      if (s.clientId !== clientId || s.ws.readyState !== OPEN) continue;
      if (!best || s.connected > best.connected) best = s;
    }
    return best;
  }

  /**
   * Choose the socket a reply is spoken on: the sender's socket when it is still open, else the most recently
   * active open socket, else the most recently connected open socket. Null when none is open.
   * @param {string} clientId - client id of the message that started the reply ('' when unknown)
   * @returns {object|null} socket record
   */
  function pickTarget(clientId) {
    const sender = socketFor(clientId);
    if (sender) return sender;
    let active = null;
    let newest = null;
    for (const s of sockets) {
      if (s.ws.readyState !== OPEN) continue;
      if (s.active && (!active || s.active > active.active)) active = s;
      if (!newest || s.connected > newest.connected) newest = s;
    }
    return active || newest;
  }

  /**
   * The socket a reply is spoken on. It is chosen when the reply's first chunk is about to be sent, kept for the
   * rest of the reply, and chosen again only if that socket has closed.
   * @param {object} reply - timing record from newReply()
   * @returns {object|null} socket record, or null when no socket is open
   */
  function targetFor(reply) {
    const cur = reply.target;
    if (cur && sockets.has(cur) && cur.ws.readyState === OPEN) return cur;
    reply.target = pickTarget(reply.client);
    if (reply.target) {
      const open = [...sockets].filter((s) => s.ws.readyState === OPEN).length;
      log(`voice: reply spoken on 1 of ${open} devices`);
    }
    return reply.target;
  }

  /**
   * The voice state one socket should see: it is listening when it is push-to-talk recording or it feeds the VAD.
   * Every socket sees whether we are speaking.
   * @param {object} sock - socket record
   * @returns {{type: string, listening: boolean, generating: boolean}}
   */
  function stateMsg(sock) {
    return { type: 'voice.state', listening: !!sock.ptt || sock === vadOwner, generating: ttsPending > 0 };
  }

  /**
   * Tell every open audio socket whether it is listening and whether we are speaking.
   * Each socket is sent only what changed for it.
   */
  function broadcastState() {
    for (const s of sockets) {
      if (s.ws.readyState !== OPEN) continue;
      const msg = stateMsg(s);
      const key = JSON.stringify(msg);
      if (key === s.lastState) continue;
      s.lastState = key;
      send(s, msg);
    }
  }

  /**
   * Text shown to a user while voice cannot work.
   * @returns {string}
   */
  function notReadyText() {
    return error ? 'Voice is not ready: ' + error : 'Voice is still loading.';
  }

  /**
   * Convert a binary WebSocket frame into a Float32Array that owns its memory.
   * @param {Buffer|ArrayBuffer|Buffer[]} data
   * @returns {Float32Array}
   */
  function toFloat32(data) {
    const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    const n = Math.floor(buf.byteLength / 4);
    return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + n * 4));
  }

  /**
   * Join recorded chunks into one array.
   * @param {Float32Array[]} chunks
   * @param {number} total - total number of samples
   * @returns {Float32Array}
   */
  function concat(chunks, total) {
    const out = new Float32Array(total);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  }

  /**
   * Hand a finished transcript to the rest of the server.
   * Filler-only speech is dropped. A push-to-talk press always gets an answer
   * on its own socket, even an empty one, so the app can leave "Listening".
   * @param {object} sock - the socket that spoke
   * @param {string} raw - recognizer output
   * @param {boolean} isPtt - true for push-to-talk, false for hands-free
   * @param {object|null} view - the tab the owner had open when he pressed (push-to-talk only), or null
   */
  function deliver(sock, raw, isPtt, view = null) {
    const text = isFillerOnly(raw) ? '' : String(raw).trim();
    if (!text && !isPtt) return;
    if (text) {
      log('voice: heard ' + text.split(/\s+/).length + ' words');
      if (voiceSettings().autoSend) sendToPm(text, sock, view);
      ctx.bus.emit('voice.transcript', { text, final: true });
    }
    send(sock, { type: 'transcript', text, final: true });
  }

  /**
   * Give recognized text to the Project Manager as a voice message. The reply goes back to the socket it came from.
   * @param {string} text
   * @param {object} sock - the socket that spoke
   * @param {object|null} view - the tab the owner had open, or null (pm.js checks it)
   */
  function sendToPm(text, sock, view = null) {
    turnClient = sock.clientId;
    try {
      // The registry picks the PM for this view (a project PM's tab or doc); without it the main PM gets the message.
      const target = ctx.ppm && typeof ctx.ppm.pmFor === 'function' ? ctx.ppm.pmFor(view) : ctx.pm;
      Promise.resolve(target.send(text, 'voice', [], [], view, sock.tag || null)).catch((e) => log('voice: pm.send failed: ' + e.message));
    } catch (e) {
      log('voice: pm.send failed: ' + e.message);
    }
  }

  /**
   * Start a push-to-talk recording on this socket. Push-to-talk always wins:
   * any speech still queued or generating is cancelled, and this socket's
   * playing flag is cleared, so its audio is accepted.
   * @param {object} sock
   * @param {object} [msg] - the ptt.start message; msg.view is the tab the owner had open, kept for the send
   */
  function startPtt(sock, msg = {}) {
    markActive(sock);
    if (!ready) return send(sock, { type: 'error', text: notReadyText() });
    stopSpeech();
    sock.playing = false;
    sock.ptt = { chunks: [], total: 0, view: msg.view };
    broadcastState();
  }

  /**
   * Finish a push-to-talk recording and transcribe it.
   * Presses shorter than MIN_PTT_SECONDS are ignored, but the socket still gets an empty final transcript.
   * Logs how long the recognizer took, with the audio length and the device, but never the words.
   * @param {object} sock
   * @param {object} [msg] - the ptt.end message; its view (if an object) wins over the one kept at the press
   */
  function endPtt(sock, msg = {}) {
    const ptt = sock.ptt;
    if (!ptt) return;
    sock.ptt = null;
    const view = msg.view && typeof msg.view === 'object' ? msg.view : ptt.view || null;
    broadcastState();
    if (ptt.total < MIN_PTT_SECONDS * SAMPLE_RATE) {
      send(sock, { type: 'transcript', text: '', final: true });
      return;
    }
    const samples = concat(ptt.chunks, ptt.total);
    const t0 = Date.now();
    call('decode', { samples, sampleRate: SAMPLE_RATE })
      .then((r) => {
        log(`voice: stt ${Date.now() - t0} ms for ${(samples.length / SAMPLE_RATE).toFixed(1)} s audio (${chosen})`);
        deliver(sock, r.text, true, view);
      })
      .catch((e) => send(sock, { type: 'error', text: 'Transcription failed: ' + e.message }));
  }

  /**
   * Cancel a push-to-talk recording: the partial audio is dropped and nothing is transcribed.
   * The client is sent nothing back. Clearing sock.ptt is enough to stop the transcript, because
   * a later ptt.end from this socket finds no recording and returns early in endPtt.
   * Logs the cancel, never the words.
   * @param {object} sock
   */
  function cancelPtt(sock) {
    const had = !!sock.ptt;
    sock.ptt = null;
    if (had) {
      log('voice: push-to-talk cancelled, partial audio dropped');
      broadcastState();
    }
  }

  /**
   * Turn hands-free listening on or off for this socket. Many pages can have it on at once;
   * syncOwner picks the one that feeds the VAD.
   * @param {object} sock
   * @param {boolean} on
   */
  function setHandsfree(sock, on) {
    if (on) {
      if (!ready) return send(sock, { type: 'error', text: notReadyText() });
      sock.handsFree = true;
    } else {
      sock.handsFree = false;
    }
    syncOwner();
  }

  /**
   * The hands-free socket that should feed the VAD: the one the user touched most recently. Ties, including
   * a tie at zero, go to the socket that connected last. Sockets that are not open are skipped.
   * @returns {object|null} socket record, or null when no open socket has hands-free on
   */
  function hfOwner() {
    let best = null;
    for (const s of sockets) {
      if (!s.handsFree || s.ws.readyState !== OPEN) continue;
      if (!best || s.active > best.active || (s.active === best.active && s.connected > best.connected)) best = s;
    }
    return best;
  }

  /**
   * Make the VAD owner the socket hfOwner() picks. When that changes, the VAD is reset, the change is logged
   * once (no ids, no words), and every socket gets its new state.
   */
  function syncOwner() {
    const next = hfOwner();
    if (next === vadOwner) return;
    vadOwner = next;
    if (next) {
      let open = 0;
      for (const s of sockets) {
        if (s.handsFree && s.ws.readyState === OPEN) open += 1;
      }
      log(`voice: hands-free listens on 1 of ${open} hands-free devices`);
    }
    resetVad();
    broadcastState();
  }

  /**
   * The threshold and the silence the VAD uses now. Driving mode waits longer before a sentence ends.
   * @returns {{threshold: number, minSilence: number}} silence in seconds
   */
  function vadParams() {
    const v = voiceSettings();
    const driving = !!((ctx.settings.get().pm || {}).driving);
    return {
      threshold: Number(v.vadThreshold) || 0.5,
      minSilence: ((Number(v.minSilenceMs) || 800) + (driving ? DRIVING_EXTRA_SILENCE_MS : 0)) / 1000,
    };
  }

  /**
   * A text key for a threshold and silence pair, so a change can be spotted.
   * @param {{threshold: number, minSilence: number}} p
   * @returns {string}
   */
  function paramsKey(p) {
    return p.threshold + ':' + p.minSilence;
  }

  /**
   * Clear the VAD, applying the current threshold, silence and driving settings.
   */
  function resetVad() {
    const p = vadParams();
    vadApplied = paramsKey(p);
    call('vadReset', p).catch((e) => {
      if (!closed) log('voice: vad reset failed: ' + e.message);
    });
  }

  /**
   * Settings changed. When hands-free is listening and its threshold or silence changed, the VAD is reset.
   */
  function onSettings() {
    if (!closed && !(ctx.config && ctx.config.voiceEnabled === false)) {
      if (voiceSwitchOn()) startWorker();
      else stopWorker();
    }
    if (vadOwner === null) return;
    if (paramsKey(vadParams()) !== vadApplied) resetVad();
  }

  /**
   * Handle a JSON control message from an audio socket.
   * @param {object} sock
   * @param {string|Buffer} raw
   */
  function onText(sock, raw) {
    const msg = JSON.parse(String(raw));
    switch (msg.type) {
      case 'ptt.start':
        return startPtt(sock, msg);
      case 'ptt.end':
        return endPtt(sock, msg);
      case 'ptt.cancel':
        return cancelPtt(sock);
      case 'handsfree':
        return setHandsfree(sock, !!msg.on);
      case 'tts.playing':
        sock.playing = !!msg.on;
        return;
      case 'tts.stop':
        return stopSpeech();
      case 'active':
        return markActive(sock);
      default:
        return;
    }
  }

  /**
   * Handle an audio frame (Float32LE mono 16 kHz).
   * Push-to-talk frames are always accepted. Hands-free frames are dropped while
   * speech is playing or being generated, so the microphone does not hear our own voice.
   * @param {object} sock
   * @param {Buffer|ArrayBuffer|Buffer[]} data
   */
  function onBinary(sock, data) {
    if (!ready) return;
    const samples = toFloat32(data);
    if (sock.ptt) {
      const ptt = sock.ptt;
      const room = MAX_PTT_SECONDS * SAMPLE_RATE - ptt.total;
      if (room <= 0) return;
      const part = samples.length > room ? samples.subarray(0, room) : samples;
      ptt.chunks.push(part);
      ptt.total += part.length;
      return;
    }
    if (sock.playing || ttsPending > 0) return;
    if (!sock.handsFree) return;
    // Only the hands-free socket that feeds the VAD is heard. The owner is checked first, so the page
    // the user just touched is heard at once.
    syncOwner();
    if (vadOwner !== sock) return;
    call('vadAccept', { samples })
      .then((r) => {
        // Speech heard on this socket makes it the most recently active one.
        if (r.texts.length) markActive(sock);
        for (const text of r.texts) deliver(sock, text, false);
      })
      .catch((e) => log('voice: hands-free decode failed: ' + e.message));
  }

  /**
   * Remove a socket that closed.
   * @param {object} sock
   */
  function detach(sock) {
    sockets.delete(sock);
    sock.ptt = null;
    syncOwner();
    broadcastState();
  }

  /**
   * Serve one /audio socket. The socket is not closed here; the caller owns it.
   * @param {object} ws - WebSocket (ws library API: send, on, readyState)
   * @param {object} [query] - the connection's query parameters; `client` names the page (missing for old pages)
   * @param {object|null} [tag] - the client and place of the request that opened the socket (server/place.js); pm.js checks it
   */
  function attach(ws, query, tag = null) {
    const sock = {
      ws,
      ptt: null,
      playing: false,
      handsFree: false,
      tag,
      clientId: cleanClientId(query && query.client),
      active: 0,
      connected: ++tick,
      lastState: '',
    };
    sockets.add(sock);
    ws.on('message', (data, isBinary) => {
      try {
        if (isBinary === false || typeof data === 'string') onText(sock, data);
        else onBinary(sock, data);
      } catch (e) {
        log('voice: bad audio message: ' + e.message);
      }
    });
    ws.on('close', () => detach(sock));
    ws.on('error', (e) => log('voice: audio socket error: ' + e.message));
    const state = stateMsg(sock);
    sock.lastState = JSON.stringify(state);
    send(sock, state);
  }

  /**
   * A page did something: it sent a message, or the user touched it. Its newest open audio socket becomes the most
   * recently active one, and the reply to the message it sent goes back to it. Missing or unknown ids mean no
   * preferred socket, so the reply goes to the most recently active one.
   * @param {string} clientId - the page's client id ('' when none)
   */
  function noteActive(clientId) {
    const sock = socketFor(clientId);
    if (!sock) {
      turnClient = '';
      return;
    }
    markActive(sock);
    turnClient = sock.clientId;
  }

  /**
   * Take the client id of the message that started the next reply. A reply takes it once, so a later reply
   * (an agent event, say) does not inherit it.
   * @returns {string} client id, or '' when there is none
   */
  function takeTurnClient() {
    const c = turnClient;
    turnClient = '';
    return c;
  }

  /**
   * Whether a row (a pm entry or a pm.partial message) comes from a PM that driving mode may speak. The main PM always may:
   * its rows carry no pm field, or pm 'main'. A project PM's rows carry pm 'ppm:<project>', and they may only when
   * pm.drivingVoice is 'all'. The default 'main-only' refuses them.
   * @param {object} row
   * @returns {boolean} true for a main-PM row, or a project PM row while pm.drivingVoice is 'all'
   */
  function speakerAllowed(row) {
    if (!row.pm || row.pm === 'main') return true;
    if (typeof row.pm === 'string' && row.pm.startsWith('ppm:')) {
      const pm = ctx.settings.get().pm || {};
      return pm.drivingVoice === 'all';
    }
    return false;
  }

  /**
   * The chat a row belongs to: its docId for a doc, 'ppm:<project>' for a project PM's own row, or null for the PM tab.
   * @param {object} row - a pm entry or a pm.partial message
   * @returns {string|null}
   */
  function rowChat(row) {
    if (chatOwner.keyOf(row.docId)) return chatOwner.keyOf(row.docId);
    return typeof row.pm === 'string' && row.pm.startsWith('ppm:') ? row.pm : null;
  }

  /** The chat key of the owner's view (presence.js): null for the PM tab, another view, or when presence is not there. */
  function presenceChat() {
    const p = ctx.presence;
    return p && typeof p.chatKeyOfView === 'function' ? chatOwner.keyOf(p.chatKeyOfView()) : null;
  }

  /**
   * Whether the reply a row belongs to is read aloud. Decided once per reply, by its first partial or its entry.
   * Driving mode speaks what pm.drivingVoice allows ('all' speaks every PM, 'main-only' the main PM). Otherwise a reply
   * The owner started himself is spoken (client: the sender of its message, '' for none), and so is a reply in the chat the owner is
   * in now: the row's chat (see rowChat: a doc, a project PM's own chat, or the PM tab) against the chat of the owner's view
   * (null for the PM tab or any other view). A reply in another chat is not spoken; it is logged once.
   * @param {object} row - a pm entry or a pm.partial message
   * @param {string} client - the sender of the message that started the reply, or ''
   * @returns {boolean}
   */
  function replySpoken(row, client) {
    const pm = ctx.settings.get().pm || {};
    if (pm.driving) return pm.drivingVoice === 'all' || speakerAllowed(row);
    if (client) return true;
    const there = rowChat(row);
    const here = presenceChat();
    if (chatOwner.sameKey(there, here)) return true;
    log(`voice: not spoken (chat ${there || 'pm'}, ${ownerName()} in ${here || 'pm'})`);
    return false;
  }

  /**
   * Cancel speech: queued sentences are dropped, and the one being generated is not sent.
   * The message still streaming in is cancelled too: the rest of it is not spoken. Pocket is told to stop its
   * sentence at once, so no more audio comes from it.
   */
  function stopSpeech() {
    ttsEpoch += 1;
    if (stream) stream.cancelled = true;
    tts.cancel();
    broadcastState();
  }

  /**
   * A new reply's timing record. Every chunk of the reply is counted against it.
   * @param {string} [client=''] - client id of the message that started the reply ('' for an agent event)
   * @returns {{start: number, chunks: number, playEnd: number, maxGap: number, pending: number, closed: boolean, logged: boolean, client: string, target: object|null}}
   */
  function newReply(client = '') {
    return { start: Date.now(), chunks: 0, playEnd: 0, maxGap: 0, pending: 0, closed: false, logged: false, client, target: null };
  }

  /**
   * Say that the reply has no more text coming. Its gap line is logged once the last sentence is done.
   * @param {object} reply
   */
  function closeReply(reply) {
    reply.closed = true;
    maybeLogGaps(reply);
  }

  /**
   * Log the longest wait between two sentences of a reply, once the reply is closed and all of it is generated.
   * @param {object} reply
   */
  function maybeLogGaps(reply) {
    if (reply.closed && reply.pending === 0 && reply.chunks > 0 && !reply.logged) {
      reply.logged = true;
      log(`voice: speech gaps max ${Math.round(reply.maxGap)} ms`);
    }
  }

  /**
   * Track one audio piece against its reply: when it was ready, how long it plays, and the gap before it.
   * The first one logs the time from the reply's start to its first audio, and which engine made it.
   * @param {object} reply
   * @param {number} seconds - length of the piece's audio
   * @param {string} label - engine and device, e.g. pocket-cuda or kokoro-cpu
   */
  function noteChunk(reply, seconds, label) {
    const at = Date.now() - reply.start;
    const dur = seconds * 1000;
    if (reply.chunks === 0) {
      log(`voice: first audio ${at} ms after reply start (${label})`);
      reply.playEnd = at + dur;
    } else {
      reply.maxGap = Math.max(reply.maxGap, at - reply.playEnd, 0);
      reply.playEnd = Math.max(reply.playEnd, at) + dur;
    }
    reply.chunks += 1;
  }

  /**
   * Queue speech for one text. Jobs run in order on one chain; a stop cancels the ones not yet started.
   * @param {string} text - message text (markdown is cleaned up first)
   * @param {string} entryId - id sent with the chunks (the transcript entry, or the turn while streaming)
   * @param {object} reply - timing record from newReply()
   * @returns {Promise<void>} resolves when the job ends or is cancelled
   */
  function queueSpeech(text, entryId, reply) {
    const epoch = ttsEpoch;
    ttsPending += 1;
    reply.pending += 1;
    broadcastState();
    const job = ttsChain
      .then(() => runSpeak(text, entryId, epoch, reply))
      .catch((e) => log('voice: speech failed: ' + e.message))
      .finally(() => {
        ttsPending -= 1;
        reply.pending -= 1;
        broadcastState();
        maybeLogGaps(reply);
      });
    ttsChain = job;
    return job;
  }

  /**
   * Speak text, one sentence at a time, sending each as a tts.chunk to one audio socket (see targetFor).
   * Used for a whole reply, and by the tests.
   * @param {string} text - message text (markdown is cleaned up first)
   * @param {string} entryId - transcript entry the speech belongs to
   * @returns {Promise<void>} resolves when the job ends or is cancelled
   */
  function speak(text, entryId) {
    const reply = newReply(takeTurnClient());
    closeReply(reply);
    return queueSpeech(text, entryId, reply);
  }

  /**
   * The body of one speak job. Each sentence goes to the reply's socket (see targetFor), and nowhere else.
   * Pocket speaks a sentence chunk by chunk, as it is made. When Pocket is down, or fails in the middle of a
   * sentence, Kokoro speaks the whole sentence instead. Nothing is sent once the speech is stopped.
   * @param {string} text
   * @param {string} entryId
   * @param {number} epoch - the ttsEpoch when the job was queued
   * @param {object} reply - timing record for the reply this sentence belongs to
   */
  async function runSpeak(text, entryId, epoch, reply) {
    const sentences = splitSentences(cleanForSpeech(text), MAX_SENTENCE_CHARS);
    const v = voiceSettings();
    // seq counts the messages of this job. noTarget is set when no socket can take audio, and then the job stops.
    let seq = 0;
    let noTarget = false;
    const stopped = () => epoch !== ttsEpoch || noTarget;
    /**
     * Send one audio piece of this job to the reply's socket.
     * @param {Float32Array} samples
     * @param {number} rate - sample rate of samples
     * @param {string} label - engine and device, for the first-audio log
     * @param {boolean} last - true on the final piece of the job, when that is known
     * @returns {boolean} false when nothing was sent
     */
    const sendPiece = (samples, rate, label, last) => {
      if (stopped()) return false;
      const target = targetFor(reply);
      if (!target) {
        noTarget = true;
        return false;
      }
      const wav = encodeWav(samples, rate);
      noteChunk(reply, samples.length / rate, label);
      send(target, { type: 'tts.chunk', entryId, seq: seq++, last, wav: wav.toString('base64') });
      return true;
    };
    for (let i = 0; i < sentences.length; i++) {
      if (stopped()) return;
      const last = i === sentences.length - 1;
      const pocket = tts.state();
      if (pocket.ready) {
        try {
          // Pocket chunks are sent as they are made, before the sentence is known to be over, so they
          // carry last false. The renderer plays chunks back to back and does not use the flag.
          const r = await tts.speak(sentences[i], {
            isCancelled: stopped,
            onChunk: (samples, rate) => sendPiece(samples, rate, `pocket-${pocket.device}`, false),
          });
          if (stopped() || r.cancelled) return;
          continue;
        } catch {
          if (stopped()) return;
          // The reason is not logged: it is not ours to show, and log lines carry no words.
          log('voice: Pocket TTS could not speak a sentence; Kokoro speaks it');
        }
      }
      const r = await call('generate', {
        text: sentences[i],
        sid: Number(v.speaker) || 0,
        speed: Number(v.speed) || 1,
      });
      if (stopped()) return;
      if (!sendPiece(r.samples, r.sampleRate, `kokoro-${chosen}`, last)) return;
    }
  }

  /**
   * A Project Manager message is streaming in (the whole message so far, `pm.partial`).
   * Each complete sentence is queued for speech straight away, so the first audio starts
   * before the reply is finished. The stream state is kept until the entry for that message
   * arrives, which speaks the rest. Quiet replies are never spoken, and neither is a reply
   * that replySpoken refuses (decided here, once, for the whole message).
   * @param {{turnId: string, text: string}} msg
   */
  function onPartial(msg) {
    if (!msg || typeof msg.text !== 'string') return;
    if (msg.text === '') {
      // A message is starting, or its text just ended (before its entries arrive).
      if (stream) {
        if (stream.entries > 0) stream = null;
        else stream.reset = true;
      }
      return;
    }
    if (!stream || stream.turnId !== msg.turnId || stream.reset) {
      // A new message takes the sender of the message that started it. A reset inside the same message keeps it, and
      // keeps whether the message is spoken.
      const same = !!stream && stream.turnId === msg.turnId;
      const client = same ? stream.reply.client : takeTurnClient();
      const kept = same ? stream.skipped : null;
      stream = null;
      if (!ready || !voiceSettings().speak || sockets.size === 0) return;
      const skipped = kept !== null ? kept : !replySpoken(msg, client);
      stream = {
        turnId: msg.turnId,
        text: '',
        spoken: 0,
        reset: false,
        cancelled: false,
        skipped,
        quiet: false,
        entries: 0,
        reply: newReply(client),
      };
    }
    if (stream.cancelled || stream.skipped) return;
    stream.text = msg.text;
    const q = quietState(msg.text);
    if (q === 'quiet') {
      stream.quiet = true;
      return;
    }
    if (q === 'maybe') return;
    const cut = cutSpeakable(msg.text, stream.spoken);
    stream.spoken = cut.next;
    for (const piece of cut.pieces) queueSpeech(piece, stream.turnId, stream.reply);
  }

  /**
   * A Project Manager entry arrived. Replies are spoken when the settings allow it, an audio socket is open, and
   * replySpoken allows the reply's chat (see there).
   * If the start of the reply was already spoken as it streamed, only the rest is spoken. If the streamed text
   * does not match the entry, nothing more is spoken rather than repeating anything. Quiet entries are never spoken.
   * @param {object} entry
   */
  function onPmEntry(entry) {
    if (!entry || entry.role !== 'pm') return;
    // A guest turn's words (guest: <name>) are a side chat with a guest, never read aloud to the owner.
    if (entry.guest) return;
    // A picture the PM showed (show_image) comes with its caption. The caption is shown, not spoken: the PM's own reply speaks.
    if (entry.shown || (Array.isArray(entry.images) && entry.images.length > 0)) return;
    if (entry.quiet) {
      stream = null;
      return;
    }
    const s = stream && stream.reset ? stream : null;
    if (s) s.entries += 1;
    // A reply that was not streamed takes the sender now, whether or not it is spoken.
    const client = s ? '' : takeTurnClient();
    if (!voiceSettings().speak) return;
    if (sockets.size === 0) return;

    if (!s) {
      if (!replySpoken(entry, client)) return;
      const reply = newReply(client);
      queueSpeech(entry.text, entry.id, reply);
      closeReply(reply);
      return;
    }
    if (s.cancelled || s.skipped) return;
    if (s.spoken === 0) {
      queueSpeech(entry.text, entry.id, s.reply);
      closeReply(s.reply);
      return;
    }
    // Later text blocks of a message whose start was already spoken are covered by the stream.
    if (s.entries > 1) return;
    const consumed = s.text.slice(0, s.spoken).trim();
    const full = String(entry.text || '').trim();
    if (!full.startsWith(consumed)) {
      log('voice: the streamed text and the reply differ; nothing more spoken');
      closeReply(s.reply);
      return;
    }
    const rest = full.slice(consumed.length);
    if (/\p{L}/u.test(rest)) queueSpeech(rest, entry.id, s.reply);
    closeReply(s.reply);
  }

  ctx.bus.on('pm.entry', onPmEntry);
  ctx.bus.on('pm.partial', onPartial);
  ctx.bus.on('settings', onSettings);

  /**
   * Current voice state, for /api/state and tests.
   * @returns {{ready: boolean, error: string, device: string}}
   */
  function status() {
    return { ready, error, device: chosen };
  }

  /**
   * GPU retry state, for the tests: failed attempts so far, the wait of the scheduled check, whether a check
   * is scheduled, and whether an attempt is loading now.
   * @returns {{fails: number, nextMs: number, scheduled: boolean, busy: boolean}}
   */
  function retryState() {
    return { fails: retry.fails, nextMs: retry.nextMs, scheduled: retry.timer !== null, busy: retry.busy };
  }

  /**
   * Stop the voice child, the Pocket process and the timers, and forget the sockets. Used by tests and on shutdown.
   * @returns {Promise<void>}
   */
  async function close() {
    closed = true;
    ctx.bus.off('pm.entry', onPmEntry);
    ctx.bus.off('pm.partial', onPartial);
    ctx.bus.off('settings', onSettings);
    stopGuard();
    stopRetry();
    if (trial) dropTrial(trial);
    const pocketDone = tts.close();
    const c = client;
    client = null;
    ready = false;
    sockets.clear();
    if (c) {
      c.retired = true;
      c.stop();
      await new Promise((resolve) => {
        if (c.child.exitCode !== null || c.child.signalCode) return resolve();
        const t = setTimeout(resolve, 3000);
        c.child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    await pocketDone;
  }

  return {
    attach,
    status,
    speak,
    close,
    noteActive,
    retryState,
    ttsState: () => tts.state(),
    ttsRetryState: () => tts.retryState(),
  };
}

module.exports = { create, openClient, WORKER_FILE, DRIVING_EXTRA_SILENCE_MS };
