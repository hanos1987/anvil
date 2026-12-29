'use strict';
// Linked folders and the pictures and links of a shared doc, on the server. A doc keeps its folder links in
// <home>/docs/<docId>/links.json as { folders: [{ id, label, path }] }, where path is the folder's realpath when it was
// linked. The pictures a folder shows are read from disk on every request, and the real path of every file is checked
// then, so a symlink made after the link is refused. A doc's own pictures and web links come from the PM transcript:
// the entries tagged with that doc's id. Every route sits under /api, so it needs the same token as the rest. Nothing
// here writes into a linked folder.
const { normalizeRole } = require('./roles');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PATHS } = require('./paths');
const crypto = require('crypto');
const store = require('./store');
const config = require('./config');
const core = require('./doccore');
const { rawAnswer } = require('./docs');

const { fail } = core;

// Limits: the longest folder label (after cleaning), the most links listed for a doc, and the most pictures listed per folder.
const MAX_LABEL = 80;
const MAX_LINKS = 100;
const MAX_LIST = 500;
// How many folders down the picture listing goes (the folder itself is level 0).
const MAX_DEPTH = 4;
// The largest picture the folder route sends, before base64: 10 MB, or 20 MB for an animated GIF or WebP. A video (MP4 or
// WebM) may be 50 MB, and the raw route streams it.
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_ANIMATED_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
// The first bytes read to tell a file's type (enough for every signature the doc core knows).
const HEAD_BYTES = 32;
const PICTURE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
// How many lines at the end of the PM transcript are searched for a doc's entries.
const TRANSCRIPT_TAIL = 5000;
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const VIDEO_EXT = new Set(['.mp4', '.webm']);
const MEDIA_EXT = new Set([...IMAGE_EXT, ...VIDEO_EXT]);
// Folders nobody may link, nor anything under them. The filesystem root is refused on its own, below.
const SYSTEM_DIRS = process.platform === 'win32'
  ? [process.env.SystemRoot || 'C:\\Windows', process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData, PATHS.root].filter(Boolean)
  : ['/etc', '/proc', '/sys', '/dev', '/boot', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/var', '/run'];
const URL_RE = /https?:\/\/[^\s<>"'`]+/g;
const TRAILING_RE = /[.,;:!?)\]}]+$/;

/**
 * A route answer that needs its own HTTP status (the POST that makes a folder answers 201, not 200). index.js sends the
 * status and the body as they are.
 */
class Reply {
  constructor(status, body) {
    this.status = status;
    this.body = body;
  }
}

/** True when child is dir itself or something inside it (both are real paths). */
function within(child, dir) {
  // Windows does not tell C:\Windows from c:\windows.
  if (process.platform === 'win32') [child, dir] = [child.toLowerCase(), dir.toLowerCase()];
  return child === dir || child.startsWith(dir + path.sep);
}

/** True when child is something strictly inside dir (dir itself is not inside). */
function inside(child, dir) {
  return child.startsWith(dir + path.sep);
}

/** The first bytes of a file on disk (up to HEAD_BYTES, fewer for a short file). */
function readHead(file, size) {
  const n = Math.min(size, HEAD_BYTES);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    const got = fs.readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * True when a picture may be sent: a still one up to 10 MB, or a GIF or WebP that moves up to 20 MB. buf is its bytes.
 */
function fitsPicture(type, buf) {
  if (buf.length <= MAX_IMAGE_BYTES) return true;
  return (type === 'image/gif' || type === 'image/webp') && buf.length <= MAX_ANIMATED_BYTES && core.isAnimated(buf);
}

/** The label the owner or the PM gave, cleaned: no line breaks, runs of spaces made one, at most 80 characters. Default: the folder's name. */
function cleanLabel(label, real) {
  const fallback = path.basename(real) || real;
  if (label === undefined || label === null || label === '') return fallback;
  if (typeof label !== 'string') throw fail(400, 'label must be text');
  const text = label.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL).trim();
  return text || fallback;
}

/**
 * Builds the linked-folder module. ctx supplies config (config.home), store, bus and log, and ctx.pm (read when
 * a doc's entries are looked up; the PM may not be up yet). docs is the docs module (server/docs.js): findDoc, used for the
 * doc a route names.
 * Returns { routes, Reply }. routes is the same { method, re, fn } shape as the other modules.
 */
function create(ctx, docs) {
  const { config } = ctx;
  const root = path.join(config.home, 'docs');

  // Anvil's own data folder is refused too: it holds the token and the saved docs. Its real path, when it exists.
  let homeReal = config.home;
  try {
    homeReal = fs.realpathSync(config.home);
  } catch (e) {
    // not made yet: the plain path is checked
  }

  /** True when a real folder path is a system folder, the data folder, or the filesystem root, or inside one of them. */
  function refusedDir(real) {
    if (real === path.parse(real).root) return true;
    return [...SYSTEM_DIRS, path.join(os.homedir(), '.ssh'), homeReal].some((dir) => within(real, dir));
  }

  /**
   * A folder that may be linked: an absolute path with no NUL, which is an existing directory once its links are
   * followed. Returns the realpath. Refusals are 400s with a plain message.
   */
  function checkFolder(p) {
    if (typeof p !== 'string' || !p.trim()) throw fail(400, 'path must be the path of a folder');
    if (p.includes('\0')) throw fail(400, 'path has a NUL character');
    if (!path.isAbsolute(p)) throw fail(400, `path must be an absolute path, such as ${path.join(os.homedir(), 'Pictures')}`);
    let real;
    try {
      real = fs.realpathSync(p);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw fail(400, `no such folder: ${p}`);
      throw e;
    }
    if (!fs.statSync(real).isDirectory()) throw fail(400, `${p} is not a folder`);
    if (refusedDir(real)) throw fail(400, `${real} cannot be linked: it is the root, a system folder, or Anvil's own data`);
    return real;
  }

  /** The saved folder links of a doc, in the order they were linked. */
  function readFolders(docId) {
    const data = store.readJson(path.join(root, docId, 'links.json'), null);
    return data && Array.isArray(data.folders) ? data.folders : [];
  }

  /** One folder link of a doc by its id: { id, label, path }, or null when the doc has no such folder. Read on each call. */
  function linkedFolder(docId, fid) {
    return readFolders(docId).find((f) => f.id === fid) || null;
  }

  /** Saves a doc's folder links. */
  function writeFolders(docId, folders) {
    store.writeJson(path.join(root, docId, 'links.json'), { folders });
  }

  /** A folder id that no folder of this doc has yet: f- and 8 hex digits. */
  function newFolderId(folders) {
    let id;
    do {
      id = `f-${crypto.randomBytes(4).toString('hex')}`;
    } while (folders.some((f) => f.id === id));
    return id;
  }

  /** One folder link of a doc by its id, or a 404. */
  function folderOf(docId, fid) {
    const folder = readFolders(docId).find((f) => f.id === fid);
    if (!folder) throw fail(404, 'no such linked folder in this doc');
    return folder;
  }

  /**
   * The folder's real path now, checked again: it must still be a directory outside the system folders. Null when it is
   * gone or no longer allowed (the caller answers 404). The stored path is only where to start looking.
   */
  function liveRoot(folder) {
    let real;
    try {
      real = fs.realpathSync(folder.path);
    } catch (e) {
      return null;
    }
    if (!fs.statSync(real).isDirectory() || refusedDir(real)) return null;
    return real;
  }

  /**
   * The pictures and videos under a folder (its real path), recursive to MAX_DEPTH, at most MAX_LIST. Each one is { name,
   * bytes, kind } with kind 'image' or 'video' (by its extension). Links to folders are never followed.
   */
  function listImages(rootReal) {
    const out = [];
    const walk = (dir, rel, depth) => {
      let names;
      try {
        names = fs.readdirSync(dir).sort();
      } catch (e) {
        return;
      }
      for (const name of names) {
        if (out.length >= MAX_LIST) return;
        const full = path.join(dir, name);
        const relName = rel ? `${rel}/${name}` : name;
        let st;
        try {
          st = fs.lstatSync(full);
        } catch (e) {
          continue;
        }
        if (st.isDirectory()) {
          if (depth < MAX_DEPTH) walk(full, relName, depth + 1);
          continue;
        }
        if (st.isSymbolicLink()) {
          // A link is listed only when it is a file that resolves inside the folder; a link to a folder is skipped.
          let real;
          try {
            real = fs.realpathSync(full);
            st = fs.statSync(real);
          } catch (e) {
            continue;
          }
          if (!inside(real, rootReal) || !st.isFile()) continue;
        } else if (!st.isFile()) {
          continue;
        }
        const ext = path.extname(name).toLowerCase();
        if (!MEDIA_EXT.has(ext)) continue;
        out.push({ name: relName, bytes: st.size, kind: VIDEO_EXT.has(ext) ? 'video' : 'image' });
      }
    };
    walk(rootReal, '', 0);
    return out;
  }

  /**
   * The real path of one file inside a linked folder, checked on every call: a relative name with no NUL and no .., a folder
   * that is still there, a real path that stays inside the folder (a link out is a 404), and a regular file. The extension
   * must be one of exts (else 415 with the message), and it is checked before anything is read. Returns { real, size }.
   */
  function realFile(folder, name, exts, message) {
    if (typeof name !== 'string' || name === '') throw fail(400, 'name is required: the picture\'s path inside the folder');
    if (name.includes('\0')) throw fail(400, 'name has a NUL character');
    if (path.isAbsolute(name)) throw fail(400, 'name must be relative to the folder');
    if (name.split('/').includes('..')) throw fail(400, 'name may not contain ..');
    const rootReal = liveRoot(folder);
    if (!rootReal) throw fail(404, 'the linked folder is gone');
    if (!exts.has(path.extname(name).toLowerCase())) throw fail(415, message);
    let real;
    try {
      real = fs.realpathSync(path.join(rootReal, name));
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'ELOOP') throw fail(404, 'no such file');
      throw e;
    }
    if (!inside(real, rootReal)) throw fail(404, 'no such file');
    const st = fs.statSync(real);
    if (!st.isFile()) throw fail(404, 'no such file');
    if (!exts.has(path.extname(real).toLowerCase())) throw fail(415, message);
    return { real, size: st.size };
  }

  /**
   * One picture from a linked folder, as { type, data (base64) }. The name is checked, then its real path is taken now and
   * must stay inside the folder; the extension and the first bytes must both be a picture. A still picture is at most 10 MB,
   * an animated GIF or WebP at most 20 MB.
   */
  function readImage(folder, name) {
    const { real, size } = realFile(folder, name, IMAGE_EXT, 'only PNG, JPEG, GIF and WebP pictures can be shown');
    if (size > MAX_ANIMATED_BYTES) throw fail(413, 'the picture is larger than 20 MB');
    const buf = fs.readFileSync(real);
    const type = core.mediaType(buf);
    if (!PICTURE_TYPES.includes(type)) throw fail(415, 'the file is not a PNG, JPEG, GIF or WebP picture');
    if (!fitsPicture(type, buf)) throw fail(413, 'the picture is larger than 10 MB');
    return { type, data: buf.toString('base64') };
  }

  /**
   * A picture or video from a linked folder as a stream answer (docs.js rawAnswer), for the raw route. The type is read from
   * the file's first bytes, and must be a picture or a video (MP4 or WebM). A video is at most 50 MB; a picture follows the
   * limits of readImage. The Range the request sent is honoured.
   */
  function rawFile(folder, name, rangeHeader) {
    const { real, size } = realFile(folder, name, MEDIA_EXT, 'only PNG, JPEG, GIF, WebP, MP4 and WebM files can be shown');
    if (size > MAX_VIDEO_BYTES) throw fail(413, 'the file is larger than 50 MB');
    const type = core.mediaType(readHead(real, size));
    if (!type) throw fail(415, 'the file is not a PNG, JPEG, GIF, WebP, MP4 or WebM file');
    if (PICTURE_TYPES.includes(type) && size > MAX_IMAGE_BYTES && !fitsPicture(type, fs.readFileSync(real))) {
      throw fail(413, 'the picture is larger than 10 MB');
    }
    return rawAnswer(real, size, type, rangeHeader);
  }

  /** The doc-tagged transcript entries, newest first. Empty when the PM is not up. */
  function taggedEntries(docId) {
    const pm = ctx.pm;
    if (!pm || typeof pm.transcript !== 'function') return [];
    return pm.transcript(TRANSCRIPT_TAIL).filter((e) => e && e.docId === docId).reverse();
  }

  /** The pictures and web links a doc's entries carry: { images: [{ id, ts }], links: [{ url, ts }] }, newest first. */
  function linksOf(docId) {
    const images = [];
    const links = [];
    const seenImage = new Set();
    const seenLink = new Set();
    for (const e of taggedEntries(docId)) {
      const ts = e.ts || null;
      if (Array.isArray(e.images)) {
        for (const img of e.images) {
          if (!img || typeof img.id !== 'string' || seenImage.has(img.id)) continue;
          seenImage.add(img.id);
          images.push({ id: img.id, ts });
        }
      }
      if (typeof e.text !== 'string') continue;
      for (const m of e.text.matchAll(URL_RE)) {
        if (links.length >= MAX_LINKS) break;
        const url = m[0].replace(TRAILING_RE, '');
        if (!/^https?:\/\/./.test(url) || seenLink.has(url)) continue;
        seenLink.add(url);
        links.push({ url, ts });
      }
    }
    return { images, links, folders: readFolders(docId) };
  }

  /**
   * Links a folder to a doc. Body: { path, label?, by? }. A folder already linked to this doc is returned as it is (200);
   * a new link answers 201 with { id, label, path }.
   */
  function linkFolder(doc, b) {
    const by = b.by === undefined ? 'owner' : normalizeRole(b.by); // an older page may still send the older id
    if (by !== 'owner' && by !== 'pm') throw fail(400, 'by must be owner or pm');
    const real = checkFolder(b.path);
    const label = cleanLabel(b.label, real);
    const folders = readFolders(doc.id);
    const existing = folders.find((f) => f.path === real);
    if (existing) return existing;
    const folder = { id: newFolderId(folders), label, path: real };
    writeFolders(doc.id, [...folders, folder]);
    return new Reply(201, folder);
  }

  /** Takes a folder link off a doc. The folder itself is not touched. */
  function unlinkFolder(doc, fid) {
    const folders = readFolders(doc.id);
    const next = folders.filter((f) => f.id !== fid);
    if (next.length === folders.length) throw fail(404, 'no such linked folder in this doc');
    writeFolders(doc.id, next);
    return { ok: true };
  }

  /** The doc a route names, as its record (findDoc gives the 404 or 409 when it cannot be found). */
  const docOf = (m) => docs.findDoc(decodeURIComponent(m[1]));
  const param = (m, i) => decodeURIComponent(m[i]);

  const routes = [
    { method: 'GET', re: /^\/api\/docs\/([^/]+)\/links$/, fn: (m) => linksOf(docOf(m).id) },
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/folders$/, fn: (m, b) => linkFolder(docOf(m), b) },
    { method: 'DELETE', re: /^\/api\/docs\/([^/]+)\/folders\/([^/]+)$/, fn: (m) => unlinkFolder(docOf(m), param(m, 2)) },
    {
      method: 'GET',
      re: /^\/api\/docs\/([^/]+)\/folders\/([^/]+)\/images$/,
      fn: (m) => {
        const folder = folderOf(docOf(m).id, param(m, 2));
        const rootReal = liveRoot(folder);
        if (!rootReal) throw fail(404, 'the linked folder is gone');
        return { images: listImages(rootReal) };
      },
    },
    {
      method: 'GET',
      re: /^\/api\/docs\/([^/]+)\/folders\/([^/]+)\/image$/,
      fn: (m, b, q) => readImage(folderOf(docOf(m).id, param(m, 2)), q.get('name')),
    },
  ];

  /**
   * The raw route's answer for a file in a folder linked to a doc: ref is the doc's id or title, fid the folder's id, and name
   * the file's path inside the folder. Throws with a status like the other routes (404 for a doc, folder or file not there).
   */
  function rawOf(ref, fid, name, rangeHeader) {
    return rawFile(folderOf(docs.findDoc(ref).id, fid), name, rangeHeader);
  }

  return { routes, Reply, linkedFolder, raw: rawOf };
}

module.exports = { create, Reply };
