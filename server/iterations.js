'use strict';
// The live Iteration Viewer's server side (app/renderer/iterations.js). A viewer pairs a reference picture with a watch glob:
// the pictures the glob matches in one folder, oldest first, so the newest one is the latest iteration. A viewer is
// { id, name, reference_path, watch_glob }, kept in <home>/iterations.json. Pictures are only read and sent, never written.
// Every path is checked against the allowed roots (config.iterationRoots, and the projects folders in the settings) when a
// viewer is set and again each time a picture is sent, so a symlink that leads out of the roots is refused.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PATHS } = require('./paths');

const STORE = 'iterations.json';
// Each listing keeps the newest this many pictures; the count still counts them all.
const LIST_MAX = 200;
// One viewer's folder scan is kept this long, so a burst of picture requests scans once. A picture that is not in the scan is looked for again.
const SCAN_MS = 1500;
const NAME_MAX = 60;
const PATH_MAX = 1000;
const GLOB_MAX = 300;
const ALTS_MAX = 8;
// How many pictures' completeness checks are kept (the file's mtime and size must still match).
const DONE_MAX = 5000;
// Only these extensions are shown. Triptych montages and close-up montages (close-*) are never shown.
const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
const MONTAGE_RE = /triptych|^close-/i;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_END = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const JPEG_END = Buffer.from([0xff, 0xd9]);

// The default viewers, written only when the store file does not exist yet. Removing one sticks. They live under
// ANVIL_REVIEWS_DIR (one folder per viewer); without it there are no defaults.
const REVIEWS = process.env.ANVIL_REVIEWS_DIR || '';

/** Error with an HTTP status, the same way the other server modules make them. */
function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

/** A viewer's id: its name in lower case, with runs of other characters as one dash. */
function slugOf(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, NAME_MAX);
}

/** The reference picture for Puzzlebox: target.png, else the first alt-target.* in its folder, else target.png. */
function puzzleboxReference() {
  const dir = `${REVIEWS}/puzzlebox`;
  if (fs.existsSync(`${dir}/target.png`)) return `${dir}/target.png`;
  try {
    const alt = fs.readdirSync(dir).find((n) => /^alt-target\./.test(n));
    if (alt) return `${dir}/${alt}`;
  } catch { /* no folder: the default name below */ }
  return `${dir}/target.png`;
}

function defaultViewers() {
  if (!REVIEWS) return [];
  return [
    {
      id: 'stars',
      name: 'Stars',
      reference_path: `${REVIEWS}/stars/target.png`,
      watch_glob: `${REVIEWS}/stars/{after*.png,pass*.png}`,
    },
    {
      id: 'puzzlebox',
      name: 'Puzzlebox',
      reference_path: puzzleboxReference(),
      watch_glob: `${REVIEWS}/puzzlebox/{after*.png,pass*.png}`,
    },
  ];
}

/** The file name pattern as a regular expression: * any run of characters, ? one character, {a,b} either part. Nothing else is special. */
function patternRe(base) {
  const lit = (s) => s.split('').map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^$()|[\]\\{}]/g, '\\$&'))).join('');
  let out = '';
  for (let i = 0; i < base.length; ) {
    const c = base[i];
    if (c === '}') throw fail(400, 'watch_glob has a } with no {');
    if (c !== '{') {
      out += lit(c);
      i += 1;
      continue;
    }
    const end = base.indexOf('}', i);
    if (end < 0) throw fail(400, 'watch_glob has a { with no }');
    const parts = base.slice(i + 1, end).split(',');
    if (parts.length > ALTS_MAX) throw fail(400, `watch_glob allows at most ${ALTS_MAX} choices in {}`);
    out += `(?:${parts.map(lit).join('|')})`;
    i = end + 1;
  }
  return new RegExp(`^${out}$`);
}

/**
 * watch_glob: an absolute path to a folder and a file name pattern. The folder part is literal; only the file name may use
 * * ? and {a,b}. Returns { dir, re } (re matches a file name in dir). Throws 400 when the glob is not of that shape.
 */
function parseGlob(glob) {
  if (typeof glob !== 'string' || glob === '' || glob.length > GLOB_MAX || glob.includes('\0') || !path.isAbsolute(glob) || glob.endsWith('/') || glob.endsWith(path.sep)) {
    throw fail(400, 'watch_glob must be an absolute folder and a file name pattern, at most 300 characters');
  }
  const dir = path.dirname(glob);
  const base = path.basename(glob);
  if (/[*?{}]/.test(dir)) throw fail(400, 'only the file name part of watch_glob may use * ? {a,b}');
  if (!/^[A-Za-z0-9._*?{}, -]+$/.test(base) || base === '.' || base === '..') {
    throw fail(400, 'the file name of watch_glob may use letters, digits, . _ - space * ? and {a,b} only');
  }
  return { dir: path.normalize(dir), re: patternRe(base) };
}

/** The real path of a file or folder, or null when it does not exist. */
function realOf(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** The stat of a path (following links), or null. */
function statOf(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

/** True when a real path is the folder dir or inside it. */
function within(real, dir) {
  return real === dir || real.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
}

/** True when a real path is inside one of the roots: a folder, or { dir, except } where the except folders inside dir are closed. */
function inside(real, roots) {
  return roots.some((r) => (typeof r === 'string' ? within(real, r) : within(real, r.dir) && !r.except.some((s) => within(real, s))));
}

/** The picture type from a file's first bytes (PNG, JPEG, WebP or GIF), or null. */
function sniffHead(head) {
  if (head.length >= 8 && head.subarray(0, 8).equals(PNG_SIG)) return 'image/png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.toString('latin1', 0, 6))) return 'image/gif';
  return null;
}

/** The picture type of a file by its first bytes, or null when it is not a picture. */
function kindOf(real) {
  let fd;
  try {
    fd = fs.openSync(real, 'r');
    const head = Buffer.alloc(12);
    const n = fs.readSync(fd, head, 0, 12, 0);
    return sniffHead(head.subarray(0, n));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Whether a picture file is whole. PNG ends with its IEND chunk, JPEG with its end marker, GIF with its trailer and WebP has
 * the length its RIFF header says. A picture still being written fails this, so it is not shown until it is complete.
 */
function isWhole(real, size) {
  let fd;
  try {
    fd = fs.openSync(real, 'r');
    const head = Buffer.alloc(12);
    const type = sniffHead(head.subarray(0, fs.readSync(fd, head, 0, 12, 0)));
    if (type === 'image/png') {
      const tail = Buffer.alloc(12);
      return size >= 20 && fs.readSync(fd, tail, 0, 12, size - 12) === 12 && tail.equals(PNG_END);
    }
    if (type === 'image/jpeg') {
      const tail = Buffer.alloc(2);
      return size >= 4 && fs.readSync(fd, tail, 0, 2, size - 2) === 2 && tail.equals(JPEG_END);
    }
    if (type === 'image/gif') {
      const tail = Buffer.alloc(1);
      return size >= 14 && fs.readSync(fd, tail, 0, 1, size - 1) === 1 && tail[0] === 0x3b;
    }
    if (type === 'image/webp') return size >= 12 && head.readUInt32LE(4) + 8 === size;
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// The folders of the home folder that hold keys and logins.
const SECRET_HOME_DIRS = ['.ssh', '.gnupg', '.aws', '.config', '.claude', '.codex', '.gemini', '.muse', '.meta'];

/** The folders that stay closed inside a projects folder (someone may list the whole home folder): keys, logins and Anvil's own data. */
function secretDirs(config) {
  const dirs = [
    ...SECRET_HOME_DIRS.map((d) => path.join(os.homedir(), d)),
    config.claude2Dir, config.codexHome, config.secretsDir, config.home, PATHS.root, PATHS.data, '/etc', '/proc',
  ].filter(Boolean).map((d) => path.resolve(d));
  // Both the path as written and where it really is, in case one is a link.
  return [...new Set([...dirs, ...dirs.map(realOf).filter(Boolean)])];
}

/**
 * The allowed roots as real paths, for inside(). A root that does not exist is left out. With settings, the owner's projects
 * folders (agents.projectsRoot and permissions.projectFolders) are roots too, without the secret folders in them, unless
 * ANVIL_ITERATION_ROOTS set the list (config.iterationRootsSet). Looked up on every call, so a settings change needs no restart.
 */
function rootsNow(config, settings) {
  const out = config.iterationRoots.map(realOf).filter(Boolean);
  if (!settings || config.iterationRootsSet) return out;
  const { agents = {}, permissions = {} } = settings.get();
  const folders = [agents.projectsRoot, ...(permissions.projectFolders || [])];
  const except = secretDirs(config);
  for (const folder of new Set(folders)) {
    const dir = typeof folder === 'string' && path.isAbsolute(folder) ? realOf(folder) : null;
    if (dir) out.push({ dir, except });
  }
  return out;
}

/**
 * Checks a path a viewer is set to: where it exists its real path must be inside an allowed root, and where it does not yet
 * (a folder or picture still to come) its normalized path must be. Returns the path to store. Throws 400 otherwise.
 */
function checkedPath(value, what, roots) {
  if (typeof value !== 'string' || value === '' || value.length > PATH_MAX || value.includes('\0') || !path.isAbsolute(value)) {
    throw fail(400, `${what} must be an absolute path`);
  }
  const normal = path.normalize(value);
  const real = realOf(normal);
  if (!inside(real !== null ? real : normal, roots)) throw fail(400, `${what} is outside the folders the Iteration Viewer may read`);
  return normal;
}

function publicViewer(v) {
  return { id: v.id, name: v.name, reference_path: v.reference_path, watch_glob: v.watch_glob };
}

function validViewer(v) {
  return v && typeof v.id === 'string' && typeof v.name === 'string' && typeof v.reference_path === 'string' && typeof v.watch_glob === 'string';
}

/**
 * The Iteration Viewer's store and pictures. ctx gives config (home, iterationRoots), settings (the projects folders), bus
 * (iterations.show goes out on it) and log.
 * Returns the functions the routes in server/index.js call.
 */
function create(ctx) {
  const { config, bus } = ctx;
  const log = ctx.log || (() => {});
  const file = path.join(config.home, STORE);
  // Each viewer's last folder scan, and the completeness check of each picture (by real path, with its mtime and size).
  const scans = new Map();
  const done = new Map();

  function readViewers() {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
    try {
      const data = JSON.parse(text);
      return (Array.isArray(data.viewers) ? data.viewers : []).filter(validViewer);
    } catch (e) {
      log(`iterations: ${STORE} is not readable (${e.message}); no viewers are shown`);
      return [];
    }
  }

  // Written to a temporary file and renamed over the store, so a crash never leaves half a file.
  function writeViewers(list) {
    fs.mkdirSync(config.home, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ viewers: list }, null, 2)}\n`);
    fs.renameSync(tmp, file);
    scans.clear();
  }

  // The store is seeded only when its file is absent, so removing a default sticks.
  if (!fs.existsSync(file)) {
    try {
      writeViewers(defaultViewers());
    } catch (e) {
      log(`iterations: could not write ${STORE} (${e.message})`);
    }
  }

  function findViewer(id) {
    const v = readViewers().find((x) => x.id === id);
    if (!v) throw fail(404, 'no iteration viewer with that id');
    return v;
  }

  // Whether a picture is whole, checked once per file version (its mtime and size).
  function wholeCached(real, st) {
    const hit = done.get(real);
    if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.ok;
    const ok = isWhole(real, st.size);
    if (done.size >= DONE_MAX) done.clear();
    done.set(real, { mtime: st.mtimeMs, size: st.size, ok });
    return ok;
  }

  // The pictures of a viewer's folder, oldest first. Each is { name, link, real, mtime, size }. Never a symlink out of the roots,
  // never the reference itself, never a half-written picture.
  function scanFolder(viewer, roots) {
    let parsed;
    try {
      parsed = parseGlob(viewer.watch_glob);
    } catch {
      return [];
    }
    const dir = realOf(parsed.dir);
    if (dir === null || !inside(dir, roots)) return [];
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const ref = realOf(viewer.reference_path);
    const found = [];
    for (const name of names) {
      if (name.startsWith('.') || !IMAGE_RE.test(name) || MONTAGE_RE.test(name) || !parsed.re.test(name)) continue;
      const link = path.join(dir, name);
      const real = realOf(link);
      if (real === null || real === ref || !inside(real, roots)) continue;
      const st = statOf(real);
      if (!st || !st.isFile() || !wholeCached(real, st)) continue;
      found.push({ name, link, real, mtime: st.mtimeMs, size: st.size });
    }
    found.sort((a, b) => a.mtime - b.mtime || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return found;
  }

  function collect(viewer, roots) {
    const hit = scans.get(viewer.id);
    if (hit && Date.now() - hit.at < SCAN_MS) return hit.found;
    const found = scanFolder(viewer, roots);
    scans.set(viewer.id, { at: Date.now(), found });
    return found;
  }

  // The reference as { name, mtime, size }, or null when it is missing, outside the roots or not a picture.
  function referenceOf(viewer, roots) {
    const real = realOf(viewer.reference_path);
    if (real === null || !inside(real, roots)) return null;
    const st = statOf(real);
    if (!st || !st.isFile() || kindOf(real) === null) return null;
    return { name: path.basename(viewer.reference_path), mtime: Math.round(st.mtimeMs), size: st.size };
  }

  return {
    // Every viewer, in the order it was set.
    list() {
      return readViewers().map(publicViewer);
    },

    // One viewer with its reference, its iterations (the newest LIST_MAX, numbered from 1 over all of them) and the count.
    detail(id) {
      const viewer = findViewer(id);
      const roots = rootsNow(config, ctx.settings);
      const found = collect(viewer, roots);
      const start = Math.max(0, found.length - LIST_MAX);
      return {
        viewer: publicViewer(viewer),
        reference: referenceOf(viewer, roots),
        iterations: found.slice(start).map((f, i) => ({ n: start + i + 1, name: f.name, mtime: Math.round(f.mtime), size: f.size })),
        count: found.length,
      };
    },

    // Creates a viewer, or updates the one with the same name (its id is the name's slug). Returns the viewer.
    set(input) {
      const src = input && typeof input === 'object' ? input : {};
      const name = typeof src.name === 'string' ? src.name.trim() : '';
      if (name === '' || name.length > NAME_MAX) throw fail(400, `name must be 1 to ${NAME_MAX} characters`);
      const id = slugOf(name);
      if (id === '') throw fail(400, 'name needs at least one letter or digit');
      const roots = rootsNow(config, ctx.settings);
      const viewer = {
        id,
        name,
        reference_path: checkedPath(src.reference_path, 'reference_path', roots),
        watch_glob: src.watch_glob,
      };
      const glob = parseGlob(viewer.watch_glob);
      checkedPath(glob.dir, 'the folder of watch_glob', roots);
      const list = readViewers();
      const at = list.findIndex((v) => v.id === id);
      if (at >= 0) list[at] = viewer;
      else list.push(viewer);
      writeViewers(list);
      return publicViewer(viewer);
    },

    // Removes a viewer. Its pictures stay where they are.
    remove(id) {
      findViewer(id);
      writeViewers(readViewers().filter((v) => v.id !== id));
      return { ok: true, id };
    },

    // Brings the viewer to the front on every open Anvil page (the websocket's iterations.show).
    show(id) {
      findViewer(id);
      if (bus) bus.emit('iterations.show', { id });
      return { ok: true, id };
    },

    /**
     * The bytes of one picture for a raw route: the reference (opts.ref) or a listed file (opts.file, its name). The path is
     * checked again now, so it must still be a picture inside the roots. Returns { status, headers, path, start, end }.
     */
    image(id, opts) {
      const viewer = findViewer(id);
      const roots = rootsNow(config, ctx.settings);
      let link = null;
      if (opts && opts.ref) {
        link = viewer.reference_path;
      } else {
        const file = opts ? opts.file : undefined;
        if (typeof file !== 'string' || file === '' || file.length > 255 || /[/\\\0]/.test(file) || file === '.' || file === '..') {
          throw fail(404, 'picture not found');
        }
        let hit = collect(viewer, roots).find((f) => f.name === file);
        if (!hit) {
          scans.delete(id);
          hit = collect(viewer, roots).find((f) => f.name === file);
        }
        link = hit ? hit.link : null;
      }
      const real = link === null ? null : realOf(link);
      const st = real !== null && inside(real, roots) ? statOf(real) : null;
      const type = st && st.isFile() ? kindOf(real) : null;
      if (!type) throw fail(404, 'picture not found');
      return {
        status: 200,
        headers: {
          'Content-Type': type,
          'Content-Length': st.size,
          'Cache-Control': 'private, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
        },
        path: real,
        start: 0,
        end: st.size - 1,
      };
    },
  };
}

module.exports = { create, parseGlob, patternRe, slugOf, defaultViewers, sniffHead, isWhole, inside, rootsNow, LIST_MAX };
