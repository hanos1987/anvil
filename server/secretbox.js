'use strict';
// Secret box: a box on the owner's screen where he pastes a secret (an API key, a token, a private key) and it goes straight into a
// file. The PM opens a box with the secret_box tool and waits. the owner pastes into the box and saves. The PM is told only whether
// it was saved, how many bytes were written, a short fingerprint (the start of the sha256 of the bytes) and the backup path.
// The text itself is never logged, never sent on the bus, never kept in the state, and is wiped from memory once it is written.
// Boxes live only in memory: a restart drops the open ones, and anyone still waiting on them is told it was cancelled.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

// How long a box stays open for the owner: ten minutes, unless a test passes a shorter time to create().
const TTL_MS = 10 * 60 * 1000;
// Most boxes open at once. Opening one more is refused.
const MAX_OPEN = 5;
// A box that has settled keeps its answer this long, so a wait that comes late still gets it.
const KEEP_SETTLED_MS = 15 * 60 * 1000;
// The most a secret may hold, in bytes (64 KB).
const MAX_BYTES = 64 * 1024;
// The longest label, in characters.
const LABEL_MAX = 120;
// The folders a secret may be written under. The file must be strictly inside one of them.
const paths = require('./secret-path');
const ROOTS = paths.windows ? [paths.root] : ['/root', '/home', '/etc'];
// An octal file mode: three digits, with an optional leading 0 (600 and 0600 are the same).
const MODE_RE = /^0?[0-7]{3}$/;
// A user or group name, as useradd would allow it.
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;

// What a closed box says when the owner tries to save into it.
const CLOSED_TEXT = { expired: 'this box has expired', cancelled: 'this box was cancelled', error: 'this box failed and is closed' };

/** An error with an HTTP status, the same shape the other backend modules use. */
function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

/** The fingerprint the owner and the PM can compare: the first 8 hex characters of the sha256 of the bytes. Not the content. */
function fingerprintOf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
}

/** Local time as YYYYMMDDHHMMSS, for the backup file name. */
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Looks up one entry in the user or group database with getent (so it also finds accounts from LDAP and the like).
 * Returns { uid, gid } for a user, { gid } for a group, or null when there is no such entry.
 */
function lookup(db, name) {
  let out;
  try {
    out = execFileSync('getent', [db, name], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (err) {
    // getent exits with 2 when the name is not there; any other failure (no getent at all) is a real error.
    if (err.status === 2) return null;
    throw fail(500, 'could not look up the owner (getent failed)');
  }
  const f = out.trim().split(':');
  if (db === 'passwd') return { uid: Number(f[2]), gid: Number(f[3]) };
  return { gid: Number(f[2]) };
}

/**
 * Checks where the secret goes. Returns the normalized target path, its folder (after symlinks) and what is there now (the
 * lstat of the file, or null). Refused: a path that is not absolute, has a .. part or ends in a slash, is not strictly under
 * one of ROOTS, whose folder does not exist, or whose real folder (after symlinks) is outside the roots, or whose own name is
 * a link or a folder. Called when a box opens and again when the owner saves, so a symlink made in between is caught.
 */
function checkPath(p) {
  if (typeof p !== 'string' || p.trim() === '') throw fail(400, 'the path is missing');
  if (!path.isAbsolute(p)) throw fail(400, 'the path must be absolute');
  if (paths.windows && !paths.privatePath(p)) throw fail(400, `use an existing folder under ${paths.root}`);
  if (p.split(path.sep).includes('..')) throw fail(400, 'the path may not contain ..');
  const target = path.normalize(p);
  if (target.endsWith(path.sep)) throw fail(400, 'the path must name a file');
  if (!ROOTS.some((r) => paths.inside(r, target))) throw fail(400, `the file must be under ${ROOTS.join(', ')}`);
  // The roots as they really are (a root that is itself a link counts as its real folder too).
  const allowed = ROOTS.flatMap((r) => {
    try {
      return [r, fs.realpathSync(r)];
    } catch {
      return [r];
    }
  });
  const folderPath = path.dirname(target);
  let folder;
  try {
    folder = fs.realpathSync(folderPath);
  } catch {
    throw fail(400, `the folder ${folderPath} does not exist`);
  }
  if (!allowed.some((r) => folder === r || paths.inside(r, folder))) {
    throw fail(400, 'the folder is a link to a place outside the allowed folders');
  }
  let st = null;
  try {
    st = fs.lstatSync(target);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (st && st.isSymbolicLink()) throw fail(400, 'the file is a link; name the real file instead');
  if (paths.windows && st && st.nlink > 1) throw fail(400, 'the file has other links');
  if (st && !st.isFile()) throw fail(400, 'the path is a folder or a special file, not a file');
  return { target, folder, existing: st };
}

/**
 * Resolves "user" or "user:group" to numbers. A user alone takes that user's own main group. Unknown names are an error.
 * Returns null when no owner was asked for.
 */
function resolveOwner(owner) {
  if (owner === undefined || owner === null || owner === '') return null;
  if (paths.windows) throw fail(400, 'Windows uses the installing account');
  const bad = () => fail(400, 'owner must be "user" or "user:group"');
  if (typeof owner !== 'string') throw bad();
  const [user, group, extra] = owner.split(':');
  if (extra !== undefined || !NAME_RE.test(user) || (group !== undefined && !NAME_RE.test(group))) throw bad();
  const pw = lookup('passwd', user);
  if (!pw) throw fail(400, `there is no user named ${user}`);
  let gid = pw.gid;
  if (group !== undefined) {
    const gr = lookup('group', group);
    if (!gr) throw fail(400, `there is no group named ${group}`);
    gid = gr.gid;
  }
  return { uid: pw.uid, gid };
}

/** The file mode as a number. Missing means 600 (readable by its owner only). Anything else must be an octal like 640. */
function resolveMode(mode) {
  if (mode === undefined || mode === null || mode === '') return 0o600;
  if (typeof mode !== 'string' || !MODE_RE.test(mode)) throw fail(400, 'mode must be an octal number such as 600');
  if (paths.windows && parseInt(mode, 8) !== 0o600) throw fail(400, 'Windows uses private folder permissions');
  return parseInt(mode, 8);
}

/** The label the owner reads: trimmed, runs of spaces made one, and no longer than LABEL_MAX characters. */
function cleanLabel(label) {
  const s = typeof label === 'string' ? label.trim().replace(/\s+/g, ' ') : '';
  if (!s) throw fail(400, 'the label is missing');
  if (s.length > LABEL_MAX) throw fail(400, `the label is longer than ${LABEL_MAX} characters`);
  return s;
}

/**
 * The bytes to write. CRLF (and a lone CR) become LF. Blank lines at the start and whitespace at the end go, then exactly one
 * line break is added, so a pasted PEM key comes out byte-exact. Inner lines are kept as they were pasted. Empty is refused.
 * The caller wipes the returned buffer once it is written.
 */
function bytesFor(text) {
  if (typeof text !== 'string') throw fail(400, 'the box is empty');
  let s = text.replace(/\r\n?/g, '\n').replace(/^(?:[ \t]*\n)+/, '').replace(/\s+$/, '');
  if (s === '') throw fail(400, 'the box is empty');
  s += '\n';
  const buf = Buffer.from(s, 'utf8');
  if (buf.length > MAX_BYTES) throw fail(400, 'the secret is larger than 64 KB');
  return buf;
}

/**
 * Copies the existing file to <path>.bak-<YYYYMMDDHHMMSS>, keeping its mode and owner. The backup is created at mode 600
 * and only then given the original's owner and mode, so an old secret is never readable by others while it is copied. A
 * name already taken gets -2, -3 and so on. Returns the backup's path.
 */
function keepBackup(target, st) {
  const base = `${target}.bak-${stamp()}`;
  const old = fs.readFileSync(target);
  let name = base;
  for (let n = 2; ; n += 1) {
    try {
      const fd = fs.openSync(name, 'wx', 0o600);
      try {
        for (let off = 0; off < old.length;) off += fs.writeSync(fd, old, off, old.length - off);
        fs.fsyncSync(fd);
        // Owner first (a chown can clear the set-id bits), then the original mode: never wider than the original.
        try {
          fs.fchownSync(fd, st.uid, st.gid);
        } catch {
          // best effort: only root may give a file to another owner
        }
        if (!paths.windows) fs.fchmodSync(fd, st.mode & 0o777);
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') {
        old.fill(0);
        throw err;
      }
      name = `${base}-${n}`;
    }
  }
  old.fill(0);
  return name;
}

/** Flushes a folder's entries to disk, so the rename survives a crash. Best effort. */
function syncDir(folder) {
  try {
    const fd = fs.openSync(folder, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // some systems refuse to fsync a folder; the file itself was already synced
  }
}

/**
 * Writes the secret to the box's path, atomically: a temp file in the same folder, made with the final mode (O_EXCL), written
 * and fsynced, given its owner, then renamed over the target. Any existing file is backed up first. Returns { backup }.
 * Throws on any failure, after removing the temp file.
 */
function writeSecret(box, buf) {
  const { target, folder, existing } = checkPath(box.path);
  const backup = existing ? keepBackup(target, existing) : null;
  const tmp = path.join(folder, `.secretbox-${crypto.randomBytes(8).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', box.mode);
    for (let off = 0; off < buf.length;) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fsyncSync(fd);
    // Owner first, then the mode: a chown can clear the set-id bits, and the mode is set last to be sure.
    if (box.owner) fs.fchownSync(fd, box.owner.uid, box.owner.gid);
    if (!paths.windows) fs.fchmodSync(fd, box.mode);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, target);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // the temp file may not have been made
    }
    throw err;
  }
  if (!paths.windows) fs.chmodSync(target, box.mode);
  syncDir(folder);
  return { backup };
}

/**
 * Build the secret box module. ctx supplies bus (the events go out as secret.open and secret.close) and optionally log(msg).
 * opts.ttlMs changes how long a box stays open (tests use a few milliseconds). opts.onWritten(realPath) is called after a
 * save, so server/secretcopy.js can remember the file; an error in it is logged and does not fail the save.
 * Nothing is read from disk here.
 */
function create(ctx, opts = {}) {
  const { bus } = ctx;
  const log = (msg) => (typeof ctx.log === 'function' ? ctx.log(msg) : console.log(`[anvil] ${msg}`));
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : TTL_MS;
  // Box id -> box. A box: its label, path, mode and owner, when it expires, its state, and its answer once it has one.
  const boxes = new Map();

  /** True while a box is still open for the owner. */
  const isOpen = (box) => box.state === 'open';

  /** What the app may see of a box: no owner, no answer, never any content. */
  function publicBox(box) {
    return {
      id: box.id,
      label: box.label,
      path: box.path,
      mode: box.mode.toString(8).padStart(3, '0'),
      expiresAt: new Date(box.expiresAt).toISOString(),
    };
  }

  /**
   * Settles a box: its state and answer are set, anyone waiting gets the answer, and the app is told (secret.close, which
   * carries the answer's fields and never the content). A box that has settled does nothing more.
   */
  function settle(box, state, result) {
    if (!isOpen(box)) return;
    clearTimeout(box.timer);
    box.state = state;
    box.result = result;
    box.settledAt = Date.now();
    for (const resolve of box.waiters.splice(0)) resolve(result);
    bus.emit('secret.close', { id: box.id, ...result });
  }

  /** Drops settled boxes whose answer is older than KEEP_SETTLED_MS. */
  function prune() {
    const cutoff = Date.now() - KEEP_SETTLED_MS;
    for (const [id, box] of boxes) {
      if (!isOpen(box) && box.settledAt < cutoff) boxes.delete(id);
    }
  }

  /** The box with this id, or a 404. */
  function find(id) {
    const box = boxes.get(String(id));
    if (!box) throw fail(404, 'no such secret box');
    return box;
  }

  /**
   * Opens a box for the owner. body: label, path, and optionally mode (octal, default 600) and owner ("user" or "user:group").
   * Everything is checked here, so a bad request never shows the owner a box. Returns { id, expiresAt }.
   */
  function open(body) {
    const b = body || {};
    const label = cleanLabel(b.label);
    const { target } = checkPath(b.path);
    const mode = resolveMode(b.mode);
    const owner = resolveOwner(b.owner);
    prune();
    let count = 0;
    for (const box of boxes.values()) if (isOpen(box)) count += 1;
    if (count >= MAX_OPEN) throw fail(409, `${MAX_OPEN} secret boxes are already open`);
    const box = {
      id: crypto.randomBytes(12).toString('hex'),
      label,
      path: target,
      mode,
      owner,
      expiresAt: Date.now() + ttlMs,
      state: 'open',
      result: null,
      settledAt: 0,
      waiters: [],
      timer: null,
    };
    box.timer = setTimeout(() => {
      settle(box, 'expired', { ok: false, reason: 'expired' });
      log(`secret box ${box.id} expired unsaved (${box.label})`);
    }, ttlMs);
    boxes.set(box.id, box);
    log(`secret box ${box.id} opened for ${label} at ${target}`);
    bus.emit('secret.open', { box: publicBox(box) });
    return { id: box.id, expiresAt: publicBox(box).expiresAt };
  }

  /**
   * Waits until the box settles. Resolves at once when it already has, with one of:
   * { ok: true, path, bytes, fingerprint, backup } when saved, { ok: false, reason: 'cancelled' | 'expired' } when the owner cancelled
   * or time ran out, or { ok: false, reason: 'error', message } when the write failed.
   */
  function wait(id) {
    const box = find(id);
    if (box.result) return Promise.resolve(box.result);
    return new Promise((resolve) => box.waiters.push(resolve));
  }

  /**
   * The owner saves what he pasted. body.content is the text; it is taken out of the body at once and never kept. One save per box:
   * a second one is refused with 409, and a closed box with 410. A text that is empty or too big is refused with 400 and the
   * box stays open. Returns { ok, path, bytes, fingerprint, backup }.
   */
  function save(id, body) {
    const b = body || {};
    const text = b.content;
    delete b.content;
    const box = find(id);
    if (box.state === 'saved') throw fail(409, 'this box was already saved');
    if (isOpen(box) && Date.now() >= box.expiresAt) settle(box, 'expired', { ok: false, reason: 'expired' });
    if (box.state !== 'open') throw fail(410, CLOSED_TEXT[box.state] || 'this box is closed');
    const buf = bytesFor(text);
    let result;
    let failure = null;
    try {
      const { backup } = writeSecret(box, buf);
      result = { ok: true, path: box.path, bytes: buf.length, fingerprint: fingerprintOf(buf), backup };
    } catch (err) {
      failure = err;
      result = { ok: false, reason: 'error', message: err.message };
    } finally {
      // The bytes are wiped whatever happened; the text was never stored anywhere else.
      buf.fill(0);
    }
    if (!result.ok) {
      settle(box, 'error', result);
      log(`secret box ${box.id} failed to save: ${failure.message}`);
      throw fail(failure.status || 500, failure.message);
    }
    if (typeof opts.onWritten === 'function') {
      try {
        opts.onWritten(fs.realpathSync(box.path));
      } catch (err) {
        log(`secret box ${box.id} saved, but could not be noted for copying: ${err.message}`);
      }
    }
    settle(box, 'saved', result);
    log(`secret box ${box.id} saved ${result.bytes} bytes (fingerprint ${result.fingerprint}) to ${box.path}`);
    return result;
  }

  /** The owner closes a box without saving. Only an open box can be cancelled; anything else is refused with 410. */
  function cancel(id) {
    const box = find(id);
    if (isOpen(box) && Date.now() >= box.expiresAt) settle(box, 'expired', { ok: false, reason: 'expired' });
    if (!isOpen(box)) throw fail(410, 'this box is closed');
    settle(box, 'cancelled', { ok: false, reason: 'cancelled' });
    log(`secret box ${box.id} cancelled`);
    return { ok: true };
  }

  /** The boxes still open, for the app's snapshot. Their content is never in them (there is none). */
  function pending() {
    return [...boxes.values()].filter(isOpen).map(publicBox);
  }

  /** Shutdown: stops the timers and tells anyone still waiting that the box was cancelled. */
  function close() {
    for (const box of boxes.values()) {
      if (isOpen(box)) settle(box, 'cancelled', { ok: false, reason: 'cancelled' });
    }
    boxes.clear();
  }

  return { open, wait, save, cancel, pending, close };
}

module.exports = { create, checkPath, bytesFor, resolveOwner, resolveMode, fingerprintOf, ROOTS, MAX_BYTES };
