'use strict';
// Screen recordings (server/recordings.js): chunked upload, optional server-side ffmpeg conversion to .mp4,
// automatic salvage of orphaned recordings after a dropped connection or closed tab, and PM request/stop prompts.
// Only the owner may start, upload, finish or cancel a recording; the main PM may only ask (shows a one-click
// prompt, never starts by itself) or stop an active recording. Finished clips are stored through ctx.files and
// posted to the PM transcript so they appear in both the chat and the Recent media pane.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawnSync } = require('node:child_process');

const ID_RE = /^rec-[0-9a-f]{12}$/;
const MAX_SECONDS = 600; // 10 minutes
const MAX_BYTES = 100 * 1024 * 1024; // 100 MB
const CHUNK_MAX_BYTES = 4 * 1024 * 1024; // 4 MB per chunk request (proxy-friendly)
const ORPHAN_MS = 60 * 1000; // auto-salvage an abandoned recording 60 s after its last chunk
const SWEEP_MS = 15 * 1000;
const CONVERT_TIMEOUT_MS = 2 * 60 * 1000; // 2 minutes max for ffmpeg
const MAX_HISTORY = 50;

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

/** Normalizes a MIME type from the browser's MediaRecorder to a safe base type and extension. */
function parseMime(raw) {
  const clean = String(raw || '').split(';')[0].trim().toLowerCase();
  if (clean === 'video/mp4') return { type: 'video/mp4', ext: '.mp4' };
  if (clean === 'video/webm') return { type: 'video/webm', ext: '.webm' };
  if (clean === 'video/x-matroska') return { type: 'video/x-matroska', ext: '.mkv' };
  if (clean === 'video/quicktime') return { type: 'video/quicktime', ext: '.mov' };
  if (!clean) return { type: 'video/webm', ext: '.webm' };
  throw fail(400, `unsupported recording type "${clean}"`);
}

function formatDuration(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(n / 60);
  const s = n % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function stampName(ts, ext) {
  const d = new Date(ts || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `anvil-recording-${stamp}${ext}`;
}

/**
 * Converts a recorded clip (typically WebM) to a browser-playable H.264/AAC MP4 with faststart.
 * Scales odd dimensions down by 1 px so libx264 + yuv420p never fails on odd browser viewport sizes.
 * Uses at most 2 CPU threads so conversion stays gentle on the host machine.
 */
function convertRecordingToMp4(input, output, timeoutMs = CONVERT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const args = [
      '-y',
      '-i', input,
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '23',
      '-pix_fmt', 'yuv420p',
      '-threads', '2',
      '-c:a', 'aac',
      '-movflags', '+faststart',
      output,
    ];
    execFile('ffmpeg', args, { timeout: timeoutMs }, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

/**
 * Creates the screen recording manager.
 * opts (for tests): { maxSeconds, maxBytes, chunkMaxBytes, orphanMs, sweepMs, convert, now }
 */
function create(ctx, opts = {}) {
  const { config, bus } = ctx;
  const maxSeconds = Number.isFinite(opts.maxSeconds) ? opts.maxSeconds : MAX_SECONDS;
  const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : MAX_BYTES;
  const chunkMaxBytes = Number.isFinite(opts.chunkMaxBytes) ? opts.chunkMaxBytes : CHUNK_MAX_BYTES;
  const orphanMs = Number.isFinite(opts.orphanMs) ? opts.orphanMs : ORPHAN_MS;
  const sweepMs = Number.isFinite(opts.sweepMs) ? opts.sweepMs : SWEEP_MS;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const log = (msg) => (typeof ctx.log === 'function' ? ctx.log(msg) : console.error(`[anvil] ${msg}`));

  const dir = path.join(config.home, 'recordings');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  let hasFfmpeg = false;
  if (typeof opts.convert === 'function') {
    hasFfmpeg = true;
  } else {
    try {
      hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
    } catch {
      hasFfmpeg = false;
    }
  }
  const convertFn = typeof opts.convert === 'function'
    ? opts.convert
    : (hasFfmpeg ? convertRecordingToMp4 : null);

  // In-flight finish promises keyed by recording id so duplicate finish calls share one result.
  const finishing = new Map();

  function requireId(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw fail(400, 'bad recording id');
    return id;
  }

  function folderOf(id) {
    return path.join(dir, id);
  }

  function metaFile(id) {
    return path.join(dir, `${id}.json`);
  }

  function rawFile(meta) {
    return path.join(folderOf(meta.id), `raw${meta.ext}`);
  }

  function readMeta(id) {
    try {
      return JSON.parse(fs.readFileSync(metaFile(id), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT' || e instanceof SyntaxError) return null;
      throw e;
    }
  }

  function writeMeta(meta) {
    const file = metaFile(meta.id);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(meta), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  function allMeta() {
    const out = [];
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return out; }
    for (const name of names) {
      const m = /^(rec-[0-9a-f]{12})\.json$/.exec(name);
      if (!m) continue;
      const meta = readMeta(m[1]);
      if (meta) out.push(meta);
    }
    return out.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  }

  function removeRecording(id) {
    fs.rmSync(folderOf(id), { recursive: true, force: true });
    fs.rmSync(metaFile(id), { force: true });
  }

  function pruneHistory() {
    const done = allMeta().filter((m) => m.status !== 'recording');
    for (const m of done.slice(MAX_HISTORY)) removeRecording(m.id);
  }

  function freshId() {
    let id;
    do {
      id = `rec-${crypto.randomBytes(6).toString('hex')}`;
    } while (fs.existsSync(metaFile(id)) || fs.existsSync(folderOf(id)));
    return id;
  }

  function emit(name, payload) {
    if (bus && typeof bus.emit === 'function') bus.emit(name, payload);
  }

  function publicOf(meta) {
    return {
      id: meta.id,
      status: meta.status,
      startedAt: meta.startedAt,
      finishedAt: meta.finishedAt || null,
      durationSec: meta.durationSec || 0,
      bytes: meta.bytes || 0,
      chunks: meta.chunks || 0,
      audio: !!meta.audio,
      caption: meta.caption || '',
      reason: meta.reason || null,
      recovered: !!meta.recovered,
      file: meta.file || null,
      path: meta.path || null,
    };
  }

  /**
   * Starts a new chunked screen recording session (owner only).
   * Returns { id, maxBytes, maxSeconds, chunkMaxBytes }.
   */
  function start(body = {}) {
    const b = body && typeof body === 'object' ? body : {};
    const { type, ext } = parseMime(b.mimeType || b.type);
    const caption = typeof b.caption === 'string' ? b.caption.trim().slice(0, 400) : '';
    const audio = b.audio === true;
    const ts = now();
    const id = freshId();
    const meta = {
      id,
      status: 'recording',
      mimeType: type,
      ext,
      audio,
      caption,
      startedAt: ts,
      lastChunkAt: ts,
      finishedAt: null,
      durationSec: 0,
      bytes: 0,
      chunks: 0,
      lastSeq: -1,
      reason: null,
      recovered: false,
      file: null,
      path: null,
    };
    fs.mkdirSync(folderOf(id), { recursive: true, mode: 0o700 });
    fs.writeFileSync(rawFile(meta), Buffer.alloc(0), { mode: 0o600 });
    writeMeta(meta);
    emit('recording.state', { recording: publicOf(meta) });
    return { id, maxBytes, maxSeconds, chunkMaxBytes };
  }

  /**
   * Appends one raw binary chunk to an active recording (owner only).
   * seq (0, 1, 2, ...) makes retries after a dropped connection idempotent: a duplicate seq already saved
   * returns { ok: true, duplicate: true } without writing duplicate bytes.
   */
  function chunk(id, buf, optsIn = {}) {
    const clean = requireId(id);
    const meta = readMeta(clean);
    if (!meta) throw fail(404, 'recording not found');
    if (meta.status !== 'recording') throw fail(409, 'recording is already finished');
    if (!Buffer.isBuffer(buf)) throw fail(400, 'chunk must be binary data');
    if (buf.length === 0) return { ok: true, id: clean, bytes: meta.bytes, chunks: meta.chunks };
    if (buf.length > chunkMaxBytes) {
      throw fail(413, `chunk is ${formatBytes(buf.length)}; the chunk limit is ${formatBytes(chunkMaxBytes)}`);
    }
    const rawSeq = optsIn.seq;
    let seq = null;
    if (rawSeq !== undefined && rawSeq !== null && rawSeq !== '') {
      seq = Number(rawSeq);
      if (!Number.isInteger(seq) || seq < 0) throw fail(400, 'seq must be a non-negative integer');
      if (seq <= meta.lastSeq) {
        return { ok: true, id: clean, duplicate: true, bytes: meta.bytes, chunks: meta.chunks, seq };
      }
      if (seq > meta.lastSeq + 1) {
        throw fail(409, `expected chunk seq ${meta.lastSeq + 1}, got ${seq}`);
      }
    }
    if (meta.bytes + buf.length > maxBytes) {
      throw fail(413, `recording reached the ${formatBytes(maxBytes)} limit`);
    }
    fs.appendFileSync(rawFile(meta), buf, { mode: 0o600 });
    meta.bytes += buf.length;
    meta.chunks += 1;
    meta.lastSeq = seq !== null ? seq : meta.lastSeq + 1;
    meta.lastChunkAt = now();
    writeMeta(meta);
    return { ok: true, id: clean, bytes: meta.bytes, chunks: meta.chunks, seq: meta.lastSeq, remainingBytes: maxBytes - meta.bytes };
  }

  /**
   * Finalizes one recording: converts non-mp4 to mp4 via ffmpeg when possible (falling back to the original
   * container on failure), imports the finished file into ctx.files, and posts it to the PM transcript so it
   * appears in both the chat and the Recent media pane. Idempotent if called twice.
   */
  async function finish(id, body = {}) {
    const clean = requireId(id);
    if (finishing.has(clean)) return finishing.get(clean);
    const run = (async () => {
      const meta = readMeta(clean);
      if (!meta) throw fail(404, 'recording not found');
      if (meta.status === 'done') return { ok: true, recording: publicOf(meta) };
      if (meta.status === 'cancelled') throw fail(409, 'recording was cancelled');

      const b = body && typeof body === 'object' ? body : {};
      const reason = typeof b.reason === 'string' && b.reason.trim() ? b.reason.trim().slice(0, 60) : 'stopped';
      const recovered = reason === 'recovered' || reason === 'tab-closed';
      const rawPath = rawFile(meta);
      const rawBytes = fs.existsSync(rawPath) ? fs.statSync(rawPath).size : 0;
      if (rawBytes === 0) {
        removeRecording(clean);
        emit('recording.state', { recording: { id: clean, status: 'empty' } });
        return { ok: false, empty: true, id: clean };
      }

      const elapsedSec = Math.max(0, Math.round((now() - meta.startedAt) / 1000));
      const givenSec = Number.isFinite(Number(b.durationSec)) && Number(b.durationSec) >= 0 ? Math.round(Number(b.durationSec)) : elapsedSec;
      const durationSec = Math.min(maxSeconds, Math.max(givenSec, 1));

      let finalPath = rawPath;
      let finalExt = meta.ext;
      let finalType = meta.mimeType;
      let converted = false;

      if (meta.ext !== '.mp4' && convertFn) {
        const mp4Path = path.join(folderOf(clean), 'converted.mp4');
        try {
          await convertFn(rawPath, mp4Path);
          if (fs.existsSync(mp4Path) && fs.statSync(mp4Path).size > 0) {
            finalPath = mp4Path;
            finalExt = '.mp4';
            finalType = 'video/mp4';
            converted = true;
          }
        } catch (err) {
          log(`screen recording ${clean} ffmpeg conversion failed, keeping ${meta.ext}: ${err.message}`);
          fs.rmSync(mp4Path, { force: true });
        }
      }

      const filename = stampName(meta.startedAt, finalExt);
      let saved = null;
      let storedPath = null;
      if (ctx.files && typeof ctx.files.importLocal === 'function') {
        saved = ctx.files.importLocal(finalPath, { name: filename, type: finalType, maxBytes, from: 'pm' });
        const info = ctx.files.read(saved.id);
        storedPath = info ? info.path : null;
      } else if (ctx.files && typeof ctx.files.saveFile === 'function') {
        saved = ctx.files.saveFile(finalPath);
        const info = ctx.files.read(saved.id);
        storedPath = info ? info.path : null;
      }

      // Clean up temporary raw/converted copies once stored in ctx.files.
      fs.rmSync(folderOf(clean), { recursive: true, force: true });

      meta.status = 'done';
      meta.finishedAt = now();
      meta.durationSec = durationSec;
      meta.bytes = saved ? saved.bytes : rawBytes;
      meta.reason = reason;
      meta.recovered = recovered;
      meta.converted = converted;
      meta.file = saved ? { id: saved.id, name: saved.name, type: saved.type, bytes: saved.bytes } : null;
      meta.path = storedPath;
      writeMeta(meta);
      pruneHistory();

      if (saved && ctx.pm && typeof ctx.pm.addRecording === 'function') {
        const prefix = recovered ? 'Screen recording (recovered)' : 'Screen recording';
        const metaParts = [formatDuration(durationSec), formatBytes(saved.bytes)];
        if (meta.audio) metaParts.push('with mic');
        const note = meta.caption ? `${meta.caption} — ` : '';
        const text = `${note}${prefix} (${metaParts.join(', ')})${storedPath ? ` · ${storedPath}` : ''}`;
        ctx.pm.addRecording({ file: saved, text, durationSec, recovered, path: storedPath });
      }

      const pub = publicOf(meta);
      emit('recording.state', { recording: pub });
      return { ok: true, recording: pub };
    })();

    finishing.set(clean, run);
    try {
      return await run;
    } finally {
      finishing.delete(clean);
    }
  }

  /** Cancels and deletes an active recording (owner only). */
  function cancel(id) {
    const clean = requireId(id);
    const meta = readMeta(clean);
    if (!meta) throw fail(404, 'recording not found');
    if (meta.status !== 'recording') return { ok: true, status: meta.status };
    removeRecording(clean);
    emit('recording.state', { recording: { id: clean, status: 'cancelled' } });
    return { ok: true, status: 'cancelled' };
  }

  /**
   * PM asks the owner to start a screen recording. Emits a prompt to open owner windows;
   * NEVER starts recording by itself (the person must click and approve screen sharing).
   */
  function request(body = {}) {
    const b = body && typeof body === 'object' ? body : {};
    const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 300) : '';
    const caption = typeof b.caption === 'string' ? b.caption.trim().slice(0, 300) : '';
    const reqId = `rec-req-${crypto.randomBytes(4).toString('hex')}`;
    const payload = { id: reqId, reason, caption, maxSeconds, maxBytes, ts: now() };
    emit('recording.request', payload);
    return { ok: true, requested: true, ...payload };
  }

  /** PM (or owner) asks any active client recording to stop and save cleanly. */
  function stop(body = {}) {
    const b = body && typeof body === 'object' ? body : {};
    const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 200) : 'pm-stop';
    const active = allMeta().filter((m) => m.status === 'recording');
    emit('recording.stop', { reason, activeIds: active.map((m) => m.id), ts: now() });
    return { ok: true, active: active.length > 0, activeIds: active.map((m) => m.id) };
  }

  /** Lists active and recent finished recordings, plus limits. */
  function list() {
    const items = allMeta().map(publicOf);
    return {
      items,
      active: items.find((m) => m.status === 'recording') || null,
      limits: { maxSeconds, maxBytes, chunkMaxBytes },
    };
  }

  /**
   * Salvages any recording left in 'recording' status after a dropped connection, closed tab, or server restart.
   * Recordings with bytes > 0 are finalized and posted as "(recovered)"; 0-byte remnants are cleaned up.
   */
  async function recoverOrphans(forceAll = false) {
    const cutoff = now() - orphanMs;
    const recovered = [];
    for (const meta of allMeta()) {
      if (meta.status !== 'recording') continue;
      if (!forceAll && (meta.lastChunkAt || meta.startedAt || 0) > cutoff) continue;
      try {
        const res = await finish(meta.id, { reason: 'recovered' });
        if (res && res.ok) recovered.push(meta.id);
      } catch (err) {
        log(`could not recover recording ${meta.id}: ${err.message}`);
      }
    }
    return recovered;
  }

  // Periodic orphan recovery + startup recovery for recordings interrupted before a restart.
  let timer = null;
  if (sweepMs > 0) {
    timer = setInterval(() => {
      recoverOrphans(false).catch(() => {});
    }, sweepMs);
    timer.unref();
  }
  // Any recording still marked 'recording' at startup with bytes on disk came from before a restart: salvage it.
  Promise.resolve().then(() => recoverOrphans(true)).catch(() => {});

  function close() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    start,
    chunk,
    finish,
    cancel,
    request,
    stop,
    list,
    recoverOrphans,
    close,
    limits: { maxSeconds, maxBytes, chunkMaxBytes },
  };
}

module.exports = {
  create,
  parseMime,
  formatDuration,
  formatBytes,
  convertRecordingToMp4,
  MAX_SECONDS,
  MAX_BYTES,
  CHUNK_MAX_BYTES,
};
