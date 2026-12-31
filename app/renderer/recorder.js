'use strict';
// Anvil renderer: built-in screen recorder (recorder.js).
// Reachable from every mode via the top bar. In a browser it always uses the browser's own
// screen-sharing prompt (with this tab offered first); in the Electron desktop app it records
// the Anvil window itself via window.anvil.screenSourceId(). Picture only by default; microphone
// is a separate switch, off by default. Uploads chunks while recording so a dropped connection
// or closed tab never loses already-recorded footage, and stays below proxy upload limits.
// On Stop the clip is saved as MP4 (or server-converted via ffmpeg) and appears in both the PM
// chat and the Recent media pane. PM tools can ask (one-click prompt, never starts silently) or stop.
(function (A) {
  const R = (A.recorder = {});

  const DEFAULT_MAX_SECONDS = 600; // 10 min
  const DEFAULT_MAX_BYTES = 100 * 1024 * 1024; // 100 MB
  const DEFAULT_CHUNK_SLICE = 2 * 1024 * 1024; // <= 2 MB per HTTP POST (well under 4 MB cap & proxy limits)
  const DEFAULT_TIMESLICE_MS = 2000;
  const RETRY_STEPS_MS = [400, 800, 1500, 3000];

  // Prefer WebM for live chunked streaming (every timeslice is immediately salvageable on drop/close;
  // server converts to faststart .mp4 via ffmpeg), falling back to MP4 where WebM isn't supported (e.g. Safari).
  const MIME_CANDIDATES = [
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp8',
    'video/webm',
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4',
  ];

  // State of an active recording (null while idle).
  let active = null;
  let pendingRequest = null;
  let popOpen = false;
  let wired = false;

  // DOM refs
  let btn = null;
  let badge = null;
  let timeEl = null;
  let micBadgeEl = null;
  let statusEl = null;
  let stopBtn = null;
  let pop = null;
  let popMic = null;
  let popGo = null;
  let popNote = null;
  let promptEl = null;

  // ---- capability checks ------------------------------------------------------------------------

  function isDesktopApp() {
    return !!(window.anvil && typeof window.anvil.screenSourceId === 'function');
  }

  function canBrowserShare() {
    return !!(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
  }

  function isSupported() {
    return typeof window.MediaRecorder === 'function' && (isDesktopApp() || canBrowserShare());
  }

  function pickMimeType() {
    if (typeof window.MediaRecorder !== 'function' || typeof window.MediaRecorder.isTypeSupported !== 'function') {
      return 'video/webm';
    }
    for (const mime of MIME_CANDIDATES) {
      try {
        if (window.MediaRecorder.isTypeSupported(mime)) return mime;
      } catch { /* try next */ }
    }
    return '';
  }

  function fmtClock(sec) {
    const n = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(n / 60);
    const s = n % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function fmtLimit(maxSeconds, maxBytes) {
    const mins = Math.max(1, Math.round((maxSeconds || DEFAULT_MAX_SECONDS) / 60));
    const mb = Math.max(1, Math.round((maxBytes || DEFAULT_MAX_BYTES) / (1024 * 1024)));
    return `Up to ${mins} min · ${mb} MB · saves as it records`;
  }

  // ---- UI helpers -------------------------------------------------------------------------------

  function positionPopover() {
    if (!pop || !btn) return;
    const rect = btn.getBoundingClientRect();
    const w = 288;
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - w - 12));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(rect.bottom + 6)}px`;
  }

  function setPopOpen(open) {
    popOpen = !!open && !active && isSupported();
    if (!pop || !btn) return;
    pop.classList.toggle('hidden', !popOpen);
    btn.setAttribute('aria-expanded', popOpen ? 'true' : 'false');
    if (popOpen) {
      if (popMic) popMic.checked = false; // always defaults to picture-only (mic off)
      positionPopover();
    }
  }

  function updateStatusText(text) {
    if (!statusEl) return;
    statusEl.textContent = text || '';
    statusEl.classList.toggle('hidden', !text);
  }

  function updateTimer() {
    if (!active || !timeEl) return;
    const elapsed = Math.max(0, Math.floor((Date.now() - active.startedAt) / 1000));
    timeEl.textContent = `${fmtClock(elapsed)} / ${fmtClock(active.maxSeconds)}`;
    if (elapsed >= active.maxSeconds && !active.stopping) {
      A.toast('info', `Recording reached the ${Math.round(active.maxSeconds / 60)}-minute limit — saving now.`);
      stop('limit-time');
    }
  }

  function setRecordingUi(isOn) {
    if (!btn || !badge) return;
    if (isOn && active) {
      btn.classList.add('hidden');
      badge.classList.remove('hidden');
      if (stopBtn) stopBtn.disabled = false;
      if (micBadgeEl) micBadgeEl.classList.toggle('hidden', !active.audio);
      updateStatusText('');
      updateTimer();
    } else {
      badge.classList.add('hidden');
      btn.classList.toggle('hidden', !isSupported());
      updateStatusText('');
    }
  }

  function hidePrompt() {
    pendingRequest = null;
    if (promptEl) {
      promptEl.classList.add('hidden');
      promptEl.replaceChildren();
    }
  }

  // Shows the PM's one-click prompt banner. Never starts recording automatically.
  function showPrompt(req) {
    if (!promptEl) return;
    pendingRequest = req || {};
    promptEl.replaceChildren();
    const head = A.el('div', { class: 'rec-prompt-head' },
      A.el('span', { class: 'rec-dot', 'aria-hidden': 'true' }),
      A.el('span', { text: 'PM asked to record the screen' }),
    );
    promptEl.append(head);

    if (req && req.reason) {
      promptEl.append(A.el('p', { class: 'rec-prompt-reason', text: req.reason }));
    }

    if (!isSupported()) {
      promptEl.append(A.el('p', {
        class: 'rec-pop-note',
        text: "Screen recording isn't supported in this browser.",
      }));
      const dismiss = A.el('button', { class: 'btn small ghost', type: 'button', text: 'Dismiss' });
      dismiss.addEventListener('click', hidePrompt);
      promptEl.append(A.el('div', { class: 'rec-prompt-actions' }, dismiss));
      promptEl.classList.remove('hidden');
      return;
    }

    const micInput = A.el('input', { type: 'checkbox', id: 'rec-prompt-mic' });
    micInput.checked = false;
    const micRow = A.el('label', { class: 'rec-mic-row' }, micInput, A.el('span', { text: 'Include microphone (off by default)' }));
    const limits = A.el('div', { class: 'rec-limits', text: fmtLimit(req && req.maxSeconds, req && req.maxBytes) });
    const dismiss = A.el('button', { class: 'btn small ghost', type: 'button', text: 'Dismiss' });
    dismiss.addEventListener('click', hidePrompt);
    const go = A.el('button', { class: 'rec-start-btn', type: 'button', id: 'rec-prompt-start' },
      A.el('span', { class: 'rec-dot', style: 'background:#fff', 'aria-hidden': 'true' }),
      A.el('span', { text: 'Start recording' }),
    );
    go.addEventListener('click', () => {
      const wantMic = !!micInput.checked;
      const caption = req && (req.caption || req.reason) ? String(req.caption || req.reason) : '';
      hidePrompt();
      start({ audio: wantMic, caption });
    });

    promptEl.append(micRow, limits, A.el('div', { class: 'rec-prompt-actions' }, dismiss, go));
    promptEl.classList.remove('hidden');
  }

  // ---- stream capture (browser vs Electron) -----------------------------------------------------

  async function captureScreenStream() {
    if (isDesktopApp()) {
      const sourceId = await window.anvil.screenSourceId();
      if (!sourceId) throw new Error('Could not access the Anvil desktop window.');
      return navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: sourceId,
            maxFrameRate: 30,
          },
        },
      });
    }
    // Browser: always invoke the browser's own screen-sharing picker with this tab offered first.
    return navigator.mediaDevices.getDisplayMedia({
      video: {
        displaySurface: 'browser',
        frameRate: { ideal: 30, max: 30 },
      },
      audio: false,
      preferCurrentTab: true,
      selfBrowserSurface: 'include',
      surfaceSwitching: 'include',
    });
  }

  function stopTracks(stream) {
    if (!stream || typeof stream.getTracks !== 'function') return;
    for (const t of stream.getTracks()) {
      try { t.stop(); } catch { /* ignore */ }
    }
  }

  // ---- chunked upload queue with dropped-connection retry ---------------------------------------

  function isRetryable(err) {
    if (!err) return false;
    if (err instanceof A.NetError) return true;
    const s = err.status;
    return s === 502 || s === 503 || s === 504 || s === 408 || s === 429;
  }

  function enqueueBlob(rec, blob) {
    if (!blob || blob.size === 0) return;
    const sliceLimit = Math.min(DEFAULT_CHUNK_SLICE, Math.max(64 * 1024, (rec.chunkMaxBytes || 4 * 1024 * 1024) - 4096));
    const type = blob.type || rec.mimeType || 'video/webm';
    let offset = 0;
    while (offset < blob.size) {
      const end = Math.min(blob.size, offset + sliceLimit);
      const part = offset === 0 && end === blob.size ? blob : blob.slice(offset, end, type);
      rec.queue.push({ seq: rec.nextSeq++, blob: part, type, tries: 0 });
      offset = end;
    }
    pumpQueue(rec);
  }

  function pumpQueue(rec) {
    if (!rec || rec.uploading || rec.queue.length === 0) return;
    rec.uploading = true;
    clearTimeout(rec.retryTimer);
    rec.retryTimer = null;

    const item = rec.queue[0];
    const p = `/api/recordings/${A.enc(rec.id)}/chunk?seq=${item.seq}`;
    A.postRaw(p, item.blob, item.type).then((res) => {
      rec.uploading = false;
      rec.queue.shift();
      rec.uploadedBytes = res && Number.isFinite(res.bytes) ? res.bytes : rec.uploadedBytes + item.blob.size;
      rec.uploadedChunks += 1;
      if (rec === active && rec.queue.length === 0 && !rec.stopping) updateStatusText('');
      if (rec.uploadedBytes >= rec.maxBytes * 0.98 && rec === active && !rec.stopping) {
        A.toast('info', 'Recording reached the size limit — saving now.');
        stop('limit-size');
        return;
      }
      if (rec.queue.length > 0) pumpQueue(rec);
      else if (rec.drainWaiters.length) {
        const list = rec.drainWaiters.splice(0);
        list.forEach((fn) => fn());
      }
    }, (err) => {
      rec.uploading = false;
      if (err && err.status === 413) {
        rec.queue.length = 0;
        A.toast('info', err.message || 'Recording reached the size limit — saving now.');
        if (rec === active && !rec.stopping) stop('limit-size');
        else {
          const list = rec.drainWaiters.splice(0);
          list.forEach((fn) => fn());
        }
        return;
      }
      if (isRetryable(err) && !rec.aborted) {
        const wait = RETRY_STEPS_MS[Math.min(item.tries++, RETRY_STEPS_MS.length - 1)];
        if (rec === active) updateStatusText('Reconnecting…');
        rec.retryTimer = setTimeout(() => pumpQueue(rec), wait);
        return;
      }
      // Fatal chunk error (e.g., 409 already finished): drop remaining and let drain finish.
      rec.queue.length = 0;
      const list = rec.drainWaiters.splice(0);
      list.forEach((fn) => fn());
    });
  }

  function kickUpload() {
    if (!active) return;
    if (active.retryTimer) {
      clearTimeout(active.retryTimer);
      active.retryTimer = null;
    }
    pumpQueue(active);
  }

  function waitForDrain(rec, timeoutMs = 20000) {
    if (!rec.uploading && rec.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(done, timeoutMs);
      rec.drainWaiters.push(done);
      if (!rec.uploading && rec.queue.length > 0) {
        clearTimeout(rec.retryTimer);
        rec.retryTimer = null;
        pumpQueue(rec);
      }
    });
  }

  // ---- start / stop lifecycle -------------------------------------------------------------------

  async function start(opts = {}) {
    if (active) return false;
    if (!isSupported()) {
      A.toast('error', "Screen recording isn't supported in this browser.");
      return false;
    }
    setPopOpen(false);
    hidePrompt();

    const wantAudio = opts.audio === true;
    const caption = typeof opts.caption === 'string' ? opts.caption.trim() : '';

    let screenStream = null;
    let micStream = null;
    try {
      screenStream = await captureScreenStream();
    } catch (err) {
      // User cancelled the browser's share dialog: stay quiet.
      if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) return false;
      A.toast('error', `Could not start recording: ${err && err.message ? err.message : err}`);
      return false;
    }

    if (wantAudio) {
      try {
        micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      } catch (err) {
        stopTracks(screenStream);
        A.toast('error', 'Microphone permission was denied — turn off microphone or allow it to record.');
        return false;
      }
    }

    const tracks = [...screenStream.getVideoTracks()];
    if (micStream) tracks.push(...micStream.getAudioTracks());
    const combined = new MediaStream(tracks);

    const chosenMime = pickMimeType();
    let started;
    try {
      started = await A.post('/api/recordings/start', {
        mimeType: chosenMime || 'video/webm',
        audio: wantAudio,
        caption,
      });
    } catch (err) {
      stopTracks(screenStream);
      stopTracks(micStream);
      A.toast('error', `Could not start recording: ${err && err.message ? err.message : err}`);
      return false;
    }

    let recorder;
    try {
      const recOpts = chosenMime ? { mimeType: chosenMime } : {};
      recorder = new window.MediaRecorder(combined, recOpts);
    } catch (err) {
      stopTracks(screenStream);
      stopTracks(micStream);
      A.post(`/api/recordings/${A.enc(started.id)}/cancel`, {}).catch(() => {});
      A.toast('error', `Recording is not available here: ${err && err.message ? err.message : err}`);
      return false;
    }

    const rec = {
      id: started.id,
      mimeType: recorder.mimeType || chosenMime || 'video/webm',
      audio: wantAudio,
      maxSeconds: started.maxSeconds || DEFAULT_MAX_SECONDS,
      maxBytes: started.maxBytes || DEFAULT_MAX_BYTES,
      chunkMaxBytes: started.chunkMaxBytes || 4 * 1024 * 1024,
      startedAt: Date.now(),
      screenStream,
      micStream,
      combined,
      recorder,
      queue: [],
      nextSeq: 0,
      uploading: false,
      uploadedBytes: 0,
      uploadedChunks: 0,
      retryTimer: null,
      drainWaiters: [],
      timer: null,
      stopping: false,
      aborted: false,
      stopPromise: null,
    };
    active = rec;

    recorder.ondataavailable = (ev) => {
      if (ev && ev.data && ev.data.size > 0) enqueueBlob(rec, ev.data);
    };
    recorder.onerror = () => {
      if (active === rec && !rec.stopping) stop('recorder-error');
    };

    // Stopping from the browser's own native "Stop sharing" bar fires 'ended' on the video track.
    for (const vt of screenStream.getVideoTracks()) {
      vt.addEventListener('ended', () => {
        if (active === rec && !rec.stopping) stop('browser-bar');
      });
    }

    const timeslice = Number.isFinite(R._timesliceMs) && R._timesliceMs > 0 ? R._timesliceMs : DEFAULT_TIMESLICE_MS;
    recorder.start(timeslice);
    rec.timer = setInterval(updateTimer, 250);
    setRecordingUi(true);
    return true;
  }

  async function stop(reason = 'stopped') {
    const rec = active;
    if (!rec) return null;
    if (rec.stopPromise) return rec.stopPromise;
    rec.stopping = true;
    clearInterval(rec.timer);
    rec.timer = null;
    if (stopBtn) stopBtn.disabled = true;
    updateStatusText('Saving…');

    rec.stopPromise = (async () => {
      // Stop MediaRecorder and wait for its final ondataavailable + onstop.
      if (rec.recorder && rec.recorder.state !== 'inactive') {
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(fallback);
            resolve();
          };
          const fallback = setTimeout(done, 3000);
          rec.recorder.addEventListener('stop', done, { once: true });
          try { rec.recorder.stop(); } catch { done(); }
        });
      }

      stopTracks(rec.screenStream);
      stopTracks(rec.micStream);

      // Flush every queued chunk (retrying briefly if the connection just blipped).
      await waitForDrain(rec, 20000);

      const durationSec = Math.max(1, Math.round((Date.now() - rec.startedAt) / 1000));
      let result = null;
      try {
        result = await A.post(`/api/recordings/${A.enc(rec.id)}/finish`, { reason, durationSec });
      } catch (err) {
        A.toast('error', `Could not finish recording: ${err && err.message ? err.message : err}`);
      }

      clearTimeout(rec.retryTimer);
      if (active === rec) active = null;
      setRecordingUi(false);

      if (result && result.ok && result.recording) {
        A.toast('info', 'Recording saved to chat and Recent media.');
      } else if (result && result.empty) {
        A.toast('info', 'Recording was empty, nothing saved.');
      }
      return result;
    })();

    return rec.stopPromise;
  }

  // If the tab closes mid-recording, ask the server to finalize whatever chunks already arrived.
  function onPageHide() {
    const rec = active;
    if (!rec || rec.stopping || rec.uploadedBytes <= 0) return;
    const durationSec = Math.max(1, Math.round((Date.now() - rec.startedAt) / 1000));
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (window.anvil && window.anvil.web) headers['X-Anvil-Token'] = A.token;
      else if (A.token) headers.Authorization = `Bearer ${A.token}`;
      fetch(`${A.url}/api/recordings/${A.enc(rec.id)}/finish`, {
        method: 'POST',
        keepalive: true,
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({ reason: 'tab-closed', durationSec }),
      }).catch(() => {});
    } catch { /* server orphan recovery will still salvage it */ }
  }

  // ---- init -------------------------------------------------------------------------------------

  function init() {
    if (wired) return;
    wired = true;
    btn = document.getElementById('rec-btn');
    badge = document.getElementById('rec-active');
    timeEl = document.getElementById('rec-time');
    micBadgeEl = document.getElementById('rec-mic-badge');
    statusEl = document.getElementById('rec-status');
    stopBtn = document.getElementById('rec-stop');
    pop = document.getElementById('rec-pop');
    popMic = document.getElementById('rec-mic');
    popGo = document.getElementById('rec-go');
    popNote = document.getElementById('rec-pop-note');
    promptEl = document.getElementById('rec-prompt');

    if (popNote) {
      popNote.textContent = isDesktopApp()
        ? 'Records this Anvil window. Saved to chat and Recent media when you stop.'
        : 'Your browser will ask which tab or screen to share (this tab is offered first).';
    }
    const limitsEl = document.getElementById('rec-limits');
    if (limitsEl) limitsEl.textContent = fmtLimit(DEFAULT_MAX_SECONDS, DEFAULT_MAX_BYTES);

    setRecordingUi(false);

    if (btn) {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        setPopOpen(!popOpen);
      });
    }
    if (popGo) {
      popGo.addEventListener('click', () => {
        const wantMic = !!(popMic && popMic.checked);
        start({ audio: wantMic });
      });
    }
    const popCancel = document.getElementById('rec-cancel');
    if (popCancel) popCancel.addEventListener('click', () => setPopOpen(false));
    if (stopBtn) stopBtn.addEventListener('click', () => stop('stopped'));

    document.addEventListener('click', (e) => {
      if (!popOpen || !pop) return;
      if (pop.contains(e.target) || (btn && btn.contains(e.target))) return;
      setPopOpen(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && popOpen) setPopOpen(false);
    });
    window.addEventListener('resize', () => { if (popOpen) positionPopover(); });
    window.addEventListener('online', kickUpload);
    window.addEventListener('pagehide', onPageHide);

    A.on('snapshot', kickUpload);
    A.on('recording.request', (m) => showPrompt(m));
    A.on('recording.stop', () => { if (active) stop('pm-stop'); });
  }

  R.init = init;
  R.start = start;
  R.stop = stop;
  R.isSupported = isSupported;
  R.isRecording = () => !!active;
  R.state = () => (active ? {
    id: active.id,
    audio: active.audio,
    uploadedBytes: active.uploadedBytes,
    uploadedChunks: active.uploadedChunks,
    queued: active.queue.length,
    stopping: active.stopping,
  } : null);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})(window.A);
