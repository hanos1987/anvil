'use strict';
// Anvil renderer: voice. Owns the /audio socket, the microphone (AudioWorklet -> 16 kHz Float32
// frames), push-to-talk, hands-free and gapless playback of the PM's spoken replies.
// Other files only call A.voice.* and listen for the events 'voice.ui', 'voice.level' and
// 'voice.transcript'.
(function (A) {
  const V = (A.voice = {
    ui: { listening: false, starting: false, processing: false, speaking: false, handsFree: false, serverListening: false, generating: false, cancelled: false },
    socket: null,
  });

  // One id per page load. The backend speaks a reply on the page that sent the message, so it needs to know us.
  A.clientId = newClientId();
  // The user is told about the page at most this often, so the backend knows which page is in use.
  const ACTIVE_EVERY_MS = 10000;
  let lastActiveSent = 0;

  const ptt = { active: false, started: false, released: false, seq: 0 };
  const mic = { ctx: null, node: null, stream: null, starting: null, sending: false };
  const play = { ctx: null, nextAt: 0, active: new Set(), pending: 0, gen: 0, chain: Promise.resolve(), playing: false };
  let hfActive = false;
  let processingTimer = null;
  let cancelledTimer = null;
  let lastLevelEmit = 0;
  // The kind of pointer used last (mouse, touch or pen). A long-press on a phone is not a right-click.
  let lastPointerType = '';

  const emitUI = () => A.emit('voice.ui', V.ui);
  const voiceSettings = () => A.state.settings.voice || {};

  // ---- socket ---------------------------------------------------------------------------------
  // A random id: a UUID when the browser has one, else 16 random bytes as hex, else Math.random as a last resort.
  function newClientId() {
    try { if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID(); } catch { /* not in a secure context */ }
    const bytes = new Uint8Array(16);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  // Tell the backend this page is in use. Sent at most every ACTIVE_EVERY_MS, unless force is set (a new socket).
  function sendActive(force) {
    const now = Date.now();
    if (!force && now - lastActiveSent < ACTIVE_EVERY_MS) return;
    if (V.socket && V.socket.sendJson({ type: 'active' })) lastActiveSent = now;
  }

  V.connect = () => {
    V.socket = new A.Sock({
      path: '/audio',
      query: () => ({ client: A.clientId }),
      onOpen: (s) => {
        // A fresh socket knows nothing: tell it about hands-free and whether we are speaking.
        hfActive = false;
        if (play.playing) s.sendJson({ type: 'tts.playing', on: true });
        if (document.hasFocus()) sendActive(true);
        V.syncHandsFree();
      },
      onClose: () => {
        if (ptt.active) V.pttCancel(true);
        V.ui.serverListening = false; V.ui.generating = false;
        emitUI();
      },
      onMessage: (data) => {
        let m;
        try { m = JSON.parse(data); } catch { return; }
        if (m.type === 'transcript') {
          clearTimeout(processingTimer);
          V.ui.processing = false;
          emitUI();
          if (m.final !== false) A.emit('voice.transcript', { text: String(m.text || '').trim() });
        } else if (m.type === 'tts.chunk') V.enqueueChunk(m);
        else if (m.type === 'voice.state') {
          V.ui.serverListening = !!m.listening;
          V.ui.generating = !!m.generating;
          emitUI();
        } else if (m.type === 'error') A.toast('error', 'Voice: ' + (m.text || 'error'));
      },
    });
  };
  V.connected = () => !!(V.socket && V.socket.open);

  // ---- microphone -----------------------------------------------------------------------------
  async function openStream() {
    const deviceId = A.local.get('micDevice', '');
    const base = { channelCount: 1, echoCancellation: true, noiseSuppression: true };
    if (deviceId) {
      try { return await navigator.mediaDevices.getUserMedia({ audio: { ...base, deviceId: { exact: deviceId } } }); } catch { /* device gone: fall back */ }
    }
    return navigator.mediaDevices.getUserMedia({ audio: base });
  }

  V.ensureMic = () => {
    if (mic.node) return Promise.resolve();
    if (mic.starting) return mic.starting;
    mic.starting = (async () => {
      const stream = await openStream();
      try {
        const ctx = new AudioContext({ latencyHint: 'interactive' });
        await ctx.audioWorklet.addModule('mic-worklet.js');
        const src = ctx.createMediaStreamSource(stream);
        const node = new AudioWorkletNode(ctx, 'anvil-mic', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
        node.port.onmessage = (e) => onFrame(e.data);
        // The worklet outputs silence; routing it through a zero gain keeps the graph "pulled".
        const mute = ctx.createGain();
        mute.gain.value = 0;
        src.connect(node);
        node.connect(mute);
        mute.connect(ctx.destination);
        if (ctx.state !== 'running') await ctx.resume();
        mic.ctx = ctx; mic.node = node; mic.stream = stream;
        node.port.postMessage({ active: mic.sending });
      } catch (err) {
        stream.getTracks().forEach((t) => t.stop());
        throw err;
      }
    })();
    mic.starting.then(() => { mic.starting = null; }, () => { mic.starting = null; });
    return mic.starting;
  };

  // Drop the mic and reopen it on next use (after the device choice changed).
  V.resetMic = () => {
    if (mic.stream) mic.stream.getTracks().forEach((t) => t.stop());
    if (mic.ctx) mic.ctx.close().catch(() => {});
    mic.ctx = mic.node = mic.stream = null;
  };

  function setSending(on) {
    mic.sending = on;
    if (mic.node) mic.node.port.postMessage({ active: on });
  }

  function onFrame({ pcm, rms }) {
    if (!mic.sending) return;
    if (V.socket) V.socket.send(pcm.buffer);
    const now = performance.now();
    if (now - lastLevelEmit > 40) { lastLevelEmit = now; A.emit('voice.level', Math.min(1, rms * 5)); }
  }

  // ---- push to talk ---------------------------------------------------------------------------
  V.pttDown = async () => {
    if (ptt.active) return;
    if (!A.state.voice || !A.state.voice.ready) {
      A.toast('warn', 'Voice is not ready' + (A.state.voice && A.state.voice.error ? ': ' + A.state.voice.error : ' yet'));
      return;
    }
    if (!V.connected()) { A.toast('warn', 'Voice connection is not ready yet'); return; }
    V.stopSpeaking();
    const my = ++ptt.seq;
    Object.assign(ptt, { active: true, started: false, released: false });
    // A new hold drops the "Cancelled" flash of an earlier one.
    clearTimeout(cancelledTimer); cancelledTimer = null; V.ui.cancelled = false;
    V.ui.starting = true; emitUI();
    try { await V.ensureMic(); } catch (err) {
      ptt.active = false; V.ui.starting = false; emitUI();
      A.toast('error', 'Cannot use the microphone: ' + (err && err.message ? err.message : err));
      return;
    }
    if (my !== ptt.seq || !ptt.active) return;
    if (ptt.released) { ptt.active = false; V.ui.starting = false; emitUI(); return; }
    ptt.started = true;
    V.ui.starting = false; V.ui.listening = true; emitUI();
    V.socket.sendJson({ type: 'ptt.start', view: A.tabs.viewContext() });
    setSending(true);
  };

  V.pttUp = () => {
    if (!ptt.active) return;
    if (!ptt.started) { ptt.released = true; return; }
    const my = ptt.seq;
    ptt.active = false;
    // Keep recording a moment so the last word is not clipped.
    setTimeout(() => {
      if (my !== ptt.seq) return;
      V.socket.sendJson({ type: 'ptt.end', view: A.tabs.viewContext() });
      setSending(hfActive);
      V.ui.listening = false; V.ui.processing = true; emitUI();
      A.emit('voice.level', 0);
      clearTimeout(processingTimer);
      processingTimer = setTimeout(() => { V.ui.processing = false; emitUI(); }, 40000);
    }, 220);
  };

  // Cancel a hold (right-click, Escape, a finger slid off the button) so nothing is transcribed or sent.
  // Does nothing unless a hold is going on, so a release after a cancel is a no-op. If the recording already
  // started, the backend is told to drop the partial audio. quiet skips the "Cancelled" flash (socket closed).
  V.pttCancel = (quiet) => {
    if (!ptt.active) return;
    const wasStarted = ptt.started;
    ptt.seq++;
    ptt.active = false; ptt.started = false;
    setSending(hfActive);
    V.ui.listening = false; V.ui.starting = false;
    if (wasStarted && V.connected()) V.socket.sendJson({ type: 'ptt.cancel' });
    if (!quiet) {
      V.ui.cancelled = true;
      clearTimeout(cancelledTimer);
      cancelledTimer = setTimeout(() => { cancelledTimer = null; V.ui.cancelled = false; emitUI(); }, 1200);
    }
    emitUI();
  };

  // Press once to start, press again to stop: for the global shortcut, which has no key-up.
  V.pttToggle = () => { if (ptt.active) V.pttUp(); else V.pttDown(); };
  V.pttHeld = () => ptt.active;

  // ---- hands-free -----------------------------------------------------------------------------
  // Hands-free lives in settings.voice.handsFree; this applies it to the mic and socket.
  V.syncHandsFree = async () => {
    const want = V.enabled() && !!voiceSettings().handsFree;
    V.ui.handsFree = want;
    emitUI();
    if (want === hfActive) return;
    if (!V.connected()) return;
    if (want) {
      try { await V.ensureMic(); } catch (err) {
        A.toast('error', 'Cannot use the microphone: ' + (err && err.message ? err.message : err));
        V.setHandsFree(false);
        return;
      }
      if (!V.enabled()) { V.resetMic(); return; }
      if (!V.connected() || !voiceSettings().handsFree) return;
      hfActive = true;
      V.socket.sendJson({ type: 'handsfree', on: true });
      setSending(true);
    } else {
      hfActive = false;
      V.socket.sendJson({ type: 'handsfree', on: false });
      setSending(ptt.active && ptt.started);
    }
  };

  V.setHandsFree = async (on) => {
    const prev = !!voiceSettings().handsFree;
    A.state.settings.voice = { ...voiceSettings(), handsFree: on };
    A.emit('settings', A.state.settings);
    try { await A.put('/api/settings', { voice: { handsFree: on } }); } catch (err) {
      A.state.settings.voice = { ...voiceSettings(), handsFree: prev };
      A.emit('settings', A.state.settings);
      A.toast('error', 'Could not change hands-free: ' + err.message);
    }
  };

  V.setSpeak = async (on) => {
    const prev = !!voiceSettings().speak;
    A.state.settings.voice = { ...voiceSettings(), speak: on };
    A.emit('settings', A.state.settings);
    if (!on) V.stopSpeaking();
    try { await A.put('/api/settings', { voice: { speak: on } }); } catch (err) {
      A.state.settings.voice = { ...voiceSettings(), speak: prev };
      A.emit('settings', A.state.settings);
      A.toast('error', 'Could not change the speaker setting: ' + err.message);
    }
  };

  // ---- playback -------------------------------------------------------------------------------
  function playCtx() {
    if (!play.ctx) play.ctx = new AudioContext();
    if (play.ctx.state === 'suspended') play.ctx.resume().catch(() => {});
    return play.ctx;
  }

  // Browsers only let audio start inside a press or tap, so the first one anywhere on the page creates the
  // playback context (playCtx resumes it). Electron has no such rule and skips this; the listeners remove
  // themselves after the first gesture.
  function unlockAudio() {
    const names = ['pointerdown', 'keydown', 'touchend'];
    const unlock = () => {
      names.forEach((n) => document.removeEventListener(n, unlock, true));
      try { playCtx(); } catch { /* no audio device: speech stays silent */ }
    };
    names.forEach((n) => document.addEventListener(n, unlock, true));
  }

  function b64ToBuffer(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }

  function setPlaying(on) {
    if (play.playing === on) return;
    play.playing = on;
    V.ui.speaking = on;
    if (V.socket) V.socket.sendJson({ type: 'tts.playing', on });
    emitUI();
  }

  function checkIdle() {
    if (play.playing && !play.active.size && play.pending === 0) setPlaying(false);
  }

  // A guest's turn is a side chat with the guest, never read aloud to the owner. A chunk for a guest's transcript row is dropped.
  const isGuestRow = (id) => (A.state.transcript || []).some((e) => e.id === id && e.guest);
  V.enqueueChunk = (m) => {
    if (!voiceSettings().speak || !m.wav || isGuestRow(m.entryId)) return;
    const gen = play.gen;
    play.pending++;
    play.chain = play.chain.then(async () => {
      try {
        if (gen !== play.gen) return;
        const ctx = playCtx();
        const buf = await ctx.decodeAudioData(b64ToBuffer(m.wav));
        if (gen !== play.gen) return;
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        const at = Math.max(ctx.currentTime + 0.04, play.nextAt);
        src.start(at);
        play.nextAt = at + buf.duration;
        play.active.add(src);
        src.onended = () => { play.active.delete(src); checkIdle(); };
        setPlaying(true);
      } catch (err) {
        console.error('could not play a speech chunk:', err);
      } finally {
        play.pending--;
        checkIdle();
      }
    });
  };

  V.stopSpeaking = () => {
    const had = play.playing || play.pending > 0 || V.ui.generating;
    play.gen++;
    for (const s of play.active) { try { s.onended = null; s.stop(); } catch { /* already stopped */ } }
    play.active.clear();
    play.nextAt = 0;
    play.pending = 0;
    setPlaying(false);
    if (had && V.socket) V.socket.sendJson({ type: 'tts.stop' });
  };

  // ---- keyboard: hold the PTT key anywhere (not while typing text) ------------------------------
  function typingTarget(t) {
    if (!t || !t.tagName) return false;
    if (t.closest && t.closest('.xterm')) return true;
    if (t.closest && t.closest('.modal')) return true;
    return /^(INPUT|SELECT)$/.test(t.tagName) || t.isContentEditable || (t.tagName === 'TEXTAREA' && t.id !== 'pm-input');
  }
  function matches(e) {
    const k = voiceSettings().pttKey || 'F8';
    return e.key === k || e.code === k || (k.length === 1 && e.key.toLowerCase() === k.toLowerCase());
  }
  V.bindKeys = () => {
    window.addEventListener('keydown', (e) => {
      // Escape while holding the talk key cancels the hold instead of doing anything else.
      if (e.key === 'Escape' && ptt.active) { e.preventDefault(); V.pttCancel(); return; }
      if (e.repeat || !matches(e)) return;
      // Printable keys would be typed text, so those only work outside text fields.
      if (typingTarget(e.target) || (e.key.length === 1 && e.target && e.target.id === 'pm-input')) return;
      e.preventDefault();
      V.pttDown();
    });
    window.addEventListener('keyup', (e) => {
      if (!matches(e)) return;
      if (ptt.active) { e.preventDefault(); V.pttUp(); }
    });
    window.addEventListener('blur', () => { if (ptt.active && ptt.started) V.pttUp(); });
    // Capture phase, so this runs before any menu code. Remember the pointer kind for the contextmenu check below.
    window.addEventListener('pointerdown', (e) => { lastPointerType = e.pointerType; }, true);
    // A right-click while holding cancels the hold and does not open the context menu. Normal menus are untouched.
    window.addEventListener('contextmenu', (e) => {
      if (!ptt.active) return;
      e.preventDefault(); e.stopPropagation();
      // A phone long-press is not a right-click: the menu stays shut, but the hold goes on.
      if (lastPointerType !== 'touch') V.pttCancel();
    }, true);
  };

  // Any press, key, touch or focus change in the window counts as the user being here.
  V.bindActivity = () => {
    ['pointerdown', 'keydown', 'touchstart', 'focus'].forEach((n) => window.addEventListener(n, () => sendActive(false), { capture: true, passive: true }));
  };

  // Wait for the first snapshot. An unavailable audio service would otherwise reconnect forever.
  V.enabled = () => A.state.voice?.error !== 'off' && A.state.settings?.permissions?.voice !== false;
  function syncConnection() {
    if (V.enabled()) {
      if (!V.socket && A.state.connected) V.connect();
      return;
    }
    if (!V.socket) return;
    V.pttCancel(true);
    hfActive = false;
    setSending(false);
    V.resetMic();
    V.socket.close();
    V.socket = null;
  }

  V.init = () => {
    A.on('snapshot', syncConnection);
    A.on('voice.status', syncConnection);
    V.bindKeys();
    V.bindActivity();
    if (window.anvil.web) unlockAudio();
    A.on('settings', () => { syncConnection(); V.syncHandsFree(); });
    if (window.anvil.onVoiceToggle) window.anvil.onVoiceToggle(() => V.pttToggle());
  };
})(window.A);
