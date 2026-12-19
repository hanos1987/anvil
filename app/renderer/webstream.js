'use strict';
// Anvil renderer: a streamed web tab. The site runs in a headless Chrome on the home PC (server/stream.js); the pictures of it
// come back over the /stream websocket and are drawn on a canvas, and the mouse, keyboard, touch and clipboard go back the
// other way. The site's sound comes back too (Opus packets, played through WebCodecs). A.webStream(opts) returns the
// controller that webtab.js uses: go, reload, back, forward, setQuality, setShown, toggleMute, setVolume, setEngine, engine,
// soundState, close, destroy. A tab can run on the real Chrome of the home PC (its video is H.264, decoded here with WebCodecs)
// or on the lighter headless one (JPEG pictures). If this browser cannot decode H.264, the server sends JPEG pictures instead.
// A dropped socket is opened again by itself, with the session id the server gave, so the same page on the home PC carries on.
(function (A) {
  // The picture quality, kept on this device (a missing or broken value is Medium).
  const QUALITY_KEY = 'anvil.webStreamQuality';
  // The sound volume (0 to 100) and whether it is muted, kept on this device.
  const SOUND_KEY = 'anvil.webStreamSound';
  const QUALITIES = [['low', 'Low'], ['med', 'Medium'], ['high', 'High']];
  // Two clicks this close in time and place are a double click (clickCount 2), up to three.
  const DOUBLE_MS = 400;
  const DOUBLE_PX = 5;
  // Pointer moves are sent at most this often (faster while a button is held, so a drag stays smooth).
  const MOVE_MS = 40;
  const DRAG_MS = 25;
  // Wheel events are gathered for this long, then sent as one.
  const WHEEL_MS = 30;
  // The canvas is re-measured this long after the view stops changing size.
  const FIT_MS = 250;
  // Keys that are not printable and never go to the page as a key (the browser's own dead-key and IME states).
  const SKIP_KEYS = ['Dead', 'Unidentified', 'Process'];
  const BUTTONS = ['left', 'middle', 'right'];
  // Sound. The first packets wait this long before they play, so a small wobble in arrival does not cut the sound.
  const JITTER_S = 0.08;
  // Sound queued further ahead of the sound clock than this is dropped, so the sound catches up with the picture.
  const AHEAD_MAX_S = 0.25;
  // A decoded level above this counts as sound (the test hook records when it is heard).
  const LOUD = 0.02;
  // A packet is 0x01, the capture time (a float64 in ms, little endian), then one Opus packet.
  const PACKET_KIND = 1;
  const PACKET_HEAD = 9;
  // Waits between tries to reconnect: half a second, then doubling, never more than 15 seconds.
  const RETRY_MS = [500, 1000, 2000, 4000, 8000, 15000];
  // The close code the server sends when another socket took this page's stream over.
  const TAKEN = 4004;
  const SOUND_UNAVAILABLE = 'Sound is not available from your home PC right now.';
  // Video. A video message is 0x02, a flags byte (bit 0 = keyframe), the capture time (a float64 in ms, little endian), then one
  // H.264 access unit. While more than VIDEO_QUEUE_MAX pictures wait in the decoder, delta pictures are dropped until a key one.
  // Units that come while the decoder is being set up wait in a short hold (VIDEO_HOLD_MAX at most).
  const VIDEO_KIND = 2;
  const VIDEO_HEAD = 10;
  const VIDEO_QUEUE_MAX = 6;
  const VIDEO_HOLD_MAX = 30;
  // The probe for H.264 in this browser: the main profile, level 3.1 (the picture of the real Chrome).
  const H264_PROBE = { codec: 'avc1.4D401F', optimizeForLatency: true };
  // The engines a tab can run on: 'real' is Real Chrome on the home PC, 'fast' the lighter headless one, 'auto' picks by the site.
  const ENGINES = ['auto', 'real', 'fast'];

  function readQuality() {
    try {
      const q = localStorage.getItem(QUALITY_KEY);
      return q === 'low' || q === 'high' ? q : 'med';
    } catch (e) {
      return 'med';
    }
  }
  function saveQuality(q) {
    try {
      localStorage.setItem(QUALITY_KEY, q);
    } catch (e) {
      // not kept this time
    }
  }
  // The sound settings. A missing or broken value is a volume of 80 with sound on.
  function readSound() {
    try {
      const s = JSON.parse(localStorage.getItem(SOUND_KEY) || 'null');
      const v = Number(s && s.v);
      if (!s || !Number.isFinite(v)) return { v: 80, m: false };
      return { v: Math.min(100, Math.max(0, Math.round(v))), m: s.m === true };
    } catch (e) {
      return { v: 80, m: false };
    }
  }
  function saveSound(v, m) {
    try {
      localStorage.setItem(SOUND_KEY, JSON.stringify({ v, m }));
    } catch (e) {
      // not kept this time
    }
  }
  // The modifier bits the server expects: Alt 1, Ctrl 2, Meta 4, Shift 8.
  const modsOf = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
  // A picture from base64 text, as a JPEG blob.
  function jpegBlob(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: 'image/jpeg' });
  }
  // Bytes from base64 text (the OpusHead the server sends).
  function base64Bytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  // Sound needs WebCodecs (AudioDecoder) and an audio context. Without them the speaker button is disabled.
  const soundSupported = () => typeof AudioDecoder === 'function' && !!(window.AudioContext || window.webkitAudioContext);

  // Whether this browser can decode H.264 with WebCodecs (the video of the real Chrome). Checked once; any error means no.
  let h264Check = null;
  const h264Supported = () => {
    if (!h264Check) {
      h264Check = (async () => {
        try {
          if (typeof VideoDecoder !== 'function') return false;
          const r = await VideoDecoder.isConfigSupported(H264_PROBE);
          return !!(r && r.supported);
        } catch (e) {
          return false;
        }
      })();
    }
    return h264Check;
  };

  // The SPS (sequence parameter set, NAL type 7) at the start of an access unit in Annex B form (start codes kept). Returns the
  // codec string ('avc1.' and the profile, constraint flags and level as two hex digits each) and the SPS bytes as hex, which tell
  // when the decoder must be set up again. Null when the unit has no SPS.
  function spsOf(b) {
    for (let i = 0; i + 6 < b.length; i++) {
      // A start code (00 00 01; a 4-byte one has it at its end), then the NAL header byte, which must say SPS.
      if (b[i] !== 0 || b[i + 1] !== 0 || b[i + 2] !== 1 || (b[i + 3] & 0x1f) !== 7) continue;
      // The SPS runs to the next start code (or the end of the unit).
      let end = b.length;
      for (let j = i + 4; j + 2 < b.length; j++) {
        if (b[j] === 0 && b[j + 1] === 0 && b[j + 2] === 1) {
          end = j;
          break;
        }
      }
      let hex = '';
      for (let k = i + 3; k < end; k++) hex += b[k].toString(16).padStart(2, '0');
      // The three bytes after the header: profile_idc, the constraint flags and level_idc.
      const codec = 'avc1.' + [b[i + 4], b[i + 5], b[i + 6]].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
      return { codec, hex };
    }
    return null;
  }

  // The test hooks: what the sound and the picture have done so far (test/e2e/stream.test.js reads them; no secrets here).
  // frames: packets from the server. decoded: chunks the decoder gave back. dropped: packets or chunks thrown away to keep up.
  // peak: the loudest level decoded. loudAt: the times (ms) of the last loud chunks. firstFrameAt and delayMs: when the first
  // packet came and how long the latest one took from the home PC (its capture time to here). ctxState: the audio context's state.
  const audioStats = { frames: 0, decoded: 0, dropped: 0, peak: 0, firstFrameAt: 0, delayMs: 0, loudAt: [] };
  Object.defineProperty(audioStats, 'ctxState', { enumerable: true, get: () => (player.ctx ? player.ctx.state : 'none') });
  window.__streamAudio = audioStats;
  // frames: pictures drawn. lastAt: when the last one came.
  const pictureStats = { frames: 0, lastAt: 0 };
  window.__streamPicture = pictureStats;
  // The video of the real Chrome. frames: video messages from the server. keys: key pictures among them. decoded: pictures the
  // decoder gave back. dropped: pictures thrown away to keep up. errors: decoder failures. codec: the codec in use. w and h: the
  // size of the last picture. lastAt: when the last one was drawn.
  const videoStats = { frames: 0, keys: 0, decoded: 0, dropped: 0, errors: 0, codec: '', w: 0, h: 0, lastAt: 0 };
  window.__streamVideo = videoStats;

  // The sound of the streamed pages. The home browser mixes all its streamed pages into one sound, so only one web tab plays it
  // at a time: the one that asked last. The holder is that tab's controller; the other tabs' packets are ignored.
  const saved = readSound();
  const player = { ctx: null, gain: null, dec: null, nextAt: 0, holder: null, muted: saved.m, volume: saved.v };

  // The audio context and its gain. Made inside a click or key press, since the browser lets sound start only from one.
  function ensureContext() {
    if (player.ctx) return;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    try {
      player.ctx = new Ctx({ sampleRate: 48000 });
    } catch (e) {
      player.ctx = new Ctx();
    }
    player.gain = player.ctx.createGain();
    player.gain.connect(player.ctx.destination);
    applyGain();
  }
  // The volume and the mute, as the gain of the output.
  function applyGain() {
    if (player.gain) player.gain.gain.value = player.muted ? 0 : player.volume / 100;
  }
  // Stops the decoder. Its queued packets go with it.
  function closeDecoder() {
    if (player.dec) {
      try {
        player.dec.close();
      } catch (e) {
        // already closed
      }
    }
    player.dec = null;
    player.nextAt = 0;
  }
  // Stops the sound altogether: the decoder and the audio context.
  function closePlayer() {
    closeDecoder();
    const c = player.ctx;
    player.ctx = null;
    player.gain = null;
    if (c) c.close().catch(() => {});
  }
  // Arms the decoder for the format the server named: Opus, with its OpusHead as the description.
  function armDecoder(m) {
    closeDecoder();
    if (!player.ctx || m.codec !== 'opus') return;
    const dec = new AudioDecoder({
      output: (ad) => {
        if (player.dec === dec) playChunk(ad);
        else ad.close();
      },
      error: () => {
        if (player.dec === dec) closeDecoder();
      },
    });
    player.dec = dec;
    try {
      dec.configure({ codec: 'opus', sampleRate: m.rate || 48000, numberOfChannels: m.ch || 2, description: base64Bytes(m.head || '') });
    } catch (e) {
      closeDecoder();
    }
  }
  // Queues a decoded chunk to play at the next free moment on the sound clock. Nothing here waits on a timer, so a hidden tab
  // keeps its sound. A gap (nothing queued) starts again a little after now; sound queued too far ahead is dropped.
  function schedule(ctx, buf) {
    const now = ctx.currentTime;
    if (!player.nextAt || player.nextAt < now) player.nextAt = now + JITTER_S;
    else if (player.nextAt - now > AHEAD_MAX_S) {
      audioStats.dropped += 1;
      return;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(player.gain);
    src.start(player.nextAt);
    player.nextAt += buf.duration;
  }
  // One decoded chunk: its loudest level is measured for the test hook, then it is queued. The decoder's memory is always freed.
  function playChunk(ad) {
    try {
      const ctx = player.ctx;
      if (!ctx || !player.gain) return;
      const n = ad.numberOfFrames;
      const ch = ad.numberOfChannels;
      const buf = ctx.createBuffer(ch, n, ad.sampleRate);
      let level = 0;
      for (let c = 0; c < ch; c++) {
        const f = new Float32Array(n);
        ad.copyTo(f, { planeIndex: c, format: 'f32-planar' });
        for (let i = 0; i < n; i++) {
          const a = Math.abs(f[i]);
          if (a > level) level = a;
        }
        buf.copyToChannel(f, c);
      }
      audioStats.decoded += 1;
      if (level > audioStats.peak) audioStats.peak = level;
      if (level > LOUD) {
        audioStats.loudAt.push(Date.now());
        if (audioStats.loudAt.length > 200) audioStats.loudAt.shift();
      }
      schedule(ctx, buf);
    } catch (e) {
      // a chunk that cannot be read is skipped
    } finally {
      ad.close();
    }
  }

  // One Opus packet from the server (a binary message). Packets that are too far behind the decoder are dropped, not queued.
  function packet(data) {
    const dv = new DataView(data);
    if (data.byteLength <= PACKET_HEAD || dv.getUint8(0) !== PACKET_KIND) return;
    const now = Date.now();
    if (!audioStats.frames) audioStats.firstFrameAt = now;
    audioStats.frames += 1;
    audioStats.delayMs = now - dv.getFloat64(1, true);
    const dec = player.dec;
    if (!dec || dec.state !== 'configured') return;
    if (dec.decodeQueueSize > 8) {
      audioStats.dropped += 1;
      return;
    }
    dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: audioStats.frames * 20000, data: new Uint8Array(data, PACKET_HEAD) }));
  }

  // One streamed tab. opts: { url, engine, onUrl(info), onLive(on), onSound(state), onEngine(info) } where info is { url, title,
  // canBack, canForward }, state is what soundState() returns and engine is { real, auto } (what the home PC runs the tab on).
  // onLive is called with true once a picture has come, and false when the stream closes.
  // The socket opens on go(). A drop reconnects by itself (with the session, so the same page carries on). A close the server
  // chose (idle, refused) leaves a Reconnect button.
  A.webStream = (opts) => {
    const onUrl = opts.onUrl || (() => {});
    const onLive = opts.onLive || (() => {});
    const onSound = opts.onSound || (() => {});
    const onEngine = opts.onEngine || (() => {});
    let want = opts.url || '';
    // The engine the tab asked for ('auto' unless set), and the engine the home PC reported last (null until it has).
    let engine = ENGINES.includes(opts.engine) ? opts.engine : 'auto';
    let engineInfo = null;
    let sock = null;
    // True once the open message is sent on this socket: nothing else goes out before it.
    let ready = false;
    let active = false;
    let stopped = false;
    let shown = true;
    let sid = null;
    let navPending = false;
    let frameSeen = false;
    // The H.264 decoder of this stream, and whether the server was already asked for JPEG pictures in this session.
    // dec is the decoder; spsHex the SPS it was set up for; setting is true while the browser checks the codec (units that
    // come meanwhile wait in hold); needKey means deltas are dropped until a key picture; failed means the decoder gave up
    // in this session; token tells a late check that it is no longer wanted; ts is the last timestamp given (microseconds).
    const vid = { dec: null, spsHex: '', setting: false, hold: [], needKey: true, failed: false, token: null, ts: 0 };
    let novideoSent = false;
    let lastErr = '';
    let pending = null;
    let painting = false;
    let lastMove = 0;
    let lastClick = { t: 0, x: 0, y: 0, n: 0 };
    let wheel = null;
    let wheelTimer = null;
    let fitTimer = null;
    // The size the server was last told, as 'WxH': the open message (with its fallback) or a resize. fitNow sends a resize only
    // when the view differs from it.
    let sentSize = '';
    let retryTimer = null;
    let retryTries = 0;
    // This stream's sound: on when the server has been asked for it, and refused when the server has no sound for the page.
    const sound = { on: false, refused: false };
    // Hands the sound to another web tab: this stream stops sending its sound (the other tab asked last).
    const holder = {
      silence() {
        sound.on = false;
        send({ t: 'audio', on: false });
        notifySound();
      },
    };

    const canvas = A.el('canvas', { class: 'web-canvas', tabindex: '0', 'aria-label': 'The streamed page. Click, type and scroll here.' });
    const ctx = canvas.getContext('2d');
    const msgText = A.el('div', { class: 'web-stream-msgtext', text: '' });
    const reconnect = A.el('button', { class: 'btn small primary web-stream-reconnect', type: 'button', text: 'Reconnect' });
    const msg = A.el('div', { class: 'web-stream-msg' }, msgText, reconnect);
    // A small label over the last picture while the connection is being opened again.
    const badge = A.el('div', { class: 'web-stream-badge hidden', text: 'Reconnecting...', role: 'status' });
    const view = A.el('div', { class: 'web-stream hidden' }, canvas, msg, badge);

    // The overlay: a message while there is no picture, or while the connection is down. null hides it.
    function setMsg(text, withReconnect) {
      msg.classList.toggle('hidden', !text);
      msgText.textContent = text || '';
      reconnect.classList.toggle('hidden', !withReconnect);
    }
    // The label over the picture while the stream is opened again.
    function setBadge(on) {
      badge.classList.toggle('hidden', !on);
    }

    // The viewport the page should have: the size of the view, in CSS pixels.
    function size() {
      const r = view.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    }

    // Sends one message if the socket is open and its open message has gone; otherwise nothing is sent (the open message carries
    // the address).
    function send(obj) {
      if (sock && sock.open && ready) sock.sendJson(obj);
    }

    // The page is hidden when the window is hidden or this Anvil tab is not on screen. The home PC then sends fewer pictures.
    const hiddenNow = () => document.hidden || !shown;

    // The canvas position of a pointer, in the viewport's pixels (the canvas may be drawn at another size).
    function pos(e) {
      const r = canvas.getBoundingClientRect();
      const sx = r.width ? canvas.width / r.width : 1;
      const sy = r.height ? canvas.height / r.height : 1;
      return { x: Math.round((e.clientX - r.left) * sx), y: Math.round((e.clientY - r.top) * sy) };
    }

    // The size of the picture the canvas shows: the x and y of a pointer message are in it. The server maps them to the page
    // from this size, so a canvas drawn at another size still points at the right spot.
    const picSpace = () => ({ pw: canvas.width, ph: canvas.height });

    // Tells the stream the view is hidden or on screen again.
    function sendVis() {
      send({ t: 'vis', hidden: hiddenNow() });
    }

    // Starts the sound for this stream. It is called inside the click or key press that asked for it. The sound of another web
    // tab stops, because only one tab's sound is played.
    function startSound() {
      if (!soundSupported()) return false;
      if (player.holder && player.holder !== holder) player.holder.silence();
      player.holder = holder;
      ensureContext();
      if (player.ctx.state !== 'running') player.ctx.resume().catch(() => {});
      if (!sound.on) {
        sound.on = true;
        send({ t: 'audio', on: true });
      }
      notifySound();
      return true;
    }
    // Stops the sound of this stream (its decoder and audio context), and tells the server.
    function stopSound() {
      if (sound.on) send({ t: 'audio', on: false });
      sound.on = false;
      if (player.holder === holder) {
        player.holder = null;
        closePlayer();
      }
      notifySound();
    }
    // The sound as the controls show it.
    function soundState() {
      return {
        supported: soundSupported(),
        on: sound.on && player.holder === holder,
        muted: player.muted,
        volume: player.volume,
        unavailable: sound.refused,
      };
    }
    function notifySound() {
      onSound(soundState());
    }

    // A sound message from the server: 'on' brings the decoder up for the format; 'off' stops this stream's sound.
    function audioMsg(m) {
      if (m.state === 'on') {
        sound.refused = false;
        if (player.holder === holder) armDecoder(m);
        return notifySound();
      }
      sound.on = false;
      if (player.holder === holder) {
        player.holder = null;
        closeDecoder();
      }
      if (m.why === 'unavailable') {
        if (!sound.refused) A.toast('warn', SOUND_UNAVAILABLE);
        sound.refused = true;
      }
      return notifySound();
    }

    // Opens the socket. Each time it opens (the first time, or after a retry), the open message gives the address, and the
    // session if there is one, so the server carries on with the page it kept.
    function connect() {
      clearTimeout(retryTimer);
      retryTimer = null;
      stopped = false;
      // The decoder of the old socket is reset: the next key picture sets it up again.
      closeVideo();
      ready = false;
      if (sock) sock.close();
      if (frameSeen) setBadge(true);
      else setMsg('Connecting to your home PC...', false);
      lastErr = '';
      sock = new A.Sock({
        path: '/stream',
        binary: true,
        onOpen: async (s) => {
          if (s !== sock) return;
          // Whether this browser decodes H.264 is known before the open message (the check is done once, then it is ready).
          const h264 = await h264Supported();
          if (s !== sock) return;
          retryTries = 0;
          setBadge(false);
          // A hidden view has no size, so the open message carries the fallback; sentSize records what was sent.
          const sz = size();
          const w = sz.w || 1280;
          const h = sz.h || 800;
          sentSize = w + 'x' + h;
          const open = { t: 'open', url: want, w, h, q: readQuality(), engine, h264 };
          if (sid) open.resume = sid;
          else {
            // A fresh session: the decoder may be tried again, and the server may be asked for JPEG once more.
            navPending = false;
            novideoSent = false;
            vid.failed = false;
          }
          s.sendJson(open);
          ready = true;
          // A new address typed while the stream was down goes to the page the session resumed.
          if (sid && navPending) {
            navPending = false;
            s.sendJson({ t: 'nav', url: want });
          }
          if (!frameSeen) setMsg('Loading the page...', false);
          s.sendJson({ t: 'vis', hidden: hiddenNow() });
          if (sound.on) s.sendJson({ t: 'audio', on: true });
        },
        onMessage: (data, s) => {
          // A message from a socket that has been replaced is left alone.
          if (s !== sock) return;
          if (typeof data !== 'string') {
            // 0x01 is sound (only for the tab that holds it); 0x02 is a video picture (always, for this stream).
            const kind = data.byteLength ? new Uint8Array(data, 0, 1)[0] : 0;
            if (kind === VIDEO_KIND) return videoPacket(data);
            if (player.holder === holder) packet(data);
            return;
          }
          handle(data);
        },
        onClose: (code, wasOpen, s) => {
          if (s !== sock) return;
          if (!active) return;
          if (code === TAKEN) {
            // Another socket took this page's stream: this one stops, and Reconnect takes it back.
            stopped = true;
            setBadge(false);
            setMsg('This page is open in another window. Press Reconnect to take it back.', true);
            return;
          }
          if (code >= 4000) {
            // The server closed it on purpose (idle, refused): the session is over, so no automatic retry.
            stopped = true;
            sid = null;
            setBadge(false);
            setMsg(lastErr || (frameSeen ? 'The stream stopped. Press Reconnect to start it again.' : 'The stream stopped. Press Reconnect to try again.'), true);
            return;
          }
          // A drop the app may retry: the last picture stays up, and the socket is opened again with the session.
          if (frameSeen) setBadge(true);
          else setMsg('Connection lost. Reconnecting...', false);
          scheduleRetry();
        },
        noRetry: () => true,
      });
    }

    // The next try to reconnect: half a second, then doubling, never more than 15 seconds.
    function scheduleRetry() {
      clearTimeout(retryTimer);
      const wait = RETRY_MS[Math.min(retryTries, RETRY_MS.length - 1)];
      retryTries += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (active && !stopped) connect();
      }, wait);
    }

    // Reconnects now, when the stream should be open and is not: the network is back, or the Anvil window is shown again.
    function kick() {
      if (!active || stopped) return;
      if (sock && (sock.open || (sock.ws && sock.ws.readyState === 0))) return;
      connect();
    }

    // One message from the server.
    function handle(data) {
      let m;
      try {
        m = JSON.parse(String(data));
      } catch (e) {
        return;
      }
      if (m.t === 'frame') return drawFrame(m);
      if (m.t === 'url') {
        if (m.url && m.url !== 'about:blank') want = m.url;
        return onUrl({ url: m.url, title: m.title || '', canBack: !!m.canBack, canForward: !!m.canForward });
      }
      if (m.t === 'session') {
        sid = typeof m.sid === 'string' ? m.sid : null;
        // The page is open: the view may have changed size since the open message, so the server is told (see fitNow).
        fitNow();
        return undefined;
      }
      if (m.t === 'resume') {
        // The session is gone (it expired, or the page was closed): the page is opened fresh, at the last address.
        if (m.ok === false) {
          sid = null;
          navPending = false;
          connect();
        } else {
          // The session carries on: the server is told the view's size, if it is not the size the server has (see fitNow).
          fitNow();
        }
        return undefined;
      }
      if (m.t === 'audio') return audioMsg(m);
      if (m.t === 'engine') return engineMsg(m);
      if (m.t === 'err') {
        lastErr = m.msg;
        if (!frameSeen) setMsg(m.msg, false);
        return A.toast('warn', m.msg);
      }
      if (m.t === 'clip') return copied(m.text);
      return undefined;
    }

    // A picture has come (JPEG or video): the first one makes the stream live, and the messages and the badge go.
    function pictureArrived() {
      if (!frameSeen) {
        frameSeen = true;
        onLive(true);
      }
      pictureStats.frames += 1;
      pictureStats.lastAt = Date.now();
      setMsg(null, false);
      setBadge(false);
    }

    // A picture: the canvas takes the picture's size, and the newest picture is drawn when the last one is done.
    function drawFrame(m) {
      pictureArrived();
      if (canvas.width !== m.w || canvas.height !== m.h) {
        canvas.width = m.w;
        canvas.height = m.h;
      }
      pending = m;
      if (!painting) paint();
    }
    async function paint() {
      painting = true;
      while (pending) {
        const f = pending;
        pending = null;
        try {
          const bmp = await createImageBitmap(jpegBlob(f.data));
          ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
          if (bmp.close) bmp.close();
        } catch (e) {
          // a picture that does not decode is skipped
        }
      }
      painting = false;
    }

    // Stops the video decoder and forgets what it was set up for. The next key picture sets it up again.
    function closeVideo() {
      const dec = vid.dec;
      vid.dec = null;
      vid.spsHex = '';
      vid.setting = false;
      vid.token = null;
      vid.hold = [];
      vid.needKey = true;
      if (dec) {
        try {
          dec.close();
        } catch (e) {
          // already closed
        }
      }
    }
    // The decoder gave up (an error, or the browser cannot decode this codec): it is closed, and the server is asked, once per
    // session, for JPEG pictures instead (drawFrame shows those).
    function videoGaveUp() {
      videoStats.errors += 1;
      closeVideo();
      vid.failed = true;
      if (!novideoSent) {
        novideoSent = true;
        send({ t: 'novideo' });
      }
    }
    // A new decoder. Its pictures go to the canvas; pictures from a decoder that was replaced are closed without being drawn.
    function newDecoder() {
      const dec = new VideoDecoder({
        output: (frame) => videoOut(dec, frame),
        error: () => {
          if (dec === vid.dec) videoGaveUp();
        },
      });
      return dec;
    }
    // A decoded picture: the canvas takes its size and draws it. The frame is closed in every case.
    function videoOut(dec, frame) {
      try {
        if (dec !== vid.dec) return;
        videoStats.decoded += 1;
        const w = frame.displayWidth;
        const h = frame.displayHeight;
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        ctx.drawImage(frame, 0, 0);
        videoStats.w = w;
        videoStats.h = h;
        videoStats.lastAt = Date.now();
        pictureArrived();
      } finally {
        frame.close();
      }
    }
    // Sets the decoder up for a new SPS. The browser says whether it can decode the codec, then the decoder is configured and the
    // units that waited are fed in order. The first of them is the key picture that asked for this.
    function videoSetup(sps, unit) {
      const token = {};
      vid.token = token;
      vid.setting = true;
      vid.hold = [unit];
      vid.spsHex = sps.hex;
      videoStats.codec = sps.codec;
      const cfg = { codec: sps.codec, optimizeForLatency: true };
      VideoDecoder.isConfigSupported(cfg).then((r) => {
        if (token !== vid.token) return;
        vid.setting = false;
        if (!r || !r.supported) {
          videoGaveUp();
          return;
        }
        if (!vid.dec) vid.dec = newDecoder();
        vid.dec.configure(cfg);
        vid.needKey = true;
        const waiting = vid.hold;
        vid.hold = [];
        for (const u of waiting) route(u);
      }).catch(() => {
        if (token === vid.token) videoGaveUp();
      });
    }
    // One video message from the server. Its access unit goes to the decoder in order (see route); a message too short is dropped.
    function videoPacket(data) {
      if (data.byteLength <= VIDEO_HEAD) return;
      videoStats.frames += 1;
      if (vid.failed) return;
      const dv = new DataView(data);
      const unit = {
        key: (dv.getUint8(1) & 1) === 1,
        us: Math.round(dv.getFloat64(2, true) * 1000),
        bytes: new Uint8Array(data, VIDEO_HEAD),
      };
      if (unit.key) videoStats.keys += 1;
      try {
        route(unit);
      } catch (e) {
        videoGaveUp();
      }
    }
    // Gives a unit to the decoder, or holds it while the decoder is being set up.
    function route(unit) {
      if (!vid.setting) {
        feed(unit);
        return;
      }
      if (vid.hold.length < VIDEO_HOLD_MAX) {
        vid.hold.push(unit);
        return;
      }
      // Too many units came while the codec was being checked: they are dropped, and the next key picture starts again.
      videoStats.dropped += 1;
      vid.hold = [];
      vid.needKey = true;
    }
    // One unit, in order. A key picture sets the decoder up when the SPS is new (or there is no decoder) and is decoded then. A
    // delta picture is decoded only after a key one, and is dropped while the decoder is behind (the next key picture catches up).
    function feed(unit) {
      if (unit.key) {
        const sps = spsOf(unit.bytes);
        if (!sps) {
          // A key picture without its SPS cannot be decoded: the next key picture is waited for.
          videoStats.dropped += 1;
          vid.needKey = true;
          return;
        }
        if (!vid.dec || vid.dec.state !== 'configured' || sps.hex !== vid.spsHex) {
          videoSetup(sps, unit);
          return;
        }
        vid.needKey = false;
        decodeUnit(unit);
        return;
      }
      if (!vid.dec || vid.dec.state !== 'configured' || vid.needKey) {
        videoStats.dropped += 1;
        return;
      }
      if (vid.dec.decodeQueueSize > VIDEO_QUEUE_MAX) {
        videoStats.dropped += 1;
        vid.needKey = true;
        return;
      }
      decodeUnit(unit);
    }
    // Gives one access unit to the decoder. The timestamp (microseconds) only goes up, and follows the capture time.
    function decodeUnit(unit) {
      vid.ts = Math.max(vid.ts + 1, Number.isFinite(unit.us) ? unit.us : 0);
      vid.dec.decode(new EncodedVideoChunk({ type: unit.key ? 'key' : 'delta', timestamp: vid.ts, data: unit.bytes }));
    }

    // The engine the home PC reports for this tab. With reopen, the tab is in auto mode and was asked to go to a site that needs
    // the real Chrome: this session is closed, and a fresh one is opened at that address (the engine stays auto).
    function engineMsg(m) {
      const info = { real: !!m.real, auto: !!m.auto };
      engineInfo = info;
      onEngine({ real: info.real, auto: info.auto });
      if (typeof m.reopen === 'string' && m.reopen) restart(m.reopen);
      return undefined;
    }
    // Closes this session on the home PC and opens a fresh one at an address. The open message carries the engine asked for now.
    function restart(to) {
      if (sock && sock.open) sock.sendJson({ t: 'close' });
      sid = null;
      navPending = false;
      want = to;
      connect();
    }

    // The text the page had selected goes to the clipboard, when the browser allows it.
    function copied(text) {
      if (!text) return;
      try {
        navigator.clipboard.writeText(text).catch(() => A.toast('warn', 'The copy did not reach the clipboard.'));
      } catch (e) {
        A.toast('warn', 'The copy did not reach the clipboard.');
      }
    }

    // The wheel is sent in one message per WHEEL_MS, with the deltas added up.
    function flushWheel() {
      wheelTimer = null;
      if (!wheel) return;
      send({ t: 'wheel', x: wheel.x, y: wheel.y, dx: wheel.dx, dy: wheel.dy, pw: wheel.pw, ph: wheel.ph });
      wheel = null;
    }

    // Pointers: a mouse is sent as mouse messages, a finger as touch messages (the server makes a tap a click and a drag a scroll).
    canvas.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      canvas.focus({ preventScroll: true });
      // A click is what the browser needs to start the sound.
      if (!sound.on) startSound();
      const p = pos(e);
      if (e.pointerType === 'touch') return send({ t: 'touch', kind: 'start', x: p.x, y: p.y, ...picSpace() });
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch (err) {
        // the pointer is not captured; the release is still sent
      }
      const now = Date.now();
      const again = now - lastClick.t < DOUBLE_MS && Math.hypot(p.x - lastClick.x, p.y - lastClick.y) < DOUBLE_PX;
      const n = again ? Math.min(3, lastClick.n + 1) : 1;
      lastClick = { t: now, x: p.x, y: p.y, n };
      return send({ t: 'mouse', kind: 'down', x: p.x, y: p.y, button: BUTTONS[e.button] || 'left', clicks: n, ...picSpace() });
    });
    canvas.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') {
        const p = pos(e);
        return send({ t: 'touch', kind: 'move', x: p.x, y: p.y, ...picSpace() });
      }
      const now = Date.now();
      if (now - lastMove < (e.buttons ? DRAG_MS : MOVE_MS)) return undefined;
      lastMove = now;
      const p = pos(e);
      return send({ t: 'mouse', kind: 'move', x: p.x, y: p.y, ...picSpace() });
    });
    const release = (e) => {
      const p = pos(e);
      if (e.pointerType === 'touch') return send({ t: 'touch', kind: 'end', x: p.x, y: p.y, ...picSpace() });
      return send({ t: 'mouse', kind: 'up', x: p.x, y: p.y, button: BUTTONS[e.button] || 'left', clicks: lastClick.n || 1, ...picSpace() });
    };
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      // Lines and pages are turned into pixels, roughly as a browser scrolls them.
      const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? canvas.height : 1;
      const p = pos(e);
      if (!wheel) wheel = { x: p.x, y: p.y, dx: 0, dy: 0 };
      wheel.x = p.x;
      wheel.y = p.y;
      Object.assign(wheel, picSpace());
      wheel.dx += e.deltaX * k;
      wheel.dy += e.deltaY * k;
      if (!wheelTimer) wheelTimer = setTimeout(flushWheel, WHEEL_MS);
    }, { passive: false });

    // Keys. Paste is left to the paste event (so the clipboard comes with it); copy and cut are sent as a copy request.
    // A printable key is sent as the text it types, anything else as a key with its code and modifiers.
    const isCopyKey = (k) => k === 'c' || k === 'C' || k === 'x' || k === 'X';
    canvas.addEventListener('keydown', (e) => {
      const cmd = (e.ctrlKey || e.metaKey) && !e.altKey;
      const k = e.key;
      if (!sound.on) startSound();
      if (cmd && (k === 'v' || k === 'V')) return;
      e.preventDefault();
      if (cmd && isCopyKey(k)) {
        if (!e.repeat) {
          send({ t: 'copy' });
          if (k === 'x' || k === 'X') {
            send({ t: 'key', kind: 'down', key: 'Delete', code: 'Delete', mods: 0 });
            send({ t: 'key', kind: 'up', key: 'Delete', code: 'Delete', mods: 0 });
          }
        }
        return;
      }
      if (SKIP_KEYS.includes(k)) return;
      if (!cmd && k.length === 1) return send({ t: 'text', text: k });
      return send({ t: 'key', kind: 'down', key: k, code: e.code, mods: modsOf(e) });
    });
    canvas.addEventListener('keyup', (e) => {
      e.preventDefault();
      const k = e.key;
      const cmd = (e.ctrlKey || e.metaKey) && !e.altKey;
      // Printable keys went as text on keydown, and paste and copy went as their own messages.
      if (SKIP_KEYS.includes(k) || (k.length === 1 && !cmd)) return;
      if (cmd && (k === 'v' || k === 'V' || isCopyKey(k))) return;
      send({ t: 'key', kind: 'up', key: k, code: e.code, mods: modsOf(e) });
    });
    // Text pasted while the canvas has focus: the clipboard's plain text goes to the page.
    canvas.addEventListener('paste', (e) => {
      const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
      if (!text) return;
      e.preventDefault();
      send({ t: 'paste', text });
    });
    // Reconnect opens the stream again: with the session when there is one (a page taken over), or fresh.
    reconnect.addEventListener('click', () => {
      active = true;
      connect();
    });

    // The view's size is sent to the server when it differs from the size the server has (see fitNow).
    function fitNow() {
      const sz = size();
      if (!ready || !sz.w || !sz.h) return;
      const key = sz.w + 'x' + sz.h;
      if (key === sentSize) return;
      sentSize = key;
      send({ t: 'resize', w: sz.w, h: sz.h });
    }

    // The view changes size: the server is told the new viewport after a pause, so the page is laid out again.
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      clearTimeout(fitTimer);
      fitTimer = setTimeout(fitNow, FIT_MS);
    }) : null;
    if (ro) ro.observe(view);

    // The window is shown again, or the network is back: a stream that is down is opened again now.
    const onVisibility = () => {
      sendVis();
      if (!document.hidden) kick();
    };
    const onOnline = () => kick();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);

    return {
      el: view,
      canvas,
      // Shows an address. The first call opens the socket; later calls go to the address (a new page on the home PC).
      go(to) {
        want = to;
        active = true;
        if (sock && sock.open) {
          // Before the open message the address goes with it (see onOpen).
          if (ready) send({ t: 'nav', url: to });
          else navPending = true;
          return;
        }
        // The address goes with the session when it resumes; see onOpen.
        navPending = true;
        connect();
      },
      reload() { send({ t: 'reload' }); },
      back() { send({ t: 'back' }); },
      forward() { send({ t: 'forward' }); },
      // Picture quality: Low, Medium or High. Kept on this device, and the picture changes at once.
      setQuality(q) {
        if (!QUALITIES.some(([v]) => v === q)) return;
        saveQuality(q);
        send({ t: 'quality', q });
      },
      // This Anvil tab is shown or hidden. A hidden stream sends fewer pictures; its page and its sound keep going.
      setShown(on) {
        shown = !!on;
        sendVis();
        if (shown) {
          kick();
          // The view may have changed size while it was hidden: the server is told if it has not got that size.
          fitNow();
        }
      },
      // The speaker button: starts the sound if it is not playing, otherwise mutes it or turns it back on.
      toggleMute() {
        if (player.holder !== holder || !sound.on) {
          startSound();
          player.muted = false;
        } else {
          player.muted = !player.muted;
        }
        saveSound(player.volume, player.muted);
        applyGain();
        notifySound();
      },
      // The volume slider (0 to 100). Moving it starts the sound, and a volume above 0 unmutes it.
      setVolume(v) {
        const n = Math.min(100, Math.max(0, Math.round(Number(v) || 0)));
        if (player.holder !== holder || !sound.on) startSound();
        player.volume = n;
        if (n > 0) player.muted = false;
        saveSound(player.volume, player.muted);
        applyGain();
        notifySound();
      },
      // Real Chrome or the light browser: the engine is asked for, and the stream is opened again on it (a fresh session at the
      // same address, so the page starts again there). Before the stream is open, the engine is only kept for the next open.
      setEngine(e) {
        if (!ENGINES.includes(e)) return;
        engine = e;
        if (active) restart(want);
      },
      // The engine the home PC reported last ({ real, auto }), or null before it has reported.
      engine() {
        return engineInfo ? { ...engineInfo } : null;
      },
      soundState,
      // Closes the stream: the sound stops, and the server closes the page at once. The next go() opens it again.
      close() {
        active = false;
        clearTimeout(wheelTimer);
        clearTimeout(retryTimer);
        retryTimer = null;
        stopSound();
        closeVideo();
        if (sock) {
          if (sock.open) sock.sendJson({ t: 'close' });
          sock.close();
        }
        sock = null;
        ready = false;
        sid = null;
        navPending = false;
        frameSeen = false;
        stopped = false;
        setMsg(null, false);
        setBadge(false);
        onLive(false);
      },
      destroy() {
        this.close();
        clearTimeout(fitTimer);
        if (ro) ro.disconnect();
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('online', onOnline);
      },
    };
  };

  A.webStreamQualities = QUALITIES;
  A.webStreamQuality = readQuality;
})(window.A);
