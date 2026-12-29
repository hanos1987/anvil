'use strict';
// Shared docs on the server: the saved docs (<home>/docs/<id>/doc.json), their pictures (<home>/docs/<id>/assets), the
// routes the app and the PM use, the digest that tells the PM what the owner changed, and the HTML export. The rules for a doc
// (ops, refs, text, changes, HTML) are in server/doccore.js; this file keeps the files, the routes and the events.
// Every change goes out over ctx.bus as doc.update (and doc.list), for the owner's and the PM's edits alike.
// A picture with markup (strokes) also gets a flattened copy beside it, <asset>.marked-<8 hex>.png, with the strokes drawn on:
// made a moment after the save, and again when the PM reads the doc if it is missing. The PM opens it to see the markup.
const { normalizeRole } = require('./roles');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawnSync } = require('child_process');
const core = require('./doccore');
const mdimport = require('./mdimport');
const { parseRange } = require('./files');

const { fail } = core;
// The refusal when a test run would reach the real wrappit (see testRefusal).
const REAL_WRAPPIT_REFUSED = 'refusing to run the real wrappit in a test environment (set ANVIL_WRAPPIT_BIN to a stub)';
// The folder of the test stubs (test/fake), next to the server's own folder.
const TEST_FAKE_DIR = path.resolve(__dirname, '..', 'test', 'fake');

// The pictures and videos a doc keeps, by media type. A still PNG or JPEG is 5 MB at most; a GIF or WebP (which may move)
// 20 MB; a short MP4 or WebM 50 MB. The file on disk keeps the bytes as sent. An original (the full-size copy the page sends
// after a picture, a GIF or WebP too) may be bigger, up to 25 MB.
const PICTURE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const VIDEO_TYPES = ['video/mp4', 'video/webm'];
const ASSET_TYPES = [...PICTURE_TYPES, ...VIDEO_TYPES];
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm' };
const NAME = { 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/gif': 'GIF', 'image/webp': 'WebP', 'video/mp4': 'MP4', 'video/webm': 'WebM' };
const MB = 1024 * 1024;
const CAP = {
  'image/png': 5 * MB, 'image/jpeg': 5 * MB, 'image/gif': 20 * MB, 'image/webp': 20 * MB, 'video/mp4': 50 * MB, 'video/webm': 50 * MB,
};
const MAX_ORIGINAL_BYTES = 25 * MB;
const MAX_VIDEO_BYTES = 50 * MB;
// The flattened copy of a marked-up picture: made this long after the last save of its doc and asset (the strokes come one
// per save, so the wait joins them up), by rsvg-convert or ImageMagick's convert, each given this long at most. A copy is
// refused for a picture of more pixels than MARK_MAX_PIXELS, and the tool's output may be MARK_MAX_BYTES at most.
const MARK_DEBOUNCE_MS = 600;
const MARK_TIMEOUT_MS = 15000;
const MARK_MAX_BYTES = 64 * MB;
const MARK_MAX_PIXELS = 16000000;
// The tools that draw an SVG (on stdin) to a PNG (on stdout), in the order they are tried.
const MARK_RENDERERS = [
  { cmd: 'rsvg-convert', args: ['-f', 'png'] },
  // Windows has a convert.exe of its own, which changes a disk's file system.
  ...(process.platform === 'win32' ? [] : [{ cmd: 'convert', args: ['svg:-', 'png:-'] }]),
];
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
// What a video block costs on the export page beyond its base64 data: the tag, and a little room for the caption's escapes.
const VIDEO_TAG_BYTES = 1024;
// The longest text the PM may add or change in one block.
const MAX_PM_TEXT = 10000;
// The export page: the most bytes it may be, and how long wrappit may take to publish it.
const MAX_EXPORT_BYTES = 9 * 1024 * 1024;
const PUBLISH_MS = 60000;
// The digest: how long the owner must be quiet, and the longest wait after his first unsent change.
const DEFAULT_QUIET_MS = 20000;
const DEFAULT_MAX_MS = 300000;
const SEED_TITLE = 'Getting started';
// The starter doc's sections: a heading and one short paragraph each, in the order they show.
const SEED_SECTIONS = [
  ['Writing', 'A doc is a page for notes, plans and drafts. Type in any section. The PM can write in a doc too, and its lines are marked so you can tell them apart.'],
  ['Checklists', 'Put a task in a list and tick it off when it is done. You can add tasks, or ask the PM to.'],
  ['Pictures', 'Add a picture to a doc with a caption. You can also link a folder on this computer, and its pictures show in the doc.'],
  ['Sub-pages', 'A doc can sit under another doc as a sub-page. Deleting a doc deletes its sub-pages too, so Anvil asks you first.'],
];
// Sub-pages: a top-level doc is level 1, and a doc may not sit deeper than this many levels.
const MAX_LEVELS = 4;
// Markdown import: the most bytes a file may be, the most blocks one import makes, the most ops sent in one batch (the doc
// takes 1000), the most items in one list block (a list node holds about 3 parts per item), and the longest title.
const MD_MAX_BYTES = 1000000;
const MD_MAX_BLOCKS = 3000;
const MD_CHUNK_OPS = 900;
const MD_LIST_ITEMS = 1000;
const MD_TITLE_MAX = 200;
// The longest alt text a picture block keeps (the doc's own limit for it).
const MD_ALT_MAX = 500;
// The folders a markdown file may be read from when ANVIL_MD_IMPORT_ROOTS is not set.
const MD_DEFAULT_ROOTS = os.homedir();
const MD_EXT_RE = /\.(md|markdown)$/i;

/** Megabytes for messages, one decimal: "7.2 MB". */
const mb = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** True for a video's media type (MP4 or WebM). */
const isVideo = (type) => VIDEO_TYPES.includes(type);

/**
 * True when a path is one of the folders or inside one, on a path separator (so /optx is not inside /opt). Both are
 * absolute, resolved paths.
 */
function within(file, dirs) {
  return dirs.some((dir) => {
    const base = dir.endsWith(path.sep) ? dir : dir + path.sep;
    return file === dir || file.startsWith(base);
  });
}

/** A title for an import: trimmed, and cut to 200 characters with a warning (the title is kept, the import is not refused). */
function cutTitle(title, warnings) {
  if (title.length <= MD_TITLE_MAX) return core.cleanTitle(title);
  warnings.push(`the title is longer than ${MD_TITLE_MAX} characters, so it was cut to ${MD_TITLE_MAX}`);
  return core.cleanTitle(title.slice(0, MD_TITLE_MAX));
}

/** The error for a file over the limit of its type, naming the type and its limit ("PNG is 5.01 MB; PNG files are limited to 5 MB"). */
function tooBigFor(type, bytes) {
  return fail(413, `${NAME[type]} is ${(bytes / MB).toFixed(2)} MB; ${NAME[type]} files are limited to ${CAP[type] / MB} MB`);
}

/**
 * The answer of the stream route for one file of `size` bytes, as { status, headers, path, start, end }: 200 for the whole
 * file, 206 for one range (open-ended and suffix ranges too), and 416 for a range that cannot be met (start and end are null
 * then). Content-Range is set on 206 and 416. A HEAD or an empty file has no body, which the server sends from this.
 */
function rawAnswer(file, size, type, rangeHeader) {
  const range = parseRange(rangeHeader, size);
  const headers = { 'Accept-Ranges': 'bytes', 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' };
  if (range === 'unsatisfiable') {
    return { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 }, path: file, start: null, end: null };
  }
  if (range) {
    const length = range.end - range.start + 1;
    return { status: 206, headers: { ...headers, 'Content-Range': `bytes ${range.start}-${range.end}/${size}`, 'Content-Length': length }, path: file, start: range.start, end: range.end };
  }
  return { status: 200, headers: { ...headers, 'Content-Length': size }, path: file, start: 0, end: size - 1 };
}

/** A time in ms from an env value. Missing, not a number or negative gives the default. */
function envMs(value, dflt) {
  const n = Number(value);
  return value !== undefined && Number.isFinite(n) && n >= 0 ? n : dflt;
}

/**
 * The file name of a picture's flattened copy: <asset>.marked-<8 hex>.png, where the hex is the start of a sha1 of the
 * asset id and the stable JSON of its strokes. A changed stroke list gives a new name, so an old copy is never mistaken
 * for the current one.
 */
function markedName(assetId, strokes) {
  const hex = crypto.createHash('sha1').update(`${assetId}\n${core.stableJson(strokes)}`).digest('hex').slice(0, 8);
  return `${assetId}.marked-${hex}.png`;
}

/**
 * The SVG of a picture with its strokes drawn over it: the picture as a data: URI at its own pixel size (size is { w, h }),
 * then the strokes from core.strokesSvg. Only data: URIs are used, so the drawing loads nothing from outside.
 */
function markedSvg(buf, type, size, strokes) {
  const { w, h } = size;
  const href = `data:${type};base64,${buf.toString('base64')}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`
    + `<image width="${w}" height="${h}" preserveAspectRatio="none" xlink:href="${href}"/>`
    + `${core.strokesSvg(strokes, w, h)}</svg>`;
}

/**
 * Draws an SVG to PNG bytes, waiting for the tool. Returns { png } on success, { missing: true } when no tool is installed,
 * or { error } with the reason. The SVG goes in on stdin: no shell, and the arguments are fixed.
 */
function rasterizeSync(svg) {
  for (const r of MARK_RENDERERS) {
    const res = spawnSync(r.cmd, r.args, { input: svg, timeout: MARK_TIMEOUT_MS, maxBuffer: MARK_MAX_BYTES, windowsHide: true });
    if (res.error && res.error.code === 'ENOENT') continue;
    if (res.error) return { error: `${r.cmd} failed: ${res.error.message}` };
    if (res.status !== 0) return { error: `${r.cmd} exited with ${res.status}: ${String(res.stderr || '').trim().slice(0, 200)}` };
    return { png: res.stdout };
  }
  return { missing: true };
}

/** The same as rasterizeSync, without holding up the server while the tool runs. Gives a promise of the same reply. */
function rasterizeAsync(svg) {
  return new Promise((resolve) => {
    const tryAt = (i) => {
      if (i >= MARK_RENDERERS.length) return resolve({ missing: true });
      const r = MARK_RENDERERS[i];
      const child = execFile(r.cmd, r.args, { timeout: MARK_TIMEOUT_MS, maxBuffer: MARK_MAX_BYTES, encoding: 'buffer', windowsHide: true }, (err, stdout) => {
        if (err && err.code === 'ENOENT') return tryAt(i + 1);
        if (err) return resolve({ error: `${r.cmd} failed: ${err.message.split('\n')[0]}` });
        return resolve({ png: stdout });
      });
      // A tool that quits early closes its input: that is not a reason to crash, the reply already says what went wrong.
      child.stdin.on('error', () => {});
      child.stdin.end(svg);
    };
    tryAt(0);
  });
}

/**
 * Why an export must not run wrappit, or null when it may. In a test run (node's test runner sets NODE_TEST_CONTEXT,
 * NODE_ENV is 'test', or the env has ANVIL_TEST) only a stub may run: ANVIL_WRAPPIT_BIN must be set, must not be the bare
 * name 'wrappit' (that is the real CLI on the PATH), and a file called 'wrappit' must sit under the temp folder or
 * test/fake. Any other name (such as the stub's wrapper in a temp folder) is fine.
 */
function testRefusal(env) {
  const testing = Boolean(process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test' || env.ANVIL_TEST);
  if (!testing) return null;
  const bin = env.ANVIL_WRAPPIT_BIN;
  if (!bin) return REAL_WRAPPIT_REFUSED;
  // Under the temp folder or test/fake, with the separator, so /tmpfoo does not count.
  const full = path.resolve(bin);
  const inStubFolder = [os.tmpdir(), TEST_FAKE_DIR].some((dir) => full === dir || full.startsWith(dir + path.sep));
  if (bin === 'wrappit' || (path.basename(bin) === 'wrappit' && !inStubFolder)) return REAL_WRAPPIT_REFUSED;
  return null;
}

/**
 * Builds the docs module. ctx supplies config (config.home, config.env), bus, store, settings (optional) and pm (set
 * later, read when a digest goes out). opts (for tests): setTimeout, clearTimeout, now, digestQuietMs, digestMaxMs.
 * Returns { routes, list, close, findDoc, hasDoc, docOfToolInput, show, raw }. routes is the same { method, re, fn } shape as the
 * other modules; the rest are for doclinks.js, the PM (pm.js tags its transcript with a doc's id), the show route in server/index.js
 * (show(docRef) puts a doc's tab in front of the owner) and the stream route in server/index.js (raw(docRef, assetId, rangeHeader) gives
 * a picture or video's bytes for a Range request).
 */
function create(ctx, opts = {}) {
  const { config, bus, store } = ctx;
  const env = config.env || process.env;
  const log = (msg) => (typeof ctx.log === 'function' ? ctx.log(msg) : console.log(`[anvil] ${msg}`));
  const root = path.join(config.home, 'docs');
  const seededFile = path.join(root, '.seeded');
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const later = typeof opts.setTimeout === 'function' ? opts.setTimeout : (fn, ms) => setTimeout(fn, ms);
  const cancel = typeof opts.clearTimeout === 'function' ? opts.clearTimeout : (h) => clearTimeout(h);
  const quietMs = opts.digestQuietMs !== undefined ? opts.digestQuietMs : envMs(env.ANVIL_DOCS_DIGEST_MS, DEFAULT_QUIET_MS);
  const maxMs = opts.digestMaxMs !== undefined ? opts.digestMaxMs : DEFAULT_MAX_MS;

  // The saved docs by id, and what the owner has changed that the PM has not heard about yet, by doc id.
  const docs = new Map();
  const pending = new Map(); // id -> { changes: Map, quiet: timer|null, max: timer|null }
  // The flattened copies waiting for their quiet time, by "doc/asset", and the messages already logged (each one once).
  const markTimers = new Map();
  const warned = new Set();

  /** Where one doc is saved. */
  const fileOf = (id) => path.join(root, id, 'doc.json');
  /** The folder of one doc's pictures. */
  const assetsDir = (id) => path.join(root, id, 'assets');

  /**
   * The file of one asset (picture or video) in a doc, as { file, type }, or null when the doc has no such asset. part is
   * '' for the asset itself or '.orig' for its original (<asset>.orig.<ext>, which the asset's own lookup never matches).
   */
  function assetFile(docId, assetId, part = '') {
    if (!core.isAssetId(assetId)) return null;
    for (const type of ASSET_TYPES) {
      const file = path.join(assetsDir(docId), `${assetId}${part}.${EXT[type]}`);
      if (fs.existsSync(file)) return { file, type };
    }
    return null;
  }

  /** Saves one checked picture or video in a doc's folder under a new asset id, and returns the id. Never prunes. */
  function saveAsset(docId, buf, type) {
    fs.mkdirSync(assetsDir(docId), { recursive: true, mode: 0o700 });
    let id;
    do {
      id = core.newAssetId();
    } while (assetFile(docId, id));
    fs.writeFileSync(path.join(assetsDir(docId), `${id}.${EXT[type]}`), buf, { mode: 0o600 });
    return id;
  }

  /** Logs a message the first time only: a missing tool or a failing render is said once, not on every read or save. */
  function warnOnce(key, msg) {
    if (warned.has(key)) return;
    warned.add(key);
    log(msg);
  }

  /** The strokes of each still picture in a doc that shows this asset with markup, one list per picture block. */
  function markedStrokesOf(doc, assetId) {
    const out = [];
    for (const b of doc.blocks) {
      const n = b.node;
      if (n.type !== 'docImage' || n.attrs.asset !== assetId || n.attrs.animated) continue;
      if (Array.isArray(n.attrs.strokes) && n.attrs.strokes.length > 0) out.push(n.attrs.strokes);
    }
    return out;
  }

  /** The ids of the pictures in a doc that have markup. */
  function markedAssetsOf(doc) {
    const ids = doc.blocks
      .filter((b) => b.node.type === 'docImage' && Array.isArray(b.node.attrs.strokes) && b.node.attrs.strokes.length > 0)
      .map((b) => b.node.attrs.asset);
    return [...new Set(ids)];
  }

  /**
   * The pictures whose markup changed between two versions of a doc: an asset whose picture block gained, lost or changed its
   * strokes, or moved to another asset. Only those get their flattened copies made again.
   */
  function markupChanged(before, after) {
    const pictures = (d) => new Map(d.blocks.filter((b) => b.node.type === 'docImage').map((b) => [b.id, b.node]));
    const old = pictures(before);
    const now = pictures(after);
    const out = new Set();
    for (const id of new Set([...old.keys(), ...now.keys()])) {
      const a = old.get(id);
      const b = now.get(id);
      const sa = a && Array.isArray(a.attrs.strokes) ? a.attrs.strokes : [];
      const sb = b && Array.isArray(b.attrs.strokes) ? b.attrs.strokes : [];
      if (sa.length === 0 && sb.length === 0) continue;
      if (a && b && a.attrs.asset === b.attrs.asset && core.stableJson(sa) === core.stableJson(sb)) continue;
      if (a) out.add(a.attrs.asset);
      if (b) out.add(b.attrs.asset);
    }
    return out;
  }

  /**
   * The copies a doc's asset needs, for the one function both triggers use (refreshMarked). made maps each file name the
   * pictures use to its path when it is there (or null while it cannot be made); todo lists the copies still to draw, with
   * the SVG for each. A picture that moves, is not a picture, or cannot be read gets none.
   */
  function markedJobs(docId, assetId) {
    const doc = docs.get(docId);
    const file = assetFile(docId, assetId);
    const made = new Map();
    const todo = [];
    if (!doc || !file) return { made, todo };
    let picture = null;
    for (const strokes of markedStrokesOf(doc, assetId)) {
      const name = markedName(assetId, strokes);
      if (made.has(name)) continue;
      const existing = path.join(assetsDir(docId), name);
      if (fs.existsSync(existing)) {
        made.set(name, existing);
        continue;
      }
      made.set(name, null);
      if (picture === null) picture = stillPicture(file) || false;
      if (picture) todo.push({ name, size: picture.size, svg: markedSvg(picture.buf, picture.type, picture.size, strokes) });
    }
    return { made, todo };
  }

  /** The bytes, type and pixel size of a still picture file, or null when it moves, is not a picture, or cannot be read. */
  function stillPicture(file) {
    if (!PICTURE_TYPES.includes(file.type)) return null;
    let buf;
    try {
      buf = fs.readFileSync(file.file);
    } catch (err) {
      warnOnce(`read:${file.file}`, `docs: could not read ${file.file} for its flattened copy (${err.message})`);
      return null;
    }
    const size = core.imageSize(buf);
    if (!size || core.isAnimated(buf)) return null;
    if (size.w * size.h > MARK_MAX_PIXELS) {
      warnOnce('too-big', `docs: a picture of ${size.w}x${size.h} is too big to draw a flattened copy of (the limit is ${MARK_MAX_PIXELS} pixels)`);
      return null;
    }
    return { buf, type: file.type, size };
  }

  /**
   * Keeps a flattened copy from a render: checks the PNG is the picture's size, writes it beside the asset (under a temporary
   * name, then renamed, so a read never sees half a file), and returns its path. Returns null, and logs once, when the render
   * failed or there is no tool. Nothing is written for a doc that is gone.
   */
  function saveMarked(docId, job, res) {
    if (res.missing) {
      warnOnce('no-renderer', 'docs: no SVG tool found (rsvg-convert, or ImageMagick convert): flattened pictures are off, and doc_read gives no flattened path');
      return null;
    }
    if (res.error) {
      warnOnce(`render:${res.error}`, `docs: could not draw a flattened picture (${res.error})`);
      return null;
    }
    const size = res.png ? core.imageSize(res.png) : null;
    if (core.imageType(res.png || Buffer.alloc(0)) !== 'image/png' || !size || size.w !== job.size.w || size.h !== job.size.h) {
      warnOnce('bad-output', `docs: the SVG tool gave back something that is not a ${job.size.w}x${job.size.h} PNG`);
      return null;
    }
    if (!docs.has(docId)) return null;
    const file = path.join(assetsDir(docId), job.name);
    try {
      fs.writeFileSync(`${file}.tmp`, res.png, { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
      return file;
    } catch (err) {
      warnOnce('write', `docs: could not save a flattened picture (${err.message})`);
      return null;
    }
  }

  /**
   * Deletes the flattened copies of an asset that no picture of its doc uses any more: an old stroke list, or every copy
   * once the strokes are cleared. The original asset file is never one of them.
   */
  function pruneMarked(docId, assetId) {
    const doc = docs.get(docId);
    if (!doc) return;
    const keep = new Set(markedStrokesOf(doc, assetId).map((s) => markedName(assetId, s)));
    const prefix = `${assetId}.marked-`;
    try {
      for (const name of fs.readdirSync(assetsDir(docId))) {
        if (!name.startsWith(prefix) || !name.endsWith('.png') || keep.has(name)) continue;
        fs.rmSync(path.join(assetsDir(docId), name), { force: true });
      }
    } catch (err) {
      warnOnce(`prune:${assetId}`, `docs: could not clear the old flattened pictures of ${assetId} (${err.message})`);
    }
  }

  /**
   * Makes a doc's flattened copies for one asset match its markup, the one function both triggers use. Each picture with
   * markup gets the copy for its current strokes when that file is not there, then the copies no picture uses are deleted.
   * sync true (a PM read) draws them now and returns a Map of file name to path (null for one that could not be made);
   * sync false (a save) draws them one by one in the background and returns a promise of the same Map.
   */
  function refreshMarked(docId, assetId, sync) {
    const { made, todo } = markedJobs(docId, assetId);
    if (sync) {
      for (const job of todo) made.set(job.name, saveMarked(docId, job, rasterizeSync(job.svg)));
      pruneMarked(docId, assetId);
      return made;
    }
    return (async () => {
      for (const job of todo) made.set(job.name, saveMarked(docId, job, await rasterizeAsync(job.svg)));
      pruneMarked(docId, assetId);
      return made;
    })();
  }

  /**
   * Asks for an asset's flattened copies to be made after the quiet time (MARK_DEBOUNCE_MS). A save that comes again for the
   * same doc and asset starts the wait over. The timer is unref'd, so it never holds the process open.
   */
  function scheduleMarked(docId, assetId) {
    const key = `${docId}/${assetId}`;
    clearTimeout(markTimers.get(key));
    const timer = setTimeout(() => {
      markTimers.delete(key);
      refreshMarked(docId, assetId, false).catch((err) => log(`docs: could not update the flattened pictures (${err.message})`));
    }, MARK_DEBOUNCE_MS);
    timer.unref();
    markTimers.set(key, timer);
  }

  /** Reads the saved docs at start. A broken file is skipped and left as it is, so nothing is overwritten. */
  function load() {
    let names = [];
    try {
      names = fs.readdirSync(root);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      return;
    }
    for (const name of names) {
      if (!core.isDocId(name)) continue;
      let doc = null;
      try {
        doc = store.readJson(fileOf(name), null);
      } catch (err) {
        log(`docs: could not read ${fileOf(name)}, skipping it (${err.message})`);
        continue;
      }
      if (doc && doc.id === name && typeof doc.title === 'string' && Array.isArray(doc.blocks)) {
        if (doc.by !== 'owner' && doc.by !== 'pm') doc.by = lastEditor(doc);
        // A doc saved before sub-pages has no parent: it is top-level. A doc saved before projects has no project field,
        // which reads as null (projectOf and the list).
        doc.parent = doc.parent || null;
        docs.set(doc.id, doc);
      }
    }
  }

  /** Who edited a doc last, for a doc file saved before doc.by existed: its last block's editor, else the owner. */
  function lastEditor(doc) {
    const last = doc.blocks[doc.blocks.length - 1];
    return last && (last.by === 'owner' || last.by === 'pm') ? last.by : 'owner';
  }

  /**
   * The summary of one doc, as the list and the app see it. parent is the id of its doc, or null when top-level. project is
   * the project of its top-level doc (see projectOf), or null.
   */
  function summaryOf(doc) {
    return { id: doc.id, title: doc.title, rev: doc.rev, created: doc.created || null, updated: doc.updated, by: doc.by, blocks: doc.blocks.length, parent: doc.parent || null, project: topOf(doc).project || null };
  }

  /** The summaries of all docs, newest first. */
  function list() {
    return [...docs.values()].map(summaryOf).sort((a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : 0));
  }

  /**
   * The doc a route names: its id, its title (case-insensitive), or `_` for the only doc. Several docs with the same
   * title, or `_` with several docs, is a 409 listing them.
   */
  function findDoc(ref) {
    if (ref === '_') {
      if (docs.size === 0) throw fail(404, 'there are no docs yet');
      if (docs.size > 1) throw fail(409, `there is more than one doc; name one: ${listNames()}`);
      return [...docs.values()][0];
    }
    if (docs.has(ref)) return docs.get(ref);
    const want = String(ref).trim().toLowerCase();
    const same = [...docs.values()].filter((d) => d.title.trim().toLowerCase() === want);
    if (same.length === 1) return same[0];
    if (same.length > 1) throw fail(409, `more than one doc is called "${ref}"; use its id: ${same.map(namePart).join(', ')}`);
    throw fail(404, `no doc "${ref}"`);
  }

  /** "Title [id]" for one doc, for messages. */
  function namePart(d) {
    return `"${d.title}" [${d.id}]`;
  }

  /** Every doc as "Title [id]", for messages. */
  function listNames() {
    return [...docs.values()].map(namePart).join(', ');
  }

  /** True when a doc with this exact id is saved. */
  function hasDoc(id) {
    return typeof id === 'string' && docs.has(id);
  }

  /**
   * The doc with this id and every doc under it (its sub-pages at any depth), as saved doc objects, the doc first. The
   * ref is an id only, since a title could name two docs. Gives [] when no doc has that id. The objects are the live
   * ones: a caller reads them and never changes them.
   */
  function subtree(ref) {
    const doc = typeof ref === 'string' ? docs.get(ref) : undefined;
    return doc ? [doc, ...descendantsOf(doc)] : [];
  }

  /**
   * The id of the doc a PM doc tool call is about, from the call's input, for the transcript tag. The rule, in order:
   * input.doc (a title, an id or `_`) names the doc; else input.ref (or input.after) is a block id that exists in exactly
   * one doc, and that doc holds it; else the only doc, when there is one. Returns null when none applies, and the PM
   * then uses the doc of the message it is answering. Never throws.
   */
  function docOfToolInput(input) {
    const b = input && typeof input === 'object' ? input : {};
    if (typeof b.doc === 'string' && b.doc.trim()) {
      try {
        return findDoc(b.doc).id;
      } catch (e) {
        return null;
      }
    }
    const ref = typeof b.ref === 'string' ? b.ref : typeof b.after === 'string' ? b.after : '';
    const block = core.parseRef(ref);
    if (block) {
      const holders = [...docs.values()].filter((d) => d.blocks.some((x) => x.id === block.id));
      if (holders.length === 1) return holders[0].id;
    }
    if (docs.size === 1) return [...docs.values()][0].id;
    return null;
  }

  /** True when the settings let agent events and doc edits reach the PM (pm.autoEvents is not off). */
  function autoEvents() {
    const s = ctx.settings && typeof ctx.settings.get === 'function' ? ctx.settings.get() : null;
    return !(s && s.pm && s.pm.autoEvents === false);
  }

  /** Forgets what is pending for a doc and stops its timers. */
  function dropPending(id) {
    const p = pending.get(id);
    if (!p) return;
    if (p.quiet !== null) cancel(p.quiet);
    if (p.max !== null) cancel(p.max);
    pending.delete(id);
  }

  /**
   * Sends the PM one digest for a doc: the owner's changes since the last one, as one event. Nothing is sent when nothing
   * changed or pm.autoEvents is off.
   */
  function flushDigest(id, reason) {
    const p = pending.get(id);
    if (!p) return;
    dropPending(id);
    if (p.changes.size === 0 || !autoEvents()) return;
    const doc = docs.get(id);
    const title = doc ? doc.title : '';
    const text = core.digestText(title, [...p.changes.values()]);
    try {
      // The doc's id goes with the digest, so the PM's transcript can tag the event and its reply with that doc.
      // The PM that takes it: the project PM of the doc's project when it has one (server/ppm.js pmFor), else the main PM.
      const pm = ctx.ppm ? ctx.ppm.pmFor({ kind: 'doc', docId: id }) : ctx.pm;
      if (pm && typeof pm.injectEvent === 'function') pm.injectEvent(text, id);
    } catch (err) {
      log(`docs: could not send the digest (${err.message})`);
      return;
    }
    log(`docs: sent the PM a digest of ${p.changes.size} change(s) to "${title}" (${reason})`);
  }

  /**
   * Takes in the owner's changes to a doc for the digest. The digest goes out after he has been quiet for the quiet time, and
   * at the latest the max wait after his first unsent change. The PM's own changes never come here.
   */
  function noteOwner(before, after, applied) {
    if (!autoEvents()) return;
    const changes = core.changesOf(before, after, applied);
    if (changes.length === 0) return;
    const id = after.id;
    let p = pending.get(id);
    if (!p) {
      p = { changes: new Map(), quiet: null, max: null };
      pending.set(id, p);
      p.max = later(() => flushDigest(id, 'longest wait'), maxMs);
    }
    core.mergeChanges(p.changes, changes);
    if (p.changes.size === 0) {
      dropPending(id);
      return;
    }
    if (p.quiet !== null) cancel(p.quiet);
    p.quiet = later(() => flushDigest(id, 'quiet'), quietMs);
  }

  /**
   * Applies one batch of ops to a doc, saves it, and tells the bus. Returns { doc, applied }. Nothing is saved or sent
   * when nothing changed. opts.digest false keeps the change out of the PM digest (used for new docs and the PM's own).
   */
  function applyBatch(doc, ops, by, cid, opts = {}) {
    const ts = new Date(now()).toISOString();
    const hasAsset = (a) => {
      const f = assetFile(doc.id, a);
      return f ? f.type : null;
    };
    const { doc: next, applied } = core.applyOps(doc, ops, by, ts, { hasAsset, keepAuthor: opts.keepAuthor === true });
    if (applied.length === 0) return { doc, applied };
    store.writeJson(fileOf(next.id), next);
    docs.set(next.id, next);
    for (const assetId of markupChanged(doc, next)) scheduleMarked(next.id, assetId);
    bus.emit('doc.update', { id: next.id, rev: next.rev, title: next.title, ops: applied, by, cid: cid || null });
    bus.emit('doc.list', { docs: list() });
    if (opts.digest !== false && by === 'owner') noteOwner(doc, next, applied);
    return { doc: next, applied };
  }

  /** The sub-pages directly under a doc. */
  function childrenOf(doc) {
    return [...docs.values()].filter((d) => d.parent === doc.id);
  }

  /**
   * The level a doc sits at, counting from the top: a top-level doc is 1, its sub-page 2, and so on. The walk up stops at
   * a doc it has seen, so a loop in the saved parents cannot hang it.
   */
  function depthOf(doc) {
    const seen = new Set();
    let level = 0;
    let d = doc;
    while (d && !seen.has(d.id)) {
      seen.add(d.id);
      level += 1;
      d = d.parent ? docs.get(d.parent) : null;
    }
    return level;
  }

  /**
   * The top-level doc a doc belongs to: the doc itself when it is top-level. The walk up stops at a doc it has seen, so a loop
   * in the saved parents cannot hang it.
   */
  function topOf(doc) {
    const seen = new Set();
    let d = doc;
    while (d.parent && docs.has(d.parent) && !seen.has(d.id)) {
      seen.add(d.id);
      d = docs.get(d.parent);
    }
    return d;
  }

  /**
   * The levels a doc has below it: 0 for a doc with no sub-pages, 1 for sub-pages with none of their own, and so on. A
   * doc seen again on the way down (a loop in the saved parents) is not counted twice.
   */
  function heightOf(doc) {
    const seen = new Set([doc.id]);
    const down = (d) => {
      let h = 0;
      for (const c of childrenOf(d)) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        h = Math.max(h, 1 + down(c));
      }
      return h;
    };
    return down(doc);
  }

  /**
   * Every doc under this one at any depth: its sub-pages, their sub-pages, and so on, in the order they are found. A doc
   * seen again (a loop in the saved parents) is listed once.
   */
  function descendantsOf(doc) {
    const seen = new Set([doc.id]);
    const out = [];
    const walk = (d) => {
      for (const c of childrenOf(d)) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        out.push(c);
        walk(c);
      }
    };
    walk(doc);
    return out;
  }

  /**
   * The doc a new doc or a moved doc goes under, from a parent given as an id or a title (the same rules as a route's
   * doc). Returns null when no parent is given. Any doc may be the parent, a sub-page too; the level check is the caller's.
   */
  function parentOf(ref) {
    if (ref === undefined || ref === null) return null;
    if (typeof ref !== 'string') throw fail(400, 'parent must be text: a doc id or title');
    if (!ref.trim()) return null;
    return findDoc(ref.trim());
  }

  /**
   * A new doc with one empty paragraph. Body: { title? } (Untitled when missing), and parent? (an id or title of any doc;
   * the new doc is its sub-page). A new doc may not sit deeper than MAX_LEVELS levels.
   */
  function createDoc(b) {
    const title = core.cleanTitle(typeof b.title === 'string' && b.title.trim() ? b.title : 'Untitled');
    const parent = parentOf(b.parent);
    const level = (parent ? depthOf(parent) : 0) + 1;
    if (level > MAX_LEVELS) throw fail(400, `that would be ${level} levels deep; sub-pages go ${MAX_LEVELS} levels at most`);
    const ts = new Date(now()).toISOString();
    const doc = core.newDoc(core.newDocId(), title, 'owner', ts);
    doc.parent = parent ? parent.id : null;
    return applyBatch(doc, [{ op: 'put', node: { type: 'paragraph' } }], 'owner', null, { digest: false }).doc;
  }

  /** Forgets one doc: its pending digest, its place in the docs, and its folder (pictures and export). */
  function removeDoc(id) {
    dropPending(id);
    docs.delete(id);
    fs.rmSync(path.join(root, id), { recursive: true, force: true });
  }

  /**
   * Moves a doc, with all its sub-pages, under another doc or to the top level. Body: { parent? } (an id or title; left
   * out, null or blank means the top level). A doc cannot go under itself or under one of its own sub-pages, and the tree
   * must stay within MAX_LEVELS. Moving to the parent it has now changes nothing. Only the parent changes: the rev,
   * blocks, title and updated stay as they were. Returns the summary of the doc.
   */
  function moveDoc(doc, b) {
    const parent = parentOf(b.parent);
    if (parent && (parent.id === doc.id || descendantsOf(doc).some((d) => d.id === parent.id))) {
      throw fail(400, 'a doc cannot go under itself or under one of its sub-pages');
    }
    const levels = (parent ? depthOf(parent) : 0) + 1 + heightOf(doc);
    if (levels > MAX_LEVELS) {
      const where = parent ? `under "${parent.title}"` : 'to the top level';
      throw fail(400, `moving "${doc.title}" ${where} would make ${levels} levels deep, with its sub-pages; sub-pages go ${MAX_LEVELS} levels at most`);
    }
    const id = parent ? parent.id : null;
    if ((doc.parent || null) === id) return summaryOf(doc);
    // The copy with the new parent is saved before the map changes, so a failed save leaves the doc as it was.
    const next = { ...doc, parent: id };
    store.writeJson(fileOf(next.id), next);
    docs.set(next.id, next);
    bus.emit('doc.list', { docs: list() });
    return summaryOf(next);
  }

  /**
   * The project a doc belongs to: the project of its top-level doc, since a sub-page has none of its own. Null for a doc
   * that is not saved, and for a top-level doc with no project.
   */
  function projectOf(docId) {
    const doc = typeof docId === 'string' ? docs.get(docId) : undefined;
    return doc ? topOf(doc).project || null : null;
  }

  /**
   * Sets or clears the project of a top-level doc (the project whose PM works on it). Body: the doc (id or title) and
   * project: a name, trimmed, where '' or null clears it. A sub-page is a 400, since it takes its project from its top-level
   * doc. Saved the way moveDoc saves its change: only the project changes. Returns the summary of the doc.
   */
  function setProject(ref, project) {
    const doc = findDoc(ref);
    if (topOf(doc) !== doc) throw fail(400, 'only a top-level doc has a project');
    if (project !== null && typeof project !== 'string') throw fail(400, 'project must be text: a project name, or null');
    const name = project === null ? null : project.trim() || null;
    if ((doc.project || null) === name) return summaryOf(doc);
    const next = { ...doc, project: name };
    store.writeJson(fileOf(next.id), next);
    docs.set(next.id, next);
    bus.emit('doc.list', { docs: list() });
    return summaryOf(next);
  }

  /**
   * Removes a doc, its pictures and its export. A doc with sub-pages (at any depth) is a 409 that names them, and nothing
   * is deleted, unless the query says subpages=delete: then all of them are deleted with it. A sub-page is deleted the
   * same way, with its own sub-pages.
   */
  function deleteDoc(doc, query) {
    const subs = descendantsOf(doc);
    if (subs.length > 0 && !(query && query.get('subpages') === 'delete')) {
      const names = subs.map((d) => d.title).join(', ');
      const n = subs.length;
      throw fail(409, `"${doc.title}" has ${n} sub-page${n === 1 ? '' : 's'} (${names}); ${n === 1 ? 'it is' : 'they are'} deleted with it. Say so to delete it.`);
    }
    for (const id of [doc.id, ...subs.map((d) => d.id)]) removeDoc(id);
    bus.emit('doc.list', { docs: list() });
    return { ok: true };
  }

  /** The linked folder of a doc by its id (doclinks.js keeps the links), or null when this doc has no such folder. */
  function linkedFolder(docId, fid) {
    return ctx.doclinks && typeof ctx.doclinks.linkedFolder === 'function' ? ctx.doclinks.linkedFolder(docId, fid) : null;
  }

  /** The name of a folder linked to a doc, or null when this doc has no such folder. */
  function folderLabel(docId, fid) {
    const f = linkedFolder(docId, fid);
    return f ? f.label : null;
  }

  /**
   * A folder block may only name a folder this doc has linked. A put that keeps the folder the block already names is not
   * checked, so a block whose folder was unlinked later can still be moved. Refused with a 400 before anything is saved.
   */
  function checkFolderBlocks(doc, ops) {
    for (const op of Array.isArray(ops) ? ops : []) {
      if (!op || op.op !== 'put' || !op.node || op.node.type !== 'folderLink') continue;
      const fid = op.node.attrs && typeof op.node.attrs === 'object' ? op.node.attrs.folderId : undefined;
      const was = typeof op.id === 'string' ? doc.blocks.find((x) => x.id === op.id) : undefined;
      if (was && was.node.type === 'folderLink' && was.node.attrs.folderId === fid) continue;
      if (!linkedFolder(doc.id, fid)) throw fail(400, 'that folder is not linked to this doc: link it first');
    }
  }

  /** The owner's or the PM's ops on a doc. Body: { ops, by? ('owner' default, or 'pm'), cid? }. */
  function opsRoute(doc, b) {
    const by = b.by === undefined ? 'owner' : normalizeRole(b.by); // an older page may still send the older id
    if (by !== 'owner' && by !== 'pm') throw fail(400, 'by must be owner or pm');
    const cid = typeof b.cid === 'string' && b.cid ? b.cid.slice(0, 64) : null;
    checkFolderBlocks(doc, b.ops);
    const out = applyBatch(doc, b.ops, by, cid);
    return { rev: out.doc.rev, applied: out.applied };
  }

  /**
   * The bytes of a file sent as { type, data (base64) }: the type must be one of types, the data plain base64, and the
   * bytes must be that type (checked by their first bytes). Returns { type, buf }. The size is the caller's to check.
   */
  function bytesOf(b, types) {
    const type = b.type;
    if (!types.includes(type)) throw fail(400, `type must be one of ${types.join(', ')}`);
    if (typeof b.data !== 'string' || !b.data) throw fail(400, 'data is empty');
    if (!BASE64_RE.test(b.data)) throw fail(400, 'data must be plain base64, without a data: prefix');
    const buf = Buffer.from(b.data, 'base64');
    if (core.mediaType(buf) !== type) throw fail(400, `data is not a ${NAME[type]} file`);
    return { type, buf };
  }

  /**
   * A picture for a doc: { type, data (base64) } with the type's magic bytes checked, and the type's limit (5 MB for a PNG
   * or JPEG, 20 MB for a GIF or WebP). A video is not sent this way: it goes to POST .../video as the file itself.
   * Returns { asset, type, bytes }.
   */
  function uploadAsset(doc, b) {
    if (isVideo(b.type)) throw fail(400, 'a video is sent as the file itself: POST /api/docs/<id>/video');
    const { type, buf } = bytesOf(b, PICTURE_TYPES);
    if (buf.length > CAP[type]) throw tooBigFor(type, buf.length);
    const asset = saveAsset(doc.id, buf, type);
    return { asset, type, bytes: buf.length };
  }

  /**
   * A video for a doc, sent as the file itself: the raw bytes, with the Content-Type (video/mp4 or video/webm) given as
   * b.type and the bytes as b.buf. At most 50 MB, and the first bytes must be that type. Returns { asset, type, bytes }.
   */
  function uploadVideo(doc, b) {
    const type = b.type;
    if (!isVideo(type)) throw fail(400, 'Content-Type must be video/mp4 or video/webm');
    const buf = Buffer.isBuffer(b.buf) ? b.buf : Buffer.alloc(0);
    if (buf.length === 0) throw fail(400, 'the video is empty');
    if (buf.length > MAX_VIDEO_BYTES) throw tooBigFor(type, buf.length);
    if (core.mediaType(buf) !== type) throw fail(400, `the bytes are not a ${NAME[type]} file`);
    const asset = saveAsset(doc.id, buf, type);
    return { asset, type, bytes: buf.length };
  }

  /**
   * The full-size original of one picture in a doc, kept beside its display copy as <asset>.orig.<ext>. Body: { type,
   * data (base64) }, a PNG, JPEG, GIF or WebP. It replaces an earlier original, is removed with the doc's folder, and is at
   * most 25 MB. Returns { asset, type, bytes }. Throws 400 for a bad id or body (or a video, which has no original), 404
   * when the doc has no such asset, and 413 for an original over 25 MB.
   */
  function saveOriginal(doc, assetId, b) {
    if (!core.isAssetId(assetId)) throw fail(400, 'bad asset id');
    const f = assetFile(doc.id, assetId);
    if (!f) throw fail(404, 'asset not found');
    if (isVideo(f.type)) throw fail(400, 'a video has no original');
    const { type, buf } = bytesOf(b || {}, PICTURE_TYPES);
    if (buf.length > MAX_ORIGINAL_BYTES) throw fail(413, `original is ${mb(buf.length)}; the limit is 25 MB`);
    for (const t of PICTURE_TYPES) fs.rmSync(path.join(assetsDir(doc.id), `${assetId}.orig.${EXT[t]}`), { force: true });
    fs.writeFileSync(path.join(assetsDir(doc.id), `${assetId}.orig.${EXT[type]}`), buf, { mode: 0o600 });
    return { asset: assetId, type, bytes: buf.length };
  }

  /**
   * One picture of a doc as base64: { asset, type, data }. size 'original' gives the original instead, and 404 when none
   * was stored (there is no fallback to the picture). Any other size, or none, gives the picture. A video is 415: it is
   * read with the raw route, which streams it.
   */
  function getAsset(doc, assetId, size) {
    if (!core.isAssetId(assetId)) throw fail(400, 'bad asset id');
    const original = size === 'original';
    const f = assetFile(doc.id, assetId, original ? '.orig' : '');
    if (!f) throw fail(404, original ? 'original not found' : 'asset not found');
    if (isVideo(f.type)) throw fail(415, 'video: use the /raw route');
    return { asset: assetId, type: f.type, data: fs.readFileSync(f.file).toString('base64') };
  }

  /**
   * One asset (a picture or a video) of a doc as a stream answer for the raw route: { status, headers, path, start, end },
   * with the range the request asked for (see rawAnswer). 404 when the doc has no such asset.
   */
  function rawAsset(doc, assetId, rangeHeader) {
    if (!core.isAssetId(assetId)) throw fail(400, 'bad asset id');
    const f = assetFile(doc.id, assetId);
    if (!f) throw fail(404, 'asset not found');
    return rawAnswer(f.file, fs.statSync(f.file).size, f.type, rangeHeader);
  }

  /** The error for a section name that is not in the doc, listing the sections that are. */
  function noSection(doc, name) {
    const heads = core.headingsOf(doc.blocks);
    if (heads.length === 0) return fail(404, `no section "${name}" (this doc has no sections yet)`);
    return fail(404, `no section "${name}". Sections: ${heads.map((h) => h.text || '(untitled)').join(', ')}`);
  }

  /**
   * The PM adds a block to the end of a section (or after a ref, or in a new section). A bullet, numbered or task block
   * right after a list of the same kind joins that list as a new item. Body: { section, kind, text, after?, create_section? }.
   */
  function addBlock(doc, b) {
    const type = core.KIND_TYPE[b.kind];
    if (!type) throw fail(400, `kind must be one of ${Object.keys(core.KIND_TYPE).join(', ')}`);
    if (typeof b.text !== 'string') throw fail(400, 'text must be text');
    const text = b.text.trim();
    if (text.length > MAX_PM_TEXT) throw fail(400, `text is longer than ${MAX_PM_TEXT} characters`);
    const blocks = doc.blocks;
    const ops = [];
    let prev = null; // the block the new one goes after; null with appendEnd false means the very start
    let appendEnd = false;
    if (b.after !== undefined && b.after !== null) {
      prev = core.resolveRef(blocks, b.after).block;
    } else {
      const name = typeof b.section === 'string' ? b.section.trim() : '';
      if (!name) throw fail(400, 'section is required: the heading text, or give after');
      const found = core.findSection(blocks, name);
      if (found) {
        prev = blocks[core.sectionEnd(blocks, found.index) - 1];
      } else if (b.create_section === true) {
        appendEnd = true;
        ops.push({ op: 'put', node: core.buildNode('heading', name, { level: 2 }) });
      } else {
        throw noSection(doc, name);
      }
    }
    let ref = null;
    if (!appendEnd && prev && core.LIST_TYPES.includes(type) && prev.node.type === type) {
      const node = core.joinItem(prev.node, core.itemNode(b.kind, text));
      ops.push({ op: 'put', id: prev.id, node });
      ref = `${prev.id}.${core.itemsOf(node).length}`;
    } else if (appendEnd) {
      ops.push({ op: 'put', node: core.buildNode(b.kind, text, { level: 3 }) });
    } else {
      ops.push({ op: 'put', node: core.buildNode(b.kind, text, { level: 3 }), after: prev ? prev.id : null });
    }
    const out = applyBatch(doc, ops, 'pm', null, { digest: false });
    const last = out.applied[out.applied.length - 1];
    if (ref === null) ref = core.LIST_TYPES.includes(type) ? `${last.id}.1` : last.id;
    return { ref, doc: out.doc };
  }

  /**
   * Changes the text of a block (or of one list item) and/or its tick. text replaces the plain text and drops its marks.
   * Body: { ref, text?, done? }.
   */
  function updateBlock(doc, b) {
    const hasText = b.text !== undefined;
    const hasDone = b.done !== undefined;
    if (!hasText && !hasDone) throw fail(400, 'give text, done or both');
    if (hasText && typeof b.text !== 'string') throw fail(400, 'text must be text');
    if (hasDone && typeof b.done !== 'boolean') throw fail(400, 'done must be true or false');
    const r = core.resolveRef(doc.blocks, b.ref);
    const { id, node } = r.block;
    const text = hasText ? b.text.trim() : '';
    if (hasText && text.length > MAX_PM_TEXT) throw fail(400, `text is longer than ${MAX_PM_TEXT} characters`);
    let next = node;
    let ref = id;
    if (core.LIST_TYPES.includes(node.type)) {
      const n = core.itemsOf(node).length;
      let k = r.item;
      if (k === null) {
        if (n !== 1) throw fail(400, `${id} is a list of ${n} items; use ${id}.1 to ${id}.${n}`);
        k = 1;
      }
      let item = core.itemsOf(node)[k - 1];
      if (hasDone) {
        if (node.type !== 'taskList') throw fail(400, 'done only works on a task item');
        item = { ...item, attrs: { ...(item.attrs || {}), checked: b.done } };
      }
      if (hasText) item = core.withText(item, text);
      next = core.withItem(node, k, item);
      ref = `${id}.${k}`;
    } else {
      if (hasDone) throw fail(400, 'done only works on a task item');
      if (hasText) next = core.withText(node, text);
    }
    applyBatch(doc, [{ op: 'put', id, node: next }], 'pm', null, { digest: false });
    return { ref };
  }

  /** Ticks (or unticks, with done false) a task item. A one-item task list takes its plain ref. Body: { ref, done? }. */
  function tick(doc, b) {
    const done = b.done === undefined ? true : b.done;
    if (typeof done !== 'boolean') throw fail(400, 'done must be true or false');
    const r = core.resolveRef(doc.blocks, b.ref);
    const { id, node } = r.block;
    if (node.type !== 'taskList') throw fail(400, `${b.ref} is not a task item; only task lists can be ticked`);
    const n = core.itemsOf(node).length;
    let k = r.item;
    if (k === null) {
      if (n !== 1) throw fail(400, `${id} is a task list of ${n} items; use ${id}.1 to ${id}.${n}`);
      k = 1;
    }
    const item = core.itemsOf(node)[k - 1];
    if (!!(item.attrs && item.attrs.checked) !== done) {
      const newItem = { ...item, attrs: { ...(item.attrs || {}), checked: done } };
      applyBatch(doc, [{ op: 'put', id, node: core.withItem(node, k, newItem) }], 'pm', null, { digest: false });
    }
    return { ref: `${id}.${k}`, done };
  }

  /**
   * Removes one whole block (a paragraph, heading, list, table or picture) from the doc. Body: { ref }, a block id such as
   * b7. A list item (b7.2) is not a block of its own, so it is a 400; an unknown block is a 404, as the other ref routes.
   */
  function removeBlock(doc, b) {
    const r = core.resolveRef(doc.blocks, b.ref);
    if (r.item !== null) throw fail(400, `remove a whole block: use ${r.id}, not ${b.ref}`);
    const out = applyBatch(doc, [{ op: 'del', id: r.id }], 'pm', null, { digest: false });
    return { ref: r.id, doc: out.doc };
  }

  /**
   * The PM adds a comment on words, or replies to one. A new comment: text, and optionally ref (the block, or a list item,
   * the words are in) and quote (the exact words inside it; with no quote the first word). Without a ref it is on no words.
   * A reply: reply_to (the comment's ref, e.g. c3, or its reply ref c3.r1), and text; it takes no ref or quote.
   * A picture or video is a ref too: its comment is on the whole picture, or on a pin at x and y (each 0 to 1, both or
   * neither), and it takes no quote. Body: { text, ref?, quote?, reply_to?, x?, y? }. Returns { ref (the comment, or the
   * reply as c3.r2), on (the words, or null), pin (the pin's number on its picture, or null), doc }.
   */
  function pmComment(doc, b) {
    const text = typeof b.text === 'string' ? b.text.trim() : '';
    const hasReplyTo = typeof b.reply_to === 'string' && b.reply_to.trim() !== '';
    if (hasReplyTo) {
      if (b.ref !== undefined || b.quote !== undefined) throw fail(400, 'reply_to is for a reply: leave out ref and quote');
      if (!text) throw fail(400, 'a reply needs text');
      const cid = b.reply_to.trim().replace(/\.r\d+$/, '');
      if (!doc.comments[cid]) throw fail(404, `no comment ${cid}`);
      const out = applyBatch(doc, [{ op: 'reply', id: cid, text }], 'pm', null, { digest: false });
      return { ref: `${cid}.r${core.repliesOf(out.doc.comments[cid]).length}`, on: null, doc: out.doc };
    }
    if (!text) throw fail(400, 'a comment needs text');
    const cid = core.newCommentId();
    const hasRef = b.ref !== undefined && b.ref !== null && b.ref !== '';
    const hasQuote = b.quote !== undefined && b.quote !== null && b.quote !== '';
    const hasPin = (b.x !== undefined && b.x !== null) || (b.y !== undefined && b.y !== null);
    // A picture or video has no words: its comment is on the whole picture, or on a point (x and y, 0 to 1) in it.
    const picture = hasRef ? core.resolveRef(doc.blocks, b.ref) : null;
    if (picture && core.isPicture(picture.block.node)) {
      const r = picture;
      if (hasQuote) {
        throw fail(400, `${b.ref} is a picture or video, which has no words: leave out quote, and give x and y (0 to 1) for a pin on it, or neither for the whole picture`);
      }
      const anchor = { block: r.id };
      if (hasPin) {
        anchor.x = b.x;
        anchor.y = b.y;
      }
      const out = applyBatch(doc, [{ op: 'comment', id: cid, text, anchor }], 'pm', null, { digest: false, keepAuthor: true });
      return { ref: cid, on: null, picture: true, pin: core.pinNumber(out.doc, cid), doc: out.doc };
    }
    if (hasPin) throw fail(400, 'x and y place a comment on a picture or video: give its ref and leave out quote, or leave x and y out');
    const ops = [];
    let on = null;
    if (hasRef) {
      const quote = typeof b.quote === 'string' ? b.quote : '';
      const r = core.resolveRef(doc.blocks, b.ref);
      const target = r.item !== null ? core.itemsOf(r.block.node)[r.item - 1] : r.block.node;
      const marked = core.markWords(target, cid, quote);
      if (!marked) {
        throw fail(400, quote
          ? `the words "${quote}" are not in ${b.ref}: quote the exact words that doc_read shows`
          : `${b.ref} has no words to put a comment on`);
      }
      on = marked.on;
      const node = r.item !== null ? core.withItem(r.block.node, r.item, marked.node) : marked.node;
      ops.push({ op: 'put', id: r.id, node });
    } else if (b.quote !== undefined && b.quote !== null && b.quote !== '') {
      throw fail(400, 'quote needs ref: the block the words are in');
    }
    ops.push({ op: 'comment', id: cid, text });
    const out = applyBatch(doc, ops, 'pm', null, { digest: false, keepAuthor: true });
    return { ref: cid, on, pin: null, doc: out.doc };
  }

  /**
   * Puts one approved guest note into a doc, as a normal the owner edit: the same applyBatch, digest and rules as the owner's own changes
   * (server/guest.js calls this when the owner approves a note). Body: { blockId,
   * quote, text, guest, as }. as 'comment' makes a doc comment with the text "<guest> (guest): <text>": anchored on the
   * quoted words when the block is still there and the words are found, else unanchored. as 'block' adds a paragraph with
   * the same text after the block, or at the end when the block is gone. Returns { ref, anchored, doc }, where ref is the
   * new comment or block id. Throws 404 when the doc is gone and 400 for a bad `as`; a failed save throws and changes nothing.
   */
  function applyGuestNote(docId, b) {
    const doc = docs.get(docId);
    if (!doc) throw fail(404, 'that doc is gone');
    if (b.as !== 'comment' && b.as !== 'block') throw fail(400, 'as must be comment or block');
    const text = `${b.guest} (guest): ${b.text}`;
    const block = typeof b.blockId === 'string' ? doc.blocks.find((x) => x.id === b.blockId) : undefined;
    if (b.as === 'block') {
      // An op with no after goes to the end of the doc, so a block that is gone gives the same result.
      const op = { op: 'put', node: core.buildNode('paragraph', text) };
      if (block) op.after = block.id;
      const out = applyBatch(doc, [op], 'owner', null);
      return { ref: out.applied[out.applied.length - 1].id, anchored: false, doc: out.doc };
    }
    const cid = core.newCommentId();
    const ops = [];
    let anchored = false;
    if (block && b.quote) {
      const marked = core.markWords(block.node, cid, b.quote);
      if (marked) {
        ops.push({ op: 'put', id: block.id, node: marked.node });
        anchored = true;
      }
    }
    ops.push({ op: 'comment', id: cid, text });
    const out = applyBatch(doc, ops, 'owner', null);
    return { ref: cid, anchored, doc: out.doc };
  }

  /**
   * A picture or video file on disk, checked: an absolute path to a PNG, JPEG, GIF, WebP, MP4 or WebM file, within the
   * limit of its type (the largest file is 50 MB). Returns { buf, type, w, h, animated }; w and h are only for a picture.
   */
  function readMedia(file) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw fail(400, 'path must be an absolute path');
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw fail(404, 'no such file');
      throw e;
    }
    if (!stat.isFile()) throw fail(400, 'path is not a regular file');
    if (stat.size > MAX_VIDEO_BYTES) throw fail(413, `file is ${mb(stat.size)}; the largest file is 50 MB`);
    const buf = fs.readFileSync(file);
    const type = core.mediaType(buf);
    if (!ASSET_TYPES.includes(type)) throw fail(400, 'not a PNG, JPEG, GIF, WebP, MP4 or WebM file');
    if (buf.length > CAP[type]) throw tooBigFor(type, buf.length);
    if (isVideo(type)) return { buf, type, animated: false };
    const size = core.imageSize(buf);
    if (!size) throw fail(400, 'could not read the picture size');
    return { buf, type, w: size.w, h: size.h, animated: core.isAnimated(buf) };
  }

  /**
   * A picture or a video from disk, after a block or at the end of a section. A picture is an image block (with a caption
   * paragraph under it when there is a caption; a GIF or WebP that moves is marked animated). A video is a video block, with
   * the caption on it. only 'video' (the add_video route) refuses anything that is not an MP4 or WebM. Body: { path, section?,
   * after?, caption? }: after is a block ref (b7) that the media goes right after, and wins over section when both are
   * given; without it the media goes at the end of the section. One of the two is required.
   * Returns { ref, asset, kind } where kind is 'image' or 'video'.
   */
  function addMedia(doc, b, only) {
    const caption = typeof b.caption === 'string' ? b.caption.trim() : '';
    if (caption.length > MAX_PM_TEXT) throw fail(400, `caption is longer than ${MAX_PM_TEXT} characters`);
    let prev = null;
    if (b.after !== undefined && b.after !== null && b.after !== '') {
      prev = core.resolveRef(doc.blocks, b.after).block.id;
    } else {
      const name = typeof b.section === 'string' ? b.section.trim() : '';
      if (!name) throw fail(400, 'section or after is required: the heading text, or a block ref such as b7');
      const found = core.findSection(doc.blocks, name);
      if (!found) throw noSection(doc, name);
      prev = doc.blocks[core.sectionEnd(doc.blocks, found.index) - 1].id;
    }
    const media = readMedia(b.path);
    if (only === 'video' && !isVideo(media.type)) throw fail(400, 'add_video takes an MP4 or WebM file: use add_image for a picture');
    const asset = saveAsset(doc.id, media.buf, media.type);
    if (isVideo(media.type)) {
      const [vidId] = core.freeIds(doc, 1);
      const node = { type: 'video', attrs: { asset, caption, autoplay: false } };
      applyBatch(doc, [{ op: 'put', id: vidId, node, after: prev }], 'pm', null, { digest: false });
      return { ref: vidId, asset, kind: 'video' };
    }
    const [imgId, capId] = core.freeIds(doc, 2);
    const attrs = { asset, w: media.w, h: media.h, alt: caption, strokes: [] };
    if (media.animated) attrs.animated = true;
    const ops = [{ op: 'put', id: imgId, node: { type: 'docImage', attrs }, after: prev }];
    if (caption) ops.push({ op: 'put', id: capId, node: core.buildNode('paragraph', caption), after: imgId });
    applyBatch(doc, ops, 'pm', null, { digest: false });
    return { ref: imgId, asset, kind: 'image' };
  }

  /** A picture or video from disk, after a block or at the end of a section (see addMedia). Body: { path, section?, after?, caption? }. */
  function addImage(doc, b) {
    return addMedia(doc, b, null);
  }

  /** A video from disk, after a block or at the end of a section: MP4 or WebM only (see addMedia). Same body as addImage. */
  function addVideo(doc, b) {
    return addMedia(doc, b, 'video');
  }

  /**
   * The doc as the PM reads it: { text }. Each picture with markup gets its flattened copy first (made now when it is not
   * there), so the text can give its path: a PM read is right even when the save's wait has not run yet.
   */
  function readForPm(doc) {
    const marked = new Map();
    for (const assetId of markedAssetsOf(doc)) {
      for (const [name, file] of refreshMarked(doc.id, assetId, true)) marked.set(name, file);
    }
    return {
      text: core.renderDoc(doc, {
        assetPath: (a) => (assetFile(doc.id, a) || { file: null }).file,
        markedPath: (a, strokes) => marked.get(markedName(a, strokes)) || null,
        folderLabel: (fid) => folderLabel(doc.id, fid),
      }),
    };
  }

  /**
   * Publishes the doc as a standalone page with `wrappit page publish -name <name> <folder>`, where the name is unique to
   * the doc (core.exportPageName). The page is written first, so it is kept even when wrappit fails or is missing (then
   * published is false and message says why). Body: { name? } is the page's title in the HTML.
   */
  function exportDoc(doc, b) {
    const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim() : doc.title;
    const opts = { title: name, folderLabel: (fid) => folderLabel(doc.id, fid) };
    // The page with the videos in `inlined` embedded, and every other video left out as a line that says so.
    const page = (inlined) => core.toHtml(doc, (assetId) => {
      const f = assetFile(doc.id, assetId);
      if (!f) return null;
      if (isVideo(f.type) && !inlined.has(assetId)) return null;
      return { type: f.type, buffer: fs.readFileSync(f.file) };
    }, opts);
    // A video is embedded only when it fits in what the page has left under its limit, in the order the blocks come. The
    // pictures are always there; a page that is still too big after that is a 413 as before.
    let html = page(new Set());
    let room = MAX_EXPORT_BYTES - Buffer.byteLength(html);
    const inlined = new Set();
    for (const block of doc.blocks) {
      if (block.node.type !== 'video') continue;
      const id = block.node.attrs.asset;
      const f = assetFile(doc.id, id);
      if (inlined.has(id) || !f || !isVideo(f.type)) continue;
      const cost = Math.ceil(fs.statSync(f.file).size / 3) * 4 + VIDEO_TAG_BYTES + Buffer.byteLength(block.node.attrs.caption || '') * 6;
      if (cost <= room) {
        inlined.add(id);
        room -= cost;
      }
    }
    if (inlined.size > 0) html = page(inlined);
    const bytes = Buffer.byteLength(html);
    if (bytes > MAX_EXPORT_BYTES) {
      throw fail(413, `the page is ${mb(bytes)}; the limit is ${mb(MAX_EXPORT_BYTES)}, so nothing was published`);
    }
    const dir = path.join(root, doc.id, 'export');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'index.html');
    fs.writeFileSync(file, html);
    // A test run never starts the real wrappit: the page is kept, and the reply says why it was not published.
    const refused = testRefusal(env);
    if (refused) return Promise.resolve({ file, published: false, message: refused });
    const bin = env.ANVIL_WRAPPIT_BIN || 'wrappit';
    const pageName = core.exportPageName(doc);
    return new Promise((resolve) => {
      // Run from the doc's own folder, so wrappit keeps its state there and not in the folder being published.
      const how = require('./programs').command([bin, 'page', 'publish', '-name', pageName, dir], { direct: true });
      execFile(how.file, how.args, { ...how.options, windowsHide: true, cwd: path.join(root, doc.id), timeout: PUBLISH_MS, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        const said = String(stdout || '').trim();
        if (err) {
          let message = String(stderr || '').trim() || err.message;
          if (err.killed) message = `wrappit did not finish within ${PUBLISH_MS / 1000} seconds`;
          resolve({ file, published: false, message });
          return;
        }
        const url = /https?:\/\/[^\s"'<>]+/.exec(said);
        const out = { file, published: true, message: said || 'Published.' };
        if (url) out.url = url[0];
        resolve(out);
      });
    });
  }

  /**
   * Puts a doc in front of the owner (POST /api/docs/<ref>/show, see server/index.js). The top-level doc gets its tab in the saved
   * list, or keeps it: a sub-page sets the tab's page to itself, and a top-level doc clears the page so the tab shows Main.
   * Then every screen is told to bring the tab forward (a focus event with docId and page). Returns { ok, docId, page, title },
   * where title is the doc's own (a sub-page's name for a sub-page). A doc that is not there is refused as the other routes refuse it.
   */
  function show(ref) {
    const doc = findDoc(ref);
    const top = topOf(doc);
    const page = doc.id === top.id ? null : doc.id;
    const tabs = ctx.tabs.get() || [];
    const tab = { kind: 'doc', id: top.id };
    if (page) tab.page = page;
    const at = tabs.findIndex((t) => t.kind === 'doc' && t.id === top.id);
    if (at === -1) tabs.push(tab);
    else tabs[at] = tab;
    ctx.tabs.set(tabs);
    bus.emit('focus', { docId: top.id, page });
    return { ok: true, docId: top.id, page, title: doc.title };
  }

  /**
   * The folders a markdown file may be read from: ANVIL_MD_IMPORT_ROOTS (separated like PATH; the home folder when it is not
   * set). Gives { lexical, real }: each as written (resolved), and each as its real path (a folder that is not there holds
   * nothing, so it is left out of real).
   */
  function importRoots() {
    const value = env.ANVIL_MD_IMPORT_ROOTS === undefined ? MD_DEFAULT_ROOTS : env.ANVIL_MD_IMPORT_ROOTS;
    const lexical = String(value).split(path.delimiter).filter(Boolean).map((dir) => path.resolve(dir));
    const real = [];
    for (const dir of lexical) {
      try {
        real.push(fs.realpathSync(dir));
      } catch {
        // A folder that is not there holds no file to read.
      }
    }
    return { lexical, real };
  }

  /**
   * A markdown file a route names, read as text: { real, dir, text, roots }. The path must be absolute and end .md or
   * .markdown; it must sit inside an allowed root, and its real path (after any symlinks) must too, so a link out of the
   * roots is a 403. Not there is a 404, a folder or other non-file a 400, and over 1,000,000 bytes a 413 (checked before
   * the read and again after it).
   */
  function markdownFile(p) {
    if (typeof p !== 'string' || !path.isAbsolute(p)) throw fail(400, 'path must be an absolute path to a .md file');
    if (!MD_EXT_RE.test(p)) throw fail(400, `${p} must end .md or .markdown`);
    const roots = importRoots();
    const lexical = path.resolve(p);
    if (!within(lexical, [...roots.lexical, ...roots.real])) {
      throw fail(403, `${p} is outside the folders Anvil may read from (${roots.lexical.join(', ')})`);
    }
    let real;
    try {
      real = fs.realpathSync(lexical);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw fail(404, `no such file: ${p}`);
      throw err;
    }
    if (!within(real, roots.real)) throw fail(403, `${p} leads to a file outside the folders Anvil may read from`);
    const tooBig = (bytes) => fail(413, `${p} is ${bytes.toLocaleString('en-US')} bytes; the limit is ${MD_MAX_BYTES.toLocaleString('en-US')} bytes`);
    const before = fs.statSync(real);
    if (!before.isFile()) throw fail(400, `${p} is not a regular file`);
    if (before.size > MD_MAX_BYTES) throw tooBig(before.size);
    const fd = fs.openSync(real, 'r');
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw fail(400, `${p} is not a regular file`);
      if (st.size > MD_MAX_BYTES) throw tooBig(st.size);
      const buf = fs.readFileSync(fd);
      if (buf.length > MD_MAX_BYTES) throw tooBig(buf.length);
      return { real, dir: path.dirname(real), text: buf.toString('utf8'), roots };
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * A picture a markdown file names, for the import: { media } (from readMedia, as addImage reads one), or { warning } when it
   * is skipped. The src is resolved from the file's folder (dir, its real path), and must end inside an allowed root.
   */
  function markdownPicture(dir, src, roots) {
    let decoded = src;
    try {
      decoded = decodeURIComponent(src);
    } catch {
      // A name with a stray % is read as written.
    }
    let real;
    try {
      real = fs.realpathSync(path.resolve(dir, decoded));
    } catch {
      return { warning: `picture ${src} was skipped: no such file` };
    }
    if (!within(real, roots.real)) return { warning: `picture ${src} was skipped: it is outside the folders Anvil may read from` };
    try {
      return { media: readMedia(real) };
    } catch (err) {
      return { warning: `picture ${src} was skipped: ${err.message}` };
    }
  }

  /**
   * The parent of a new import: required, an id or a title (parentOf's rules). A parent that is not there is a 400, the
   * import's own error, not a 404.
   */
  function importParent(ref) {
    if (ref === undefined || ref === null || (typeof ref === 'string' && !ref.trim())) {
      throw fail(400, 'parent is required: the id or title of the doc to make the sub-page of');
    }
    try {
      return parentOf(ref);
    } catch (err) {
      if (err.status === 404) throw fail(400, `no doc ${JSON.stringify(String(ref))} to make the sub-page of`);
      throw err;
    }
  }

  /**
   * The doc nodes for one converted block (see server/mdimport.js). file is the markdown file read (its dir and roots), and
   * state holds { stats.cut, warnings, saved }: a picture or video is saved to the doc's folder and kept in state.saved, so
   * a failed import can remove it. A picture that cannot be used gives its caption as a paragraph (when it has one) and a
   * warning. Text over MAX_PM_TEXT is cut and counted in state.stats.cut.
   */
  function markdownNodes(blk, docId, file, state) {
    const cut = (s) => {
      if (s.length <= MAX_PM_TEXT) return s;
      state.stats.cut += 1;
      return s.slice(0, MAX_PM_TEXT);
    };
    switch (blk.kind) {
      case 'heading':
        return [core.buildNode('heading', cut(blk.text), { level: blk.level })];
      case 'paragraph':
        return [core.buildNode('paragraph', cut(blk.text))];
      case 'quote':
        return [core.buildNode('quote', cut(blk.text))];
      case 'rule':
        return [{ type: 'horizontalRule' }];
      case 'code':
        return [blk.text ? { type: 'codeBlock', content: [{ type: 'text', text: cut(blk.text) }] } : { type: 'codeBlock' }];
      case 'bullet':
      case 'numbered':
      case 'task': {
        // One list node per run of up to MD_LIST_ITEMS items, so a long list stays within the doc's node limit.
        const out = [];
        for (let k = 0; k < blk.items.length; k += MD_LIST_ITEMS) {
          const content = blk.items.slice(k, k + MD_LIST_ITEMS).map((it) => {
            const item = core.itemNode(blk.kind, cut(it.text));
            if (blk.kind === 'task' && it.done) item.attrs = { checked: true };
            return item;
          });
          out.push({ type: core.KIND_TYPE[blk.kind], content });
        }
        return out;
      }
      case 'image': {
        const got = markdownPicture(file.dir, blk.src, file.roots);
        if (got.warning) {
          state.warnings.push(got.warning);
          return blk.alt ? [core.buildNode('paragraph', cut(blk.alt))] : [];
        }
        const { media } = got;
        const asset = saveAsset(docId, media.buf, media.type);
        state.saved.push({ docId, asset });
        if (isVideo(media.type)) return [{ type: 'video', attrs: { asset, caption: cut(blk.alt), autoplay: false } }];
        // The same block addMedia makes: alt is the caption (kept to the doc's limit), and the caption is a paragraph under it.
        const attrs = { asset, w: media.w, h: media.h, alt: blk.alt.slice(0, MD_ALT_MAX), strokes: [] };
        if (media.animated) attrs.animated = true;
        const out = [{ type: 'docImage', attrs }];
        if (blk.alt) out.push(core.buildNode('paragraph', cut(blk.alt)));
        return out;
      }
      default:
        throw fail(400, `unknown block kind ${JSON.stringify(blk.kind)}`);
    }
  }

  /** Removes the pictures one import saved (a new doc's whole folder, for a new doc). Used when the import fails. */
  function undoImport(newId, saved, replacing) {
    if (!replacing) {
      fs.rmSync(path.join(root, newId), { recursive: true, force: true });
      return;
    }
    for (const s of saved) {
      for (const type of ASSET_TYPES) fs.rmSync(path.join(assetsDir(s.docId), `${s.asset}.${EXT[type]}`), { force: true });
    }
  }

  /**
   * Loads a markdown file into a doc (POST /api/docs/import_markdown). Body: { path, parent?, title?, replace_doc? }.
   * Without replace_doc, the file becomes a new sub-page of parent (required; an id or title). With replace_doc (a doc's id or
   * title), that doc's blocks are replaced by the file's: the doc keeps its id, parent and revision history (each batch
   * is a revision, as any edit), and its title changes only when a title was given or the file has a # heading. The
   * comments placed on words or pictures of the replaced blocks are removed with them (a comment with no place stays).
   * Every new block is the PM's. The whole file is checked before anything is saved, so a failed import leaves nothing
   * behind; a picture that cannot be used is skipped with a warning. Returns { id, title, blocks, warnings, replaced }.
   */
  function importMarkdown(b) {
    const file = markdownFile(b.path);
    const conv = mdimport.convert(file.text);
    // The reader's own warnings (a web picture) come first; the import adds its own as it goes.
    const warnings = [...conv.warnings];
    if (b.title !== undefined && b.title !== null && typeof b.title !== 'string') throw fail(400, 'title must be text');
    if (b.replace_doc !== undefined && b.replace_doc !== null && typeof b.replace_doc !== 'string') {
      throw fail(400, 'replace_doc must be the doc id or title');
    }
    const replacing = typeof b.replace_doc === 'string' && b.replace_doc.trim() !== '';
    if (conv.blocks.length > MD_MAX_BLOCKS) {
      throw fail(400, `the file makes ${conv.blocks.length} blocks; one import takes at most ${MD_MAX_BLOCKS}`);
    }
    const ts = new Date(now()).toISOString();
    let target = null;
    let parent = null;
    if (replacing) {
      target = findDoc(b.replace_doc.trim());
      // The parent, when given, is checked but the doc does not move.
      if (typeof b.parent === 'string' && b.parent.trim()) importParent(b.parent);
    } else {
      parent = importParent(b.parent);
      const level = depthOf(parent) + 1;
      if (level > MAX_LEVELS) throw fail(400, `that would be ${level} levels deep; sub-pages go ${MAX_LEVELS} levels at most`);
    }
    const fromArg = typeof b.title === 'string' && b.title.trim() ? cutTitle(b.title.trim(), warnings) : null;
    const fromFile = conv.title ? cutTitle(conv.title, warnings) : null;
    let title = fromArg || fromFile;
    if (!replacing) {
      const base = path.basename(String(b.path)).replace(MD_EXT_RE, '').trim();
      title = title || cutTitle(base || 'Untitled', warnings);
    }
    const newId = replacing ? null : core.newDocId();
    const docId = replacing ? target.id : newId;
    // The import's own state (see markdownNodes): the text cut so far, the warnings, and the pictures saved (removed if it fails).
    const state = { stats: { cut: 0 }, warnings, saved: [] };
    let committed = false;
    try {
      const nodes = [];
      for (const blk of conv.blocks) nodes.push(...markdownNodes(blk, docId, file, state));
      if (!replacing && nodes.length === 0) throw fail(400, 'nothing to import: the file has no text or pictures that can be used');
      const ops = [];
      if (replacing) {
        // A comment with a place in the replaced text (words or a picture) is removed with it; a comment with no place stays.
        for (const cid of Object.keys(target.comments || {})) {
          if (target.comments[cid].anchor || core.anchorIndex(target.blocks, cid) >= 0) ops.push({ op: 'uncomment', id: cid });
        }
        for (const old of target.blocks) ops.push({ op: 'del', id: old.id });
        if (title) ops.push({ op: 'title', title });
      }
      for (const node of nodes) ops.push({ op: 'put', node });
      const chunks = [];
      for (let k = 0; k < ops.length; k += MD_CHUNK_OPS) chunks.push(ops.slice(k, k + MD_CHUNK_OPS));
      const hasAsset = (a) => {
        const f = assetFile(docId, a);
        return f ? f.type : null;
      };
      // Dry run on copies: every chunk must apply, so the real batches below cannot fail half way.
      let check = replacing ? target : core.newDoc(newId, title, 'pm', ts);
      if (!replacing) check.parent = parent.id;
      for (const chunk of chunks) check = core.applyOps(check, chunk, 'pm', ts, { hasAsset }).doc;
      committed = true;
      let out = replacing ? target : core.newDoc(newId, title, 'pm', ts);
      if (!replacing) out.parent = parent.id;
      for (const chunk of chunks) out = applyBatch(out, chunk, 'pm', null, { digest: false }).doc;
      if (state.stats.cut > 0) {
        const n = state.stats.cut;
        warnings.push(`${n} text${n === 1 ? ' was' : 's were'} longer than ${MAX_PM_TEXT} characters and ${n === 1 ? 'was' : 'were'} cut to ${MAX_PM_TEXT}`);
      }
      return { id: out.id, title: out.title, blocks: nodes.length, warnings, replaced: replacing };
    } catch (err) {
      if (!committed) undoImport(newId, state.saved, replacing);
      throw err;
    }
  }

  /** Ref-based PM writes and the the owner routes share one route list. */
  const param = (m) => decodeURIComponent(m[1]);
  const routes = [
    { method: 'GET', re: /^\/api\/docs$/, fn: () => ({ docs: list() }) },
    { method: 'POST', re: /^\/api\/docs$/, fn: (m, b) => createDoc(b) },
    // A markdown file from disk, loaded as a new sub-page (or into replace_doc). See importMarkdown.
    { method: 'POST', re: /^\/api\/docs\/import_markdown$/, fn: (m, b) => importMarkdown(b) },
    { method: 'GET', re: /^\/api\/docs\/([^/]+)$/, fn: (m) => findDoc(param(m)) },
    { method: 'DELETE', re: /^\/api\/docs\/([^/]+)$/, fn: (m, b, q) => deleteDoc(findDoc(param(m)), q) },
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/ops$/, fn: (m, b) => opsRoute(findDoc(param(m)), b) },
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/assets$/, fn: (m, b) => uploadAsset(findDoc(param(m)), b) },
    // A video: the raw bytes, with their Content-Type, as { type, buf } (server/index.js reads the body that way). Up to 50 MB.
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/video$/, fn: (m, b) => uploadVideo(findDoc(param(m)), b) },
    // ?size=original gives the full-size copy (404 when none); without it the picture is given, as before.
    { method: 'GET', re: /^\/api\/docs\/([^/]+)\/assets\/([^/]+)$/, fn: (m, b, q) => getAsset(findDoc(param(m)), decodeURIComponent(m[2]), q && q.get('size')) },
    // The original of a picture: { type, data (base64) } -> { asset, type, bytes }. Sent after the picture itself.
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/assets\/([^/]+)\/original$/, fn: (m, b) => saveOriginal(findDoc(param(m)), decodeURIComponent(m[2]), b) },
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/export$/, fn: (m, b) => exportDoc(findDoc(param(m)), b) },
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/move$/, fn: (m, b) => moveDoc(findDoc(param(m)), b) },
    { method: 'GET', re: /^\/api\/docs\/([^/]+)\/pm\/read$/, fn: (m) => readForPm(findDoc(param(m))) },
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/pm\/add_block$/, fn: (m, b) => addBlock(findDoc(param(m)), b) },
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/pm\/update_block$/, fn: (m, b) => updateBlock(findDoc(param(m)), b) },
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/pm\/tick$/, fn: (m, b) => tick(findDoc(param(m)), b) },
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/pm\/remove_block$/, fn: (m, b) => removeBlock(findDoc(param(m)), b) },
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/pm\/add_image$/, fn: (m, b) => addImage(findDoc(param(m)), b) },
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/pm\/add_video$/, fn: (m, b) => addVideo(findDoc(param(m)), b) },
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/pm\/comment$/, fn: (m, b) => pmComment(findDoc(param(m)), b) },
  ];

  /**
   * The first doc on a fresh install: "Getting started" with four short sections. Made once; the .seeded file says it
   * was. ANVIL_DOCS_SEED=off skips it (and leaves the marker unwritten, so turning it back on still makes the doc).
   */
  function seed() {
    if (env.ANVIL_DOCS_SEED === 'off' || fs.existsSync(seededFile)) return;
    const ops = [];
    for (const [name, text] of SEED_SECTIONS) {
      ops.push({ op: 'put', node: core.buildNode('heading', name, { level: 2 }) });
      ops.push({ op: 'put', node: core.buildNode('paragraph', text) });
    }
    const ts = new Date(now()).toISOString();
    applyBatch(core.newDoc(core.newDocId(), SEED_TITLE, 'owner', ts), ops, 'owner', null, { digest: false });
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(seededFile, `${ts}\n`);
    log(`docs: made the starter doc "${SEED_TITLE}"`);
  }

  /** Stops the digest timers and the flattened-copy timers, and drops what is held. Called when the backend closes. */
  function close() {
    for (const id of [...pending.keys()]) dropPending(id);
    for (const timer of markTimers.values()) clearTimeout(timer);
    markTimers.clear();
  }

  load();
  seed();

  return {
    routes,
    list,
    close,
    findDoc,
    hasDoc,
    projectOf,
    setProject,
    docOfToolInput,
    show,
    subtree,
    applyGuestNote,
    raw: (ref, assetId, rangeHeader) => rawAsset(findDoc(ref), assetId, rangeHeader),
  };
}

module.exports = { create, rawAnswer, MAX_LEVELS };
