'use strict';
// Secret copy: the reverse of the secret box. The PM hands the owner a key or token it cannot read: the owner's chat shows a card with a
// Copy button, and when the owner clicks Copy his app asks the server for the value, with a one-time token, and puts it on his
// clipboard. The value never goes to the PM, the tool result, the transcript, the logs, the bus or the snapshot. Only the
// answer to the reveal carries it. Grants and tokens live only in memory (a restart drops them, and the card then says the
// copy expired); the list of files the secret box wrote is kept on disk, in <home>/secretcopy/allowed.json.

const fs = require('fs');
const path = require('path');
const { PATHS } = require('./paths');
const crypto = require('crypto');
const { fingerprintOf } = require('./secretbox');
const { ownerName } = require('./local');

// How long a handed-over key stays copyable: twelve hours, unless a test passes a shorter time to create().
const GRANT_TTL_MS = 12 * 60 * 60 * 1000;
// How long a copy token lives: sixty seconds, unless a test passes a shorter time to create(). It is spent on first use.
const TOKEN_TTL_MS = 60 * 1000;
// The most grants kept in memory. Beyond that the oldest is dropped.
const MAX_GRANTS = 50;
// The most live tokens. Beyond that the oldest is dropped.
const MAX_TOKENS = 20;
// The most a key may hold, in bytes (64 KB).
const MAX_BYTES = 64 * 1024;
// The longest label, in characters.
const LABEL_MAX = 120;
// A client id the app makes once per page load: 16 to 64 letters, digits, _ or -.
const CLIENT_RE = /^[A-Za-z0-9_-]{16,64}$/;
// Folders that may never be a secrets folder, whatever the config says (and / itself).
const paths = require('./secret-path');
const DANGEROUS = ['/', '/etc', '/root', '/home', '/proc', '/sys', '/dev', '/usr', '/var', '/boot', '/bin', '/sbin', '/lib', '/opt', '/tmp', '/var/lib/anvil', PATHS.root, PATHS.data];

// What a copy answers when its token is unknown or spent.
const SPENT_TEXT = 'this copy link was already used or has expired';
// What a copy answers when its key is past its time.
const EXPIRED_TEXT = 'this copy has expired; ask the PM again';
// What a copy answers when the file is not the one that was handed over.
const CHANGED_TEXT = 'the file changed since it was handed over; ask the PM again';

/** An error with an HTTP status, the same shape the other backend modules use. */
function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

/** The label the owner reads: trimmed, runs of spaces made one, and no longer than LABEL_MAX characters. */
function cleanLabel(label) {
  const s = typeof label === 'string' ? label.trim().replace(/\s+/g, ' ') : '';
  if (!s) throw fail(400, 'the label is missing');
  if (s.length > LABEL_MAX) throw fail(400, `the label is longer than ${LABEL_MAX} characters`);
  return s;
}

/** The real path of the Anvil home folder when it exists, else the absolute path as given. */
function realOrResolved(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * The real folder a secrets folder (ANVIL_SECRETS_DIR) names, or null when it may not be used: not an absolute path, not
 * an existing folder, one of the DANGEROUS folders or /, or a folder that holds the Anvil home (so the home's own files could
 * be handed out). home is config.home. Returns the real path (after symlinks) when it may be used.
 */
function secretsRootOf(dir, home) {
  if (typeof dir !== 'string' || dir.trim() === '' || !path.isAbsolute(dir)) return null;
  if (paths.windows && !(paths.local(dir) && (path.relative(paths.root, dir) === '' || paths.privatePath(dir)))) return null;
  let real;
  try {
    real = fs.realpathSync(dir);
    if (!fs.statSync(real).isDirectory()) return null;
  } catch {
    return null;
  }
  if (paths.windows && (fs.lstatSync(paths.root).isSymbolicLink() || !(real === fs.realpathSync(paths.root) || paths.inside(fs.realpathSync(paths.root), real)))) return null;
  if (DANGEROUS.includes(real)) return null;
  if (home) {
    const h = realOrResolved(home);
    if (h === real || paths.inside(real, h)) return null;
  }
  return real;
}

/**
 * Checks a path the PM asked to hand over, and returns { realPath, st } for a file that may be copied. The path must be
 * absolute, with no .. part and no slash at the end. The file's real path (after symlinks) must be one of the remembered
 * files (opts.remembered, a Set of real paths: the files secret_box wrote) or strictly inside the secrets folder
 * (opts.secretsDir, checked by secretsRootOf; opts.home is passed to it). Then it must be a regular file, not empty and at
 * most 64 KB. The allowlist is checked before the file is sized, so a refused path tells nothing about the file.
 * Refused with 400 for a bad path or a file that is not there, 403 for a file outside the allowlist.
 */
function checkReadable(p, opts = {}) {
  if (typeof p !== 'string' || p.trim() === '') throw fail(400, 'the path is missing');
  if (!path.isAbsolute(p)) throw fail(400, 'the path must be absolute');
  const parts = paths.windows ? p.split(/[\\/]/) : p.split('/');
  if (parts.includes('..')) throw fail(400, 'the path may not contain ..');
  if (!parts.at(-1)) throw fail(400, 'the path must name a file');
  if (paths.windows && !paths.privatePath(p)) throw fail(403, 'use the private secrets folder');
  if (paths.windows && fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw fail(403, 'links are not allowed');
  let realPath;
  try {
    realPath = fs.realpathSync(p);
  } catch {
    throw fail(400, 'there is no file at that path');
  }
  const remembered = opts.remembered || new Set();
  const root = secretsRootOf(opts.secretsDir, opts.home);
  const inSecrets = root !== null && paths.inside(root, realPath);
  if (!remembered.has(realPath) && !inSecrets) {
    throw fail(403, 'the file is not one that secret_box wrote, and is not in the secrets folder');
  }
  // The real path has no links left in it, so lstat is the file itself.
  const st = fs.lstatSync(realPath);
  if (paths.windows && (st.nlink > 1 || fs.lstatSync(p).isSymbolicLink())) throw fail(403, 'links are not allowed');
  if (!st.isFile()) throw fail(400, 'the path is a folder or a special file, not a file');
  if (st.size === 0) throw fail(400, 'the file is empty');
  if (st.size > MAX_BYTES) throw fail(400, 'the file is larger than 64 KB');
  return { realPath, st };
}

/**
 * Reads the file's bytes once: the same file that was checked (same device and inode, found by fstat after an open with
 * O_NOFOLLOW), a regular file of at most 64 KB, and exactly its size is read. Returns a Buffer the caller must wipe.
 * Refused with 409 when the file changed under the check.
 */
function readChecked(realPath, st) {
  const fd = fs.openSync(realPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let buf = null;
  try {
    const now = fs.fstatSync(fd);
    if (!now.isFile() || now.dev !== st.dev || now.ino !== st.ino || now.size > MAX_BYTES || now.size === 0) {
      throw fail(409, CHANGED_TEXT);
    }
    buf = Buffer.alloc(now.size);
    let off = 0;
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, off);
      if (n === 0) break;
      off += n;
    }
    if (off !== buf.length) throw fail(409, CHANGED_TEXT);
    return buf;
  } catch (err) {
    if (buf) buf.fill(0);
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}

/** True when the bytes are valid UTF-8, so the text the owner copies is the file byte for byte. */
function isUtf8(buf) {
  return Buffer.from(buf.toString('utf8'), 'utf8').equals(buf);
}

/**
 * The text the owner copies: the bytes as UTF-8 with one trailing line break removed (a key pasted into a form should not carry
 * it). The caller has checked isUtf8 already.
 */
function textOf(buf) {
  const text = buf.toString('utf8');
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

/**
 * Build the secret copy module. ctx supplies config (home, secretsDir), bus (the state events go out as secretcopy.state),
 * pm (the PM's card is added through pm.secretCopy and a guest turn is checked with pm.guestTurn) and optionally log(msg).
 * opts.grantTtlMs and opts.tokenTtlMs change the lifetimes (tests use short ones). Nothing is held across a restart.
 */
function create(ctx, opts = {}) {
  const { bus } = ctx;
  const config = ctx.config || {};
  const home = config.home;
  const log = (msg) => (typeof ctx.log === 'function' ? ctx.log(msg) : console.log(`[anvil] ${msg}`));
  const grantTtlMs = Number.isFinite(opts.grantTtlMs) && opts.grantTtlMs > 0 ? opts.grantTtlMs : GRANT_TTL_MS;
  const tokenTtlMs = Number.isFinite(opts.tokenTtlMs) && opts.tokenTtlMs > 0 ? opts.tokenTtlMs : TOKEN_TTL_MS;
  const dir = path.join(home, 'secretcopy');
  const auditFile = path.join(dir, 'audit.jsonl');
  const allowedFile = path.join(dir, 'allowed.json');
  // Grant id -> grant: { id, path (as given), realPath, label, fingerprint, bytes, createdAt, expiresAt, copies }.
  const grants = new Map();
  // Token -> { grantId, client, expiresAt }. A token is spent on its first use, whatever the outcome.
  const tokens = new Map();

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // best effort: the folder was made above
  }
  if (config.secretsDir && !secretsRootOf(config.secretsDir, home)) {
    log('ANVIL_SECRETS_DIR is not a folder that secret copies may use (missing, or a system folder), so it is ignored');
  }

  /** The files secret_box wrote, as real paths. Read from allowed.json; a file that cannot be read starts the list empty. */
  function loadRemembered() {
    try {
      const list = JSON.parse(fs.readFileSync(allowedFile, 'utf8'));
      return new Set(Array.isArray(list) ? list.filter((p) => typeof p === 'string' && path.isAbsolute(p)) : []);
    } catch (err) {
      if (err.code !== 'ENOENT') log(`secret copy: could not read ${allowedFile}, starting with none (${err.message})`);
      return new Set();
    }
  }
  const remembered = loadRemembered();

  /** Saves the remembered list: paths only, file mode 600, written to a temp file and renamed over the old one. */
  function saveRemembered() {
    const tmp = `${allowedFile}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify([...remembered], null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, allowedFile);
  }

  /**
   * Adds the real path of a file secret_box just wrote to the remembered list, so it can be copied. Called by secretbox after
   * each save (opts.onWritten). A path already there does nothing.
   */
  function remember(realPath) {
    if (typeof realPath !== 'string' || !path.isAbsolute(realPath) || remembered.has(realPath)) return;
    remembered.add(realPath);
    saveRemembered();
  }

  /** Adds one line to the audit log. It holds the time, the event, the path, the label, the fingerprint and the outcome, never the value. */
  function audit(event) {
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`;
    try {
      fs.appendFileSync(auditFile, line, { mode: 0o600 });
    } catch (err) {
      log(`secret copy: could not write the audit log (${err.message})`);
    }
  }

  /** True once a grant's time is up. */
  const expired = (grant) => Date.now() >= grant.expiresAt;

  /** The grant with this id, or a 404. */
  function findGrant(id) {
    const grant = grants.get(String(id));
    if (!grant) throw fail(404, 'no such copy');
    return grant;
  }

  /** The client id in a body, checked for its shape (400 when it is not one). */
  function clientOf(body) {
    const c = body && body.client;
    if (typeof c !== 'string' || !CLIENT_RE.test(c)) throw fail(400, 'the client id is missing or not valid');
    return c;
  }

  /** Refuses (423) while a guest turn runs. The guest-turn lock in index.js refuses the PM first; this is the same rule at the module. */
  function refuseDuringGuestTurn() {
    const turn = ctx.pm && typeof ctx.pm.guestTurn === 'function' ? ctx.pm.guestTurn() : null;
    if (turn) throw fail(423, 'locked: guest turn');
  }

  /** Drops expired tokens, so the list stays short. */
  function pruneTokens() {
    const now = Date.now();
    for (const [token, t] of tokens) if (now >= t.expiresAt) tokens.delete(token);
  }

  /**
   * The PM hands over a key (the secret_copy tool). body: path, label and optionally doc (the chat, as for send_file). The file is
   * checked, read once to measure it (bytes and fingerprint), and its buffer is wiped. A grant is made in memory, an audit line
   * is written, and the card goes into the owner's chat through ctx.pm.secretCopy. Returns { ok, id, bytes, fingerprint } and nothing
   * else. A refusal is thrown with its status and written to the audit log.
   */
  function offer(body) {
    const b = body || {};
    const info = { path: typeof b.path === 'string' ? b.path : '', label: typeof b.label === 'string' ? b.label.trim().slice(0, LABEL_MAX) : '' };
    let buf = null;
    try {
      refuseDuringGuestTurn();
      const label = cleanLabel(b.label);
      info.label = label;
      const { realPath, st } = checkReadable(b.path, { remembered, secretsDir: config.secretsDir, home });
      buf = readChecked(realPath, st);
      if (!isUtf8(buf)) throw fail(400, 'the file is not UTF-8 text');
      const fingerprint = fingerprintOf(buf);
      const bytes = buf.length;
      const id = crypto.randomBytes(12).toString('hex');
      if (!ctx.pm || typeof ctx.pm.secretCopy !== 'function') throw fail(503, 'the Project Manager is not running');
      ctx.pm.secretCopy({ id, label, fingerprint, bytes }, b.doc);
      buf.fill(0);
      buf = null;
      const now = Date.now();
      grants.set(id, { id, path: info.path, realPath, label, fingerprint, bytes, createdAt: now, expiresAt: now + grantTtlMs, copies: 0 });
      while (grants.size > MAX_GRANTS) grants.delete(grants.keys().next().value);
      audit({ event: 'offer', path: info.path, label, fingerprint, copied: false });
      log(`secret copy ${id} handed to ${ownerName()}: ${label}`);
      return { ok: true, id, bytes, fingerprint };
    } catch (err) {
      if (buf) buf.fill(0);
      audit({ event: 'refuse', path: info.path, label: info.label, copied: false, reason: err.message });
      throw err;
    }
  }

  /**
   * Makes a one-time token for a grant (the app asks for one each time the owner clicks Copy). body: client, the page's id. The token
   * lives for tokenTtlMs and is bound to that client. Returns { token, expiresAt }. Refused with 404 for an unknown grant and 410 for
   * an expired one.
   */
  function mint(grantId, body) {
    const grant = findGrant(grantId);
    const client = clientOf(body);
    if (expired(grant)) throw fail(410, EXPIRED_TEXT);
    pruneTokens();
    while (tokens.size >= MAX_TOKENS) tokens.delete(tokens.keys().next().value);
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + tokenTtlMs;
    tokens.set(token, { grantId: grant.id, client, expiresAt });
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  }

  /**
   * Gives the value for a token. body: token and client. The token is taken out of the list at once, so it is spent whatever
   * happens next. Then: a wrong client is 403; an expired token, a spent or unknown one, or a grant that is gone is 410; an
   * expired grant is 410. The file is checked again (the allowlist, and that its real path is the one handed over), and its
   * fingerprint must still match (409 if the file changed). Returns { value, bytes, fingerprint }. The value is in this answer
   * only; nothing else gets it.
   */
  function reveal(body) {
    const b = body || {};
    const token = typeof b.token === 'string' ? b.token : '';
    const entry = tokens.get(token);
    tokens.delete(token);
    if (!entry || Date.now() >= entry.expiresAt) throw fail(410, SPENT_TEXT);
    const grant = grants.get(entry.grantId);
    if (!grant) throw fail(410, SPENT_TEXT);
    const refuse = (err) => {
      audit({ event: 'reveal-refused', path: grant.path, label: grant.label, fingerprint: grant.fingerprint, copied: false, reason: err.message });
      return err;
    };
    if (b.client !== entry.client) throw refuse(fail(403, 'this copy link belongs to another page'));
    if (expired(grant)) throw refuse(fail(410, EXPIRED_TEXT));
    let buf = null;
    try {
      const { realPath, st } = checkReadable(grant.path, { remembered, secretsDir: config.secretsDir, home });
      if (realPath !== grant.realPath) throw fail(409, CHANGED_TEXT);
      buf = readChecked(realPath, st);
      if (buf.length !== grant.bytes || fingerprintOf(buf) !== grant.fingerprint) throw fail(409, CHANGED_TEXT);
      if (!isUtf8(buf)) throw fail(409, CHANGED_TEXT);
      const value = textOf(buf);
      grant.copies += 1;
      audit({ event: 'copy', path: grant.path, label: grant.label, fingerprint: grant.fingerprint, copied: true });
      log(`secret copy ${grant.id} copied (fingerprint ${grant.fingerprint})`);
      bus.emit('secretcopy.state', { id: grant.id, copies: grant.copies, expired: expired(grant) });
      return { value, bytes: grant.bytes, fingerprint: grant.fingerprint };
    } catch (err) {
      throw refuse(err);
    } finally {
      if (buf) buf.fill(0);
    }
  }

  /** The grants still in memory, for the app's snapshot: { [grantId]: { copies, expired } }. No path, no value. */
  function states() {
    const out = {};
    for (const g of grants.values()) out[g.id] = { copies: g.copies, expired: expired(g) };
    return out;
  }

  /** Shutdown: forgets the grants and the tokens. Nothing here holds a timer. */
  function close() {
    tokens.clear();
    grants.clear();
  }

  return { offer, mint, reveal, remember, states, close };
}

module.exports = { create, checkReadable, secretsRootOf, GRANT_TTL_MS, TOKEN_TTL_MS, MAX_BYTES, MAX_GRANTS, MAX_TOKENS };
