'use strict';
// Images the owner attaches to his messages for the Project Manager. Each image is saved under <home>/images with a small
// thumbnail, and the folder is kept under a size cap: the oldest images go first. An image may also keep its original,
// the full-size copy the page sends after it; the original goes with its image when the image is pruned. The display copy
// is a PNG or JPEG; the original may also be a GIF or WebP, kept as it was sent.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const core = require('./doccore');

// Claude's per-image limit. Bigger pictures are refused.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
// The original keeps the full detail for the owner to zoom into. It is much bigger than the display copy, so it has its own limit.
const MAX_ORIGINAL_BYTES = 25 * 1024 * 1024;
// A thumbnail is only a small preview for the app, so it has its own, smaller limit.
const MAX_THUMB_BYTES = 256 * 1024;
// ImageMagick makes the thumbnails for pictures the PM shows from a file. Without it, those are stored with no thumbnail.
const CONVERT = '/usr/bin/convert';
const THUMB_PX = 320;
const CONVERT_MS = 10000;
// The display copy's types, and the types an original may have (the display copy's, and GIF and WebP).
const TYPES = ['image/png', 'image/jpeg'];
const ORIGINAL_TYPES = [...TYPES, 'image/gif', 'image/webp'];
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const NAME = { 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/gif': 'GIF', 'image/webp': 'WebP' };
const ID_RE = /^img-[0-9a-f]{12}$/;
// The files of one stored image: <id>.png or <id>.jpg, and optionally <id>.thumb.<ext> (the thumbnail) and
// <id>.orig.<ext> (the original, which may also be .gif or .webp).
const FILE_RE = /^(img-[0-9a-f]{12})(\.thumb|\.orig)?\.(png|jpg|gif|webp)$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Error with an HTTP status, the same way index.js and projects.js make them. */
function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

/** The image type a buffer starts with, from the types given (PNG or JPEG by default), or null when it is none of them. */
function sniff(buf, types = TYPES) {
  const type = core.mediaType(buf);
  return types.includes(type) ? type : null;
}

/** A size in megabytes for messages, one decimal: "7.2 MB". */
function megabytes(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The error for a picture over the 5 MB limit. */
function tooBig(bytes) {
  return fail(413, `image is ${megabytes(bytes)}; the limit is 5 MB`);
}

/** Decodes plain base64 text. Empty text, a data: prefix or other junk is a 400. */
function decode(data, what) {
  if (typeof data !== 'string' || !data) throw fail(400, `${what} is empty`);
  if (!BASE64_RE.test(data)) throw fail(400, `${what} must be plain base64, without a data: prefix`);
  return Buffer.from(data, 'base64');
}

/**
 * A picture sent as { type, data (base64) } from the types given, checked for its type, plain base64, and the first bytes of
 * that type. Returns { type, buf }.
 */
function pictureOf(b, types = TYPES) {
  const type = b.type;
  if (!types.includes(type)) throw fail(400, `type must be one of ${types.join(', ')}`);
  const buf = decode(b.data, 'data');
  if (sniff(buf, types) !== type) throw fail(400, `data is not a ${NAME[type]} file`);
  return { type, buf };
}

/**
 * A small JPEG preview of a picture file, made by ImageMagick (`convert <file>[0] -thumbnail 320x320`).
 * Resolves with the JPEG bytes, or null when ImageMagick is not installed, fails, or the preview is too big.
 */
function makeThumb(file) {
  if (!fs.existsSync(CONVERT)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const args = [`${file}[0]`, '-thumbnail', `${THUMB_PX}x${THUMB_PX}`, '-quality', '80', 'jpg:-'];
    execFile(CONVERT, args, { encoding: 'buffer', timeout: CONVERT_MS, maxBuffer: MAX_THUMB_BYTES }, (err, stdout) => {
      if (err || !stdout || sniff(stdout) !== 'image/jpeg' || stdout.length > MAX_THUMB_BYTES) return resolve(null);
      resolve(stdout);
    });
  });
}

/** Builds the image store. Files live in <home>/images, capped at config.imagesMaxBytes. */
function create(ctx) {
  const { config } = ctx;
  const dir = path.join(config.home, 'images');
  const maxBytes = config.imagesMaxBytes;

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  /** The id if it has the right shape, else null. Ids from outside are checked before anything touches disk. */
  function validId(id) {
    return typeof id === 'string' && ID_RE.test(id) ? id : null;
  }

  /**
   * Where one stored file would be, for each type. part is '' (the picture), '.thumb' (its thumbnail) or '.orig' (its
   * original, which may be any of the original types).
   */
  function candidates(id, part) {
    return (part === '.orig' ? ORIGINAL_TYPES : TYPES).map((type) => ({
      file: path.join(dir, `${id}${part}.${EXT[type]}`),
      type,
    }));
  }

  /** Reads a stored file (the picture, its thumbnail or its original; see candidates). Null when it is not there. */
  function load(id, part) {
    for (const c of candidates(id, part)) {
      try {
        return { type: c.type, buffer: fs.readFileSync(c.file), path: c.file };
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    return null;
  }

  /**
   * Deletes the oldest images until the folder is under the cap. An image's full size, thumbnail and original go together.
   * The image just saved (keepId) is never deleted, even when it is over the cap on its own.
   */
  function prune(keepId) {
    const groups = new Map(); // id -> { id, files, bytes, mtime }
    let total = 0;
    for (const name of fs.readdirSync(dir)) {
      const m = FILE_RE.exec(name);
      if (!m) continue;
      const file = path.join(dir, name);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        throw e;
      }
      total += stat.size;
      const g = groups.get(m[1]) || { id: m[1], files: [], bytes: 0, mtime: 0 };
      g.files.push(file);
      g.bytes += stat.size;
      g.mtime = Math.max(g.mtime, stat.mtimeMs);
      groups.set(m[1], g);
    }
    const oldest = [...groups.values()]
      .filter((g) => g.id !== keepId)
      .sort((a, b) => a.mtime - b.mtime || (a.id < b.id ? -1 : 1));
    for (const g of oldest) {
      if (total <= maxBytes) break;
      for (const file of g.files) fs.rmSync(file, { force: true });
      total -= g.bytes;
    }
  }

  /** True when a stored image with this id exists (full size). A bad id is simply false. */
  function has(id) {
    const clean = validId(id);
    return clean !== null && candidates(clean, '').some((c) => fs.existsSync(c.file));
  }

  /** Writes one checked picture, and its thumbnail when there is one, then keeps the folder under the cap. */
  function store(buf, type, thumb) {
    let id;
    do {
      id = `img-${crypto.randomBytes(6).toString('hex')}`;
    } while (has(id));
    fs.writeFileSync(path.join(dir, `${id}.${EXT[type]}`), buf, { mode: 0o600 });
    if (thumb) fs.writeFileSync(path.join(dir, `${id}.thumb.${EXT[thumb.type]}`), thumb.buf, { mode: 0o600 });
    prune(id);
    return { id, type, bytes: buf.length };
  }

  /** A thumbnail checked as a PNG or JPEG of at most 256 KB: { buf, type }. Bad ones are a 400. */
  function checkThumb(buf) {
    const type = sniff(buf);
    if (!type) throw fail(400, 'thumb must be a PNG or JPEG file');
    if (buf.length > MAX_THUMB_BYTES) throw fail(400, 'thumb is larger than 256 KB');
    return { buf, type };
  }

  /**
   * Stores one image from the app: { type, data (base64), thumb? (base64), name? }. The name is accepted but not kept.
   * Returns { id, type, bytes }. Throws 400 for bad input and 413 for an image over 5 MB.
   */
  function save(body) {
    const b = body || {};
    const { type, buf } = pictureOf(b);
    if (buf.length > MAX_IMAGE_BYTES) throw tooBig(buf.length);
    const thumb = b.thumb === undefined || b.thumb === null ? null : checkThumb(decode(b.thumb, 'thumb'));
    return store(buf, type, thumb);
  }

  /**
   * Stores the original of a picture already saved: { type, data (base64) }, the full-size copy the page sends after the
   * picture. A PNG, JPEG, GIF or WebP, kept as it was sent. It is kept beside the picture as <id>.orig.<ext>, replacing an
   * earlier original. Then the folder is kept under the cap, but the picture itself is never pruned by its own original.
   * Returns { id, type, bytes }. Throws 400 for a bad id or body, 404 when the picture is not there, and 413 for an
   * original over 25 MB.
   */
  function saveOriginal(id, body) {
    const clean = validId(id);
    if (!clean) throw fail(400, 'bad image id');
    if (!has(clean)) throw fail(404, 'image not found');
    const { type, buf } = pictureOf(body || {}, ORIGINAL_TYPES);
    if (buf.length > MAX_ORIGINAL_BYTES) throw fail(413, `original is ${megabytes(buf.length)}; the limit is 25 MB`);
    for (const c of candidates(clean, '.orig')) fs.rmSync(c.file, { force: true });
    fs.writeFileSync(path.join(dir, `${clean}.orig.${EXT[type]}`), buf, { mode: 0o600 });
    prune(clean);
    return { id: clean, type, bytes: buf.length };
  }

  /**
   * Stores a picture given as a Buffer. The type is read from its first bytes (PNG or JPEG only). thumb is an
   * optional Buffer, checked the same way. Same rules and errors as save().
   */
  function saveBuffer(buf, opts = {}) {
    const type = sniff(buf);
    if (!type) throw fail(400, 'not a PNG or JPEG file');
    if (buf.length > MAX_IMAGE_BYTES) throw tooBig(buf.length);
    const thumb = opts.thumb ? checkThumb(opts.thumb) : null;
    return store(buf, type, thumb);
  }

  /**
   * Stores a picture from a file on disk (show_image). The path must be absolute and name a regular file.
   * The thumbnail comes from ImageMagick when it is installed and works; otherwise the image has none.
   */
  async function saveFile(file) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw fail(400, 'path must be an absolute path');
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw fail(404, 'no such file');
      throw e;
    }
    if (!stat.isFile()) throw fail(400, 'path is not a regular file');
    if (stat.size > MAX_IMAGE_BYTES) throw tooBig(stat.size);
    const buf = fs.readFileSync(file);
    if (!sniff(buf)) throw fail(400, 'not a PNG or JPEG file');
    const thumb = await makeThumb(file);
    return saveBuffer(buf, { thumb });
  }

  /**
   * One image as base64, for the app. size 'thumb' gives the thumbnail when there is one, else the full image.
   * size 'original' gives the original only: 404 when none was stored, with no fallback to the full image.
   * Returns { id, type, data }. Throws 400 for a bad id or size, and 404 when the image (or its original) is not there.
   */
  function get(id, size = 'full') {
    const clean = validId(id);
    if (!clean) throw fail(400, 'bad image id');
    if (size !== 'thumb' && size !== 'full' && size !== 'original') throw fail(400, 'size must be thumb, full or original');
    const img = size === 'original' ? load(clean, '.orig') : (size === 'thumb' && load(clean, '.thumb')) || load(clean, '');
    if (!img) throw fail(404, size === 'original' ? 'original not found' : 'image not found');
    return { id: clean, type: img.type, data: img.buffer.toString('base64') };
  }

  /** The full-size image for the PM: { type, buffer, path }, or null when it is not there or the id is bad. */
  function read(id) {
    const clean = validId(id);
    if (!clean) return null;
    return load(clean, '');
  }

  return { save, saveBuffer, saveFile, saveOriginal, get, read, has };
}

module.exports = { create };
