'use strict';
// Files the owner attaches to his messages for the Project Manager, and the files the PM sends the owner from disk (send_file).
// Each file is saved under <home>/files/<id>/ in pieces: the app uploads it in chunks, and the file is only marked
// done when the last chunk lands. The folder is kept under a size cap: the oldest finished files go first.
// The contents are never read into messages: the PM gets only the saved path, name, size and type.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawnSync } = require('child_process');

// Largest file the owner or the PM can move, in bytes.
const MAX_FILE_BYTES = 25 * 1024 * 1024;
// One upload request carries at most this many raw bytes (about 700 KB in base64, under the 1 MB body limit).
const CHUNK_BYTES = 512 * 1024;
// An upload that has not finished within this time is removed when a new upload starts.
const UPLOAD_STALE_MS = 60 * 60 * 1000;
// Longest safe name, in characters. A longer one is cut, keeping its extension.
const NAME_MAX = 150;
// The longest extension kept when a name is cut.
const EXT_MAX = 20;
const DEFAULT_TYPE = 'application/octet-stream';
const TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
// Media types for the files the PM sends, by extension. Anything else is octet-stream.
const TYPE_BY_EXT = {
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};
// Extensions the audio and video players take. Anything else falls back to the media type given.
const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac']);
const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov']);
// Uploads in these formats are turned into .mp4 with ffmpeg once they finish, so the video player can play them.
const CONVERT_EXT = new Set(['.mov', '.avi', '.mkv']);
// A conversion that runs longer than this is stopped and the original is kept.
const CONVERT_TIMEOUT_MS = 5 * 60 * 1000;
const ID_RE = /^file-[0-9a-f]{12}$/;
// The record of one file: <home>/files/<id>.json.
const META_RE = /^(file-[0-9a-f]{12})\.json$/;

/** Error with an HTTP status, the same way index.js and images.js make them. */
function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

/**
 * A size for people: "512 B", "2.3 KB" or "7.2 MB" (1024-based, one decimal above bytes).
 * Used in the PM's note and in the messages for big files.
 */
function sizeText(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * A name that is safe to use as a file name in the file's own folder. Slashes become underscores, control characters
 * are dropped, a leading dot becomes an underscore (so ".env" is kept but hidden files are not made), and an empty,
 * "." or ".." name becomes "file". At most 150 characters; a cut name keeps its extension.
 */
function safeName(raw) {
  if (typeof raw !== 'string') return 'file';
  let name = raw.replace(/[/\\]/g, '_').replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (name === '' || name === '.' || name === '..') return 'file';
  if (name.startsWith('.')) name = `_${name.slice(1)}`;
  if (name.length > NAME_MAX) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= EXT_MAX ? name.slice(dot) : '';
    name = name.slice(0, NAME_MAX - ext.length) + ext;
  }
  return name;
}

/** A media type a client gave, lowercased and kept when it looks like type/subtype; anything else is octet-stream. */
function cleanType(raw) {
  const type = typeof raw === 'string' ? raw.toLowerCase() : '';
  return TYPE_RE.test(type) ? type : DEFAULT_TYPE;
}

/** The media type for a file the PM sends, from its extension. */
function typeFor(name) {
  return TYPE_BY_EXT[path.extname(name).toLowerCase()] || DEFAULT_TYPE;
}

/** Decodes plain base64 text. Empty text, a data: prefix or other junk is a 400. */
function decode(data) {
  if (typeof data !== 'string' || !data) throw fail(400, 'data is empty');
  if (!BASE64_RE.test(data)) throw fail(400, 'data must be plain base64, without a data: prefix');
  const buf = Buffer.from(data, 'base64');
  if (buf.length === 0) throw fail(400, 'data is empty');
  return buf;
}

/**
 * The offset to read from: a whole number from 0 to the file's size. Missing means 0. Query strings arrive as text.
 */
function parseOffset(raw, bytes) {
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = typeof raw === 'number' ? raw : /^[0-9]+$/.test(String(raw)) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < 0 || n > bytes) throw fail(400, `offset must be a whole number from 0 to ${bytes}`);
  return n;
}

/**
 * Whether a file is audio or video, for the players: 'audio', 'video' or null. A known extension decides first;
 * for any other name, a media type that starts with audio/ or video/ decides.
 */
function mediaKindOf(name, type) {
  const ext = path.extname(typeof name === 'string' ? name : '').toLowerCase();
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (VIDEO_EXT.has(ext)) return 'video';
  const t = typeof type === 'string' ? type.toLowerCase() : '';
  if (t.startsWith('audio/')) return 'audio';
  if (t.startsWith('video/')) return 'video';
  return null;
}

/**
 * Reads a Range header for a file of the given size. Only one range is understood: bytes=a-b, bytes=a- or bytes=-n
 * (the last n bytes). Returns { start, end } with end clamped to size - 1, 'unsatisfiable' when the start is past the
 * end (or a suffix of 0), or null to ignore the header. Null covers junk, several ranges, an end before the start,
 * and any file of 0 bytes (those are sent whole).
 */
function parseRange(header, size) {
  if (typeof header !== 'string' || size === 0) return null;
  const m = /^bytes=([0-9]*)-([0-9]*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  // A suffix: the last n bytes of the file.
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  if (start >= size) return 'unsatisfiable';
  // An end before the start is not a valid range, so the header is ignored.
  if (m[2] !== '' && Number(m[2]) < start) return null;
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  return { start, end };
}

/**
 * Runs ffmpeg to turn input into an H.264 and AAC .mp4 at output, with the index at the front so it can start playing
 * early. Resolves when ffmpeg is done; rejects when ffmpeg is missing, fails, or runs past the 5 minute limit.
 */
function convertToMp4(input, output) {
  return new Promise((resolve, reject) => {
    const args = ['-y', '-i', input, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', output];
    execFile('ffmpeg', args, { timeout: CONVERT_TIMEOUT_MS }, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

/** Builds the file store. Files live in <home>/files, capped at config.filesMaxBytes (finished files only). */
function create(ctx) {
  const { config } = ctx;
  const dir = path.join(config.home, 'files');
  const maxBytes = config.filesMaxBytes;

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  // Whether ffmpeg is on PATH, checked once here. Without it, uploads in CONVERT_EXT are kept as they are.
  let hasFfmpeg = false;
  try {
    hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
  } catch (e) {
    hasFfmpeg = false;
  }
  // Logs through the backend's logger when there is one, else to the console.
  const log = (msg) => (typeof ctx.log === 'function' ? ctx.log(msg) : console.error(`[anvil] ${msg}`));
  // Conversions run one at a time: each one waits for the one queued before it.
  let convertChain = Promise.resolve();
  let warnedNoFfmpeg = false;

  /** The id if it has the right shape, else null. Ids from outside are checked before anything touches disk. */
  function validId(id) {
    return typeof id === 'string' && ID_RE.test(id) ? id : null;
  }

  /** The id, or a 400 'bad file id'. */
  function requireId(id) {
    const clean = validId(id);
    if (!clean) throw fail(400, 'bad file id');
    return clean;
  }

  /** The folder of one file: <home>/files/<id>. */
  function folderOf(id) {
    return path.join(dir, id);
  }

  /** The record of one file: <home>/files/<id>.json. */
  function metaFile(id) {
    return path.join(dir, `${id}.json`);
  }

  /** The unfinished copy while data arrives: <id>/<name>.part. */
  function partOf(meta) {
    return path.join(folderOf(meta.id), `${meta.name}.part`);
  }

  /** The finished copy, under its safe name: <id>/<name>. */
  function finalOf(meta) {
    return path.join(folderOf(meta.id), meta.name);
  }

  /** Reads one record. Null when it is not there or cannot be read. */
  function readMeta(id) {
    try {
      return JSON.parse(fs.readFileSync(metaFile(id), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT' || e instanceof SyntaxError) return null;
      throw e;
    }
  }

  /** Writes one record through a temp file, so a crash never leaves half of one. */
  function writeMeta(meta) {
    const file = metaFile(meta.id);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(meta), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  /** Every readable record in the folder. */
  function allMeta() {
    const out = [];
    for (const name of fs.readdirSync(dir)) {
      const m = META_RE.exec(name);
      if (!m) continue;
      const meta = readMeta(m[1]);
      if (meta) out.push(meta);
    }
    return out;
  }

  /** Deletes one file: its folder and its record together. */
  function removeFile(id) {
    fs.rmSync(folderOf(id), { recursive: true, force: true });
    fs.rmSync(metaFile(id), { force: true });
  }

  /**
   * Removes uploads that were never finished and are older than an hour, and folders left without a record.
   * Runs whenever a new upload starts, so nothing piles up.
   */
  function sweepStale() {
    const cutoff = Date.now() - UPLOAD_STALE_MS;
    for (const meta of allMeta()) {
      if (!meta.done && meta.created < cutoff) removeFile(meta.id);
    }
    for (const name of fs.readdirSync(dir)) {
      if (!ID_RE.test(name) || fs.existsSync(metaFile(name))) continue;
      const st = fs.statSync(folderOf(name));
      if (st.mtimeMs < cutoff) fs.rmSync(folderOf(name), { recursive: true, force: true });
    }
  }

  /**
   * Deletes the oldest finished files until the finished files are under the cap. A file and its record go together.
   * The file just finished (keepId) is never deleted, even when it is over the cap on its own.
   */
  function prune(keepId) {
    const done = allMeta().filter((m) => m.done);
    let total = done.reduce((sum, m) => sum + m.bytes, 0);
    const oldest = done
      .filter((m) => m.id !== keepId)
      .sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1));
    for (const m of oldest) {
      if (total <= maxBytes) break;
      removeFile(m.id);
      total -= m.bytes;
    }
  }

  /** A new id that is not used by any file or folder. */
  function freshId() {
    let id;
    do {
      id = `file-${crypto.randomBytes(6).toString('hex')}`;
    } while (fs.existsSync(metaFile(id)) || fs.existsSync(folderOf(id)));
    return id;
  }

  /** Makes the folder, an empty .part copy and the record for a new upload. The record is not done yet. */
  function begin(meta) {
    fs.mkdirSync(folderOf(meta.id), { mode: 0o700 });
    fs.writeFileSync(partOf(meta), Buffer.alloc(0), { mode: 0o600 });
    writeMeta(meta);
    return meta;
  }

  /**
   * Converts one finished file to .mp4 and swaps it in. The new copy only replaces the original while the record is
   * still there and done; otherwise it is thrown away. Any failure keeps the original and logs why. Never throws.
   */
  async function convertOne(id) {
    try {
      // The converter: a test may pass its own through ctx.convert; else ffmpeg, when it is on PATH.
      const convert = ctx.convert || (hasFfmpeg ? convertToMp4 : null);
      if (!convert) {
        if (!warnedNoFfmpeg) log('ffmpeg is not on PATH, so .mov, .avi and .mkv uploads stay as they are');
        warnedNoFfmpeg = true;
        return;
      }
      const before = readMeta(id);
      if (!before || !before.done) return;
      // The new name keeps the base name, so clip.mov becomes clip.mp4. A name that is already taken is left alone.
      const target = `${path.basename(before.name, path.extname(before.name))}.mp4`;
      const folder = folderOf(id);
      if (fs.existsSync(path.join(folder, target))) {
        log(`not converting ${before.name}: ${target} is already there`);
        return;
      }
      const input = finalOf(before);
      const tmp = path.join(folder, `.convert-${crypto.randomBytes(4).toString('hex')}.mp4`);
      try {
        await convert(input, tmp);
        // Nothing below waits, so the record cannot change between these checks and the swap.
        const now = readMeta(id);
        if (!now || !now.done || now.name !== before.name || !fs.existsSync(input)) return;
        const bytes = fs.statSync(tmp).size;
        fs.renameSync(tmp, path.join(folder, target));
        now.name = target;
        now.type = 'video/mp4';
        now.bytes = bytes;
        writeMeta(now);
        // The record points at the new copy now, so the original can go.
        fs.rmSync(input, { force: true });
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    } catch (e) {
      log(`could not convert ${id} to mp4, kept the original: ${e.message}`);
    }
  }

  /** Puts a conversion at the end of the queue, so only one runs at a time. The request never waits for it. */
  function queueConvert(id) {
    convertChain = convertChain.then(() => convertOne(id));
  }

  /** Marks an upload done: its .part copy gets the safe name, then the cap is applied. Video in CONVERT_EXT is queued for mp4. */
  function finish(meta) {
    fs.renameSync(partOf(meta), finalOf(meta));
    meta.done = true;
    meta.received = meta.bytes;
    writeMeta(meta);
    prune(meta.id);
    if (CONVERT_EXT.has(path.extname(meta.name).toLowerCase())) queueConvert(meta.id);
  }

  /** A size in bytes from the app: a whole number, and at most 25 MB (else 413). */
  function checkSize(size) {
    if (!Number.isInteger(size) || size < 0) throw fail(400, 'size must be a whole number of bytes');
    if (size > MAX_FILE_BYTES) throw fail(413, `file is ${sizeText(size)}; the limit is 25 MB`);
    return size;
  }

  /** The record of a finished file that is still on disk, or null. */
  function finished(clean) {
    const meta = readMeta(clean);
    if (!meta || !meta.done || !fs.existsSync(finalOf(meta))) return null;
    return meta;
  }

  /**
   * Starts an upload from the app: { name, type?, size }. Returns { id, chunkBytes, received, done }.
   * A file of size 0 is finished at once. Throws 400 for bad input and 413 for a file over 25 MB.
   */
  function start(body) {
    const b = body || {};
    const size = checkSize(b.size);
    sweepStale();
    const meta = begin({
      id: freshId(),
      name: safeName(b.name),
      type: cleanType(b.type),
      bytes: size,
      from: 'owner',
      created: Date.now(),
      done: false,
      received: 0,
    });
    if (size === 0) finish(meta);
    return { id: meta.id, chunkBytes: CHUNK_BYTES, received: 0, done: size === 0 };
  }

  /**
   * One piece of an upload from the app: offset (must be what was received so far) and data (base64).
   * Returns { id, received, done }, and when the last piece lands also name, type and bytes.
   */
  function chunk(id, offset, data) {
    const clean = requireId(id);
    const meta = readMeta(clean);
    if (!meta) throw fail(404, 'upload not found');
    if (meta.done) throw fail(400, 'upload already done');
    if (offset !== meta.received) throw fail(400, `offset must be ${meta.received}`);
    const buf = decode(data);
    if (buf.length > CHUNK_BYTES) throw fail(400, 'chunk is larger than 512 KB');
    if (meta.received + buf.length > meta.bytes) throw fail(400, 'chunk goes past the end of the file');
    fs.appendFileSync(partOf(meta), buf, { mode: 0o600 });
    meta.received += buf.length;
    if (meta.received < meta.bytes) {
      writeMeta(meta);
      return { id: clean, received: meta.received, done: false };
    }
    finish(meta);
    return { id: clean, received: meta.received, done: true, name: meta.name, type: meta.type, bytes: meta.bytes };
  }

  /** A finished file's details for the app: { id, name, type, bytes, from }. 404 when it is gone or not finished. */
  function meta(id) {
    const clean = requireId(id);
    const m = finished(clean);
    if (!m) throw fail(404, 'file not found');
    return { id: clean, name: m.name, type: m.type, bytes: m.bytes, from: m.from };
  }

  /**
   * Up to 512 KB of a finished file from offset, as base64: { id, offset, data, next, done }.
   * next is the offset after this piece; done is true once next reaches the size. A 0-byte file gives '' and done.
   */
  function data(id, offset) {
    const clean = requireId(id);
    const m = finished(clean);
    if (!m) throw fail(404, 'file not found');
    const from = parseOffset(offset, m.bytes);
    const size = Math.min(CHUNK_BYTES, m.bytes - from);
    const buf = Buffer.alloc(size);
    if (size > 0) {
      const fd = fs.openSync(finalOf(m), 'r');
      try {
        const got = fs.readSync(fd, buf, 0, size, from);
        if (got !== size) throw fail(500, 'the stored file is shorter than its record');
      } finally {
        fs.closeSync(fd);
      }
    }
    const next = from + size;
    return { id: clean, offset: from, data: buf.toString('base64'), next, done: next >= m.bytes };
  }

  /** The finished file for the PM: { id, name, type, bytes, path }, or null when it is gone or the id is bad. */
  function read(id) {
    const clean = validId(id);
    if (!clean) return null;
    const m = finished(clean);
    if (!m) return null;
    return { id: clean, name: m.name, type: m.type, bytes: m.bytes, path: finalOf(m) };
  }

  /**
   * A finished file's bytes for the stream route: { status, headers, path, start, end }. Status 200 is the whole file,
   * 206 one range and 416 a range that cannot be met (start and end are null then). Content-Range is set on 206 and 416.
   * The type is the file's own when it is audio or video, else the one for its extension. 404 when gone or not finished.
   * The ETag names this exact copy (a converted video gets another one). A download that goes on after a break sends it
   * back as If-Range: when it no longer matches, the range is ignored and the whole file is sent.
   */
  function raw(id, rangeHeader, ifRange) {
    const clean = requireId(id);
    const m = finished(clean);
    if (!m) throw fail(404, 'file not found');
    const size = m.bytes;
    const etag = `"${clean}-${size}"`;
    const range = ifRange && ifRange !== etag ? null : parseRange(rangeHeader, size);
    const contentType = /^(audio|video)\//.test(m.type) ? m.type : typeFor(m.name);
    // nosniff stops a browser from guessing a type for a file that was uploaded as something else.
    const headers = { 'Accept-Ranges': 'bytes', ETag: etag, 'Content-Type': contentType, 'X-Content-Type-Options': 'nosniff' };
    if (range === 'unsatisfiable') {
      return { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 }, path: finalOf(m), start: null, end: null };
    }
    if (range) {
      const length = range.end - range.start + 1;
      const content = { ...headers, 'Content-Range': `bytes ${range.start}-${range.end}/${size}`, 'Content-Length': length };
      return { status: 206, headers: content, path: finalOf(m), start: range.start, end: range.end };
    }
    return { status: 200, headers: { ...headers, 'Content-Length': size }, path: finalOf(m), start: 0, end: size - 1 };
  }

  /** True when a finished file with this id is stored. A bad id is simply false. */
  function has(id) {
    return read(id) !== null;
  }

  /**
   * Copies a file from disk into the store (send_file): the path must be absolute and name a regular file, at most
   * 25 MB. The name is the file's basename and the type comes from its extension. Returns { id, name, type, bytes }.
   */
  function saveFile(file) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw fail(400, 'path must be an absolute path');
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw fail(404, 'no such file');
      throw e;
    }
    if (!stat.isFile()) throw fail(400, 'path is not a regular file');
    checkSize(stat.size);
    sweepStale();
    const name = safeName(path.basename(file));
    const rec = begin({
      id: freshId(),
      name,
      type: typeFor(name),
      bytes: 0,
      from: 'pm',
      created: Date.now(),
      done: false,
      received: 0,
    });
    try {
      fs.copyFileSync(file, partOf(rec));
      fs.chmodSync(partOf(rec), 0o600);
      rec.bytes = fs.statSync(partOf(rec)).size;
      checkSize(rec.bytes);
      finish(rec);
    } catch (e) {
      removeFile(rec.id);
      throw e;
    }
    return { id: rec.id, name: rec.name, type: rec.type, bytes: rec.bytes };
  }

  /**
   * Imports a finished local file into the file store with an optional higher size cap (used for screen recordings up to
   * 100 MB). Unlike saveFile, it does not queue a background conversion (the caller already produced the final container).
   */
  function importLocal(file, opts = {}) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw fail(400, 'path must be an absolute path');
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw fail(404, 'no such file');
      throw e;
    }
    if (!stat.isFile()) throw fail(400, 'path is not a regular file');
    const limit = Number.isInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : MAX_FILE_BYTES;
    if (stat.size > limit) throw fail(413, `file is ${sizeText(stat.size)}; the limit is ${sizeText(limit)}`);
    sweepStale();
    const name = safeName(opts.name || path.basename(file));
    const type = opts.type ? cleanType(opts.type) : typeFor(name);
    const rec = begin({
      id: freshId(),
      name,
      type,
      bytes: 0,
      from: opts.from === 'owner' ? 'owner' : 'pm',
      created: Date.now(),
      done: false,
      received: 0,
    });
    try {
      fs.copyFileSync(file, partOf(rec));
      fs.chmodSync(partOf(rec), 0o600);
      rec.bytes = fs.statSync(partOf(rec)).size;
      if (rec.bytes > limit) throw fail(413, `file is ${sizeText(rec.bytes)}; the limit is ${sizeText(limit)}`);
      fs.renameSync(partOf(rec), finalOf(rec));
      rec.done = true;
      rec.received = rec.bytes;
      writeMeta(rec);
      prune(rec.id);
    } catch (e) {
      removeFile(rec.id);
      throw e;
    }
    return { id: rec.id, name: rec.name, type: rec.type, bytes: rec.bytes };
  }

  return { start, chunk, meta, data, read, has, saveFile, importLocal, raw };
}

module.exports = { create, safeName, sizeText, mediaKindOf, parseRange, convertToMp4 };
