'use strict';
// Wrappit pages for the guest view (server/guest.js). It decides which of the owner's wrappit pages a guest may see, and rewrites
// the text of a doc so that no owner link, no secret token and no page the owner has not shared reaches a guest. the owner shares a page
// with share(), which runs `wrappit page share <name> link --viewers read` (read-only, never viewers write) and keeps the
// approval in <home>/guest/pages.json. The listing from `wrappit page list` is cached for 30 seconds.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const store = require('./store');
const { ownerName } = require('./local');

// How long a listing of the pages is kept, how long wrappit may take, and the most output one run may give.
const LIST_TTL_MS = 30 * 1000;
// A failed listing is remembered this long, so a bad wrappit is not run again for every guest request.
const FAIL_TTL_MS = 30 * 1000;
const RUN_MS = 30 * 1000;
const MAX_OUT = 4 * 1024 * 1024;

// The refusal when a test run would reach the real wrappit (the same rule as docs.js testRefusal).
const REAL_WRAPPIT_REFUSED = 'refusing to run the real wrappit in a test environment (set ANVIL_WRAPPIT_BIN to a stub)';
// The folder of the test stubs (test/fake), next to the server's own folder.
const TEST_FAKE_DIR = path.resolve(__dirname, '..', 'test', 'fake');

// A page name that `wrappit page share` takes.
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,80}$/;
// A read-only shared link: https://pages.wrappit.dev/<token>/ (the slash at the end is optional).
const SHARED_URL_RE = /^https:\/\/pages\.wrappit\.dev\/([A-Za-z0-9_-]{20,64})\/?$/;
// Any wrappit link or host mention in a text: an https URL on wrappit.dev (or a subdomain), or a bare host with a path.
// There is no boundary before the match on purpose: a wrappit link glued to a word is still caught.
const WRAPPIT_RE = /https?:\/\/(?:[a-z0-9-]+\.)*wrappit\.dev(?![a-z0-9-])[^\s<>"'`()[\]{}]*|(?:[a-z0-9-]+\.)*wrappit\.dev[/?#][^\s<>"'`()[\]{}]*/gi;

// A look-alike of a Wrappit host in a doc's text: the dots, dashes, percent escapes and zero-width characters that a plain
// match misses. Each whitespace-separated token is normalised (NFKC, percent-decoded, look-alike dots and dashes made plain,
// format characters removed) and then checked for the host. Such a token is hidden like an owner link.
const LOOKALIKE_DOT_RE = /[\u3002\uFF0E\uFF61\u2024\uFE52]/g;
const LOOKALIKE_DASH_RE = /[\u2010\u2011\u2012\u2013\u2014\u2212\uFE58\uFE63\uFF0D]/g;
const LOOKALIKE_HOST_RE = /wrappit\.dev|pageswrappit/i;

/** True when a token of a doc's text looks like a Wrappit host once it is normalised (see above). */
function lookalikeHost(token) {
  let s = String(token).normalize('NFKC');
  try {
    s = decodeURIComponent(s);
  } catch (e) {
    s = s.replace(/%2e/gi, '.');
  }
  s = s.normalize('NFKC').replace(LOOKALIKE_DOT_RE, '.').replace(LOOKALIKE_DASH_RE, '-').replace(/\p{Cf}/gu, '');
  return LOOKALIKE_HOST_RE.test(s);
}

// What a guest reads in place of anything the owner has not shared.
const NOT_SHARED = `${ownerName()} hasn't shared this page yet`;
const NOT_SHARED_WRITE = `${ownerName()} hasn't shared this page for reading yet`;

/**
 * Why a test run must not run wrappit, or null when it may. In a test run (node's test runner sets NODE_TEST_CONTEXT, NODE_ENV
 * is 'test', or the env has ANVIL_TEST) only a stub may run: ANVIL_WRAPPIT_BIN must be set, must not be the bare name
 * 'wrappit' (the real CLI on the PATH), and a file called 'wrappit' must sit under the temp folder or test/fake.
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
 * True only for exactly https://pages.wrappit.dev/<20-64 token characters>/ (the slash optional). This is the only wrappit
 * link a guest is ever given: no owner link, other host, port, query or odd spelling passes.
 */
function isSafeHref(href) {
  if (typeof href !== 'string') return false;
  let u;
  try {
    u = new URL(href);
  } catch (e) {
    return false;
  }
  return u.protocol === 'https:' && href === `https://pages.wrappit.dev${u.pathname}` && /^\/[A-Za-z0-9_-]{20,64}\/?$/.test(u.pathname);
}

/**
 * Reads `wrappit page list` output: one line per page, `name  private|link  size  project  [viewers can save]  [url]`.
 * Lines that do not look like that (headers, blank lines) are skipped. A url is kept only when it is a valid shared link.
 */
function parseList(stdout) {
  const out = [];
  for (const raw of String(stdout || '').split('\n')) {
    const line = raw.trim();
    const m = /^(\S+)\s+(private|link)\b/.exec(line);
    if (!m || !NAME_RE.test(m[1])) continue;
    const found = m[2] === 'link' ? /https:\/\/\S+/.exec(line) : null;
    const url = found && isSafeHref(found[0]) ? found[0] : null;
    out.push({ name: m[1], state: m[2], url, viewersWrite: /viewers can save/.test(line) });
  }
  return out;
}

/** A piece of text that must not show anything: the placeholder text, with the reference that was blocked. */
function blockedPiece(text, ref) {
  return { text, blocked: true, ref };
}

/** A piece of text that links to a shared page. The href is checked again here, so a bad one turns into a blocked piece. */
function linkPiece(name, href, ref) {
  if (!isSafeHref(href)) return blockedPiece(NOT_SHARED, { kind: 'owner', name: null, url: null, viewersWrite: false });
  return { text: name, link: { href, name }, ref };
}

/** The reference for any wrappit link that is not a shared read-only page. Its url is never kept, since it holds a secret. */
function ownerRef() {
  return { kind: 'owner', name: null, url: null, viewersWrite: false };
}

/** Escapes a string for use inside a regex. */
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Builds the guest-pages module. config supplies home (the data folder) and env (ANVIL_WRAPPIT_BIN). opts (for tests): log,
 * now (a clock in ms) and run (bin, args, runOpts) -> Promise<{stdout}>, which replaces the real wrappit. Returns
 * { listPages, share, sharedUrlFor, pageRefs, rewriteText }. The last three read the last listing, so the caller awaits
 * listPages() before it rewrites or looks through a doc.
 */
function create(opts = {}) {
  const config = opts.config;
  const env = config.env || process.env;
  const log = (msg) => (typeof opts.log === 'function' ? opts.log(msg) : console.log(`[anvil] ${msg}`));
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const bin = env.ANVIL_WRAPPIT_BIN || 'wrappit';
  const guestDirPath = path.join(config.home, 'guest');
  const pagesFile = path.join(guestDirPath, 'pages.json');
  const runner = typeof opts.run === 'function' ? opts.run : realRun;

  let cache = null; // { at, list }: the last `wrappit page list`
  let inflight = null; // the listing being run now: concurrent callers share it
  let failure = null; // { at, err }: the last listing that failed, kept FAIL_TTL_MS
  let approved = null; // pages.json, read the first time it is needed
  let nameCache = { list: undefined, re: null }; // the whole-name regex for the last listing

  /** Runs the real wrappit with an args array (never a shell). A test run may only use a stub (see testRefusal). */
  function realRun(runBin, args, runOpts) {
    const refusal = testRefusal(env);
    if (refusal) return Promise.reject(new Error(refusal));
    fs.mkdirSync(guestDirPath, { recursive: true });
    const what = args.slice(0, 2).join(' ');
    return new Promise((resolve, reject) => {
      execFile(runBin, args, { cwd: runOpts.cwd, timeout: runOpts.timeout, maxBuffer: MAX_OUT }, (err, stdout) => {
        // The error text never carries wrappit's output, since that can hold a link token.
        if (err) reject(new Error(err.killed ? `wrappit ${what} did not finish within 30 seconds` : `wrappit ${what} failed`));
        else resolve({ stdout: String(stdout) });
      });
    });
  }

  /** The options of every wrappit run: the guest folder is its cwd, so wrappit keeps its state there. */
  function runOptions() {
    return { cwd: guestDirPath, timeout: RUN_MS };
  }

  /**
   * The owner's approvals from pages.json, by page name. The file is read once. A broken file throws, so nothing is shared
   * over it.
   */
  function approvals() {
    if (!approved) {
      const data = store.readJson(pagesFile, {});
      approved = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    }
    return approved;
  }

  /** The approved shared link for a page name, as { url }, or null. Only a valid shared link is ever returned. */
  function approvedFor(name) {
    const map = approvals();
    if (!Object.prototype.hasOwnProperty.call(map, name)) return null;
    const rec = map[name];
    return rec && isSafeHref(rec.url) ? { url: rec.url } : null;
  }

  /** The last listing: possibly older than 30 seconds, or null before the first one. */
  function known() {
    return cache ? cache.list : null;
  }

  /** The page with this name in the last listing, or undefined. */
  function listedNamed(name) {
    const list = known();
    return list ? list.find((e) => e.name === name) : undefined;
  }

  /**
   * The wrappit pages, from `wrappit page list`, as [{name, state: 'private'|'link', url|null, viewersWrite}]. The url is
   * the shared link (null for a private page). Cached for 30 seconds.
   */
  async function listPages(opts = {}) {
    if (!opts.fresh) {
      if (cache && now() - cache.at < LIST_TTL_MS) return cache.list;
      if (failure && now() - failure.at < FAIL_TTL_MS) throw failure.err;
      if (inflight) return inflight;
    }
    return startListing();
  }

  /**
   * Starts one run of `wrappit page list` and makes it the one in flight, so callers that ask while it runs share it. A fresh
   * run (share's check after a change) starts even when another is in flight.
   */
  function startListing() {
    const p = runListing();
    inflight = p;
    const clear = () => {
      if (inflight === p) inflight = null;
    };
    p.then(clear, clear);
    return p;
  }

  /** Runs `wrappit page list` and keeps the answer, or the failure for FAIL_TTL_MS. */
  async function runListing() {
    try {
      const { stdout } = await runner(bin, ['page', 'list'], runOptions());
      cache = { at: now(), list: parseList(stdout) };
      failure = null;
      return cache.list;
    } catch (err) {
      failure = { at: now(), err };
      throw err;
    }
  }

  /**
   * Shares one of the owner's pages read-only: runs `wrappit page share <name> link --viewers read`, checks the listing shows it
   * as a read-only link, and records the link in pages.json. Refuses a name that is not a page in the listing or that
   * does not look like a page name. Never shares with viewers write.
   */
  async function share(name, shareOpts = {}) {
    if (shareOpts.readOnly === false) throw new Error('only read-only sharing is allowed');
    if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error('that is not a page name wrappit can share');
    const map = approvals(); // a broken pages.json stops the share before wrappit runs
    cache = null;
    const before = (await listPages()).find((e) => e.name === name);
    if (!before) throw new Error('there is no wrappit page with that name');
    await runner(bin, ['page', 'share', name, 'link', '--viewers', 'read'], runOptions());
    cache = null;
    // The check after the change reads a fresh listing, never one that was in flight before it.
    const after = (await listPages({ fresh: true })).find((e) => e.name === name);
    if (!after || after.state !== 'link' || after.viewersWrite || !after.url) throw new Error(`wrappit did not share ${name} read-only`);
    map[name] = { url: after.url, at: new Date(now()).toISOString() };
    store.writeJson(pagesFile, map);
    log(`guest: page ${name} is shared read-only`);
    return { name, url: after.url };
  }

  /**
   * The url a guest may be given for a page name, or null. A page listed as a read-only link gives its live url. A page
   * listed as viewers-write gives nothing. Otherwise the approval in pages.json is used.
   */
  function sharedUrlFor(name) {
    if (typeof name !== 'string' || !NAME_RE.test(name)) return null;
    const e = listedNamed(name);
    if (e && e.state === 'link') return !e.viewersWrite && e.url ? e.url : null;
    // Listed as private: an approval from before is kept on file but not used, so the page is not linked until shared again.
    if (e && e.state === 'private') return null;
    const ok = approvedFor(name);
    return ok ? ok.url : null;
  }

  /**
   * A regex for whole page names (case-sensitive, 6+ characters, with a hyphen) in the last listing, or null when there are
   * none. A name must not sit next to a letter, digit or hyphen.
   */
  function nameRegex() {
    const list = known();
    if (nameCache.list !== list) {
      const names = (list || []).map((e) => e.name).filter((n) => n.length >= 6 && n.includes('-')).sort((a, b) => b.length - a.length);
      const re = names.length ? new RegExp(`(?<![a-z0-9-])(?:${names.map(escapeRe).join('|')})(?![a-z0-9-])`, 'g') : null;
      nameCache = { list, re };
    }
    return nameCache.re;
  }

  /** What a page name becomes in a guest's view: a link when shared read-only, otherwise a placeholder. */
  function namePiece(name) {
    const e = listedNamed(name);
    if (e && e.state === 'link' && e.viewersWrite) {
      return blockedPiece(NOT_SHARED_WRITE, { kind: 'shared', name, url: null, viewersWrite: true });
    }
    if (e && e.state === 'link' && e.url) {
      return linkPiece(name, e.url, { kind: 'shared', name, url: e.url, viewersWrite: false });
    }
    // A page listed as private is never linked from an old approval (see sharedUrlFor).
    const ok = e ? null : approvedFor(name);
    if (ok) return linkPiece(name, ok.url, { kind: 'shared', name, url: ok.url, viewersWrite: false });
    return blockedPiece(NOT_SHARED, { kind: 'private', name, url: null, viewersWrite: false });
  }

  /**
   * What a wrappit link in a text becomes. A read-only shared link from the listing becomes a link to its page. Any other
   * wrappit link (owner, unknown token, viewers-write) is blocked.
   */
  function wrappitPiece(raw) {
    const shape = SHARED_URL_RE.exec(raw);
    if (shape) {
      const e = (known() || []).find((x) => x.url && SHARED_URL_RE.exec(x.url)[1] === shape[1]);
      if (e && e.viewersWrite) return blockedPiece(NOT_SHARED_WRITE, { kind: 'shared', name: e.name, url: null, viewersWrite: true });
      if (e) return linkPiece(e.name, e.url, { kind: 'shared', name: e.name, url: e.url, viewersWrite: false });
    }
    return blockedPiece(NOT_SHARED, ownerRef());
  }

  /** The plain text between wrappit links, with the page names in it turned into links or placeholders. */
  function plainPieces(seg) {
    const re = nameRegex();
    if (!re) return [{ text: seg }];
    const out = [];
    let last = 0;
    for (const m of seg.matchAll(re)) {
      if (m.index > last) out.push({ text: seg.slice(last, m.index) });
      out.push(namePiece(m[0]));
      last = m.index + m[0].length;
    }
    if (last < seg.length) out.push({ text: seg.slice(last) });
    return out;
  }

  /** Splits a text into pieces: wrappit links first, then the plain text between them. Always at least one piece. */
  function scanText(src) {
    // The spans to hide: every plain wrappit match, and every token that is a look-alike of the host. Overlaps are merged.
    const spans = [];
    for (const m of src.matchAll(WRAPPIT_RE)) spans.push([m.index, m.index + m[0].length]);
    for (const m of src.matchAll(/\S+/g)) if (lookalikeHost(m[0])) spans.push([m.index, m.index + m[0].length]);
    spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const merged = [];
    for (const sp of spans) {
      const prev = merged[merged.length - 1];
      if (prev && sp[0] < prev[1]) prev[1] = Math.max(prev[1], sp[1]);
      else merged.push([sp[0], sp[1]]);
    }
    const out = [];
    let last = 0;
    for (const [a, b] of merged) {
      if (a > last) out.push(...plainPieces(src.slice(last, a)));
      out.push(wrappitPiece(src.slice(a, b)));
      last = b;
    }
    if (last < src.length) out.push(...plainPieces(src.slice(last)));
    return out.length ? out : [{ text: '' }];
  }

  /**
   * Rewrites one text for a guest: [{text, link?: {href, name}, blocked?: true}]. Concatenating the text fields gives what
   * the guest reads. Only a read-only shared link is ever a link. Nothing else from wrappit is shown.
   */
  function rewriteText(text) {
    return scanText(typeof text === 'string' ? text : '').map(({ ref, ...piece }) => piece);
  }

  /**
   * Every wrappit reference in a list of texts, deduped: [{kind: 'shared'|'private'|'owner', name, url, viewersWrite}].
   * 'shared' with viewersWrite true is a page that lets viewers save (its url is withheld). 'owner' is any wrappit link the owner
   * has not shared, with no name and no url.
   */
  function pageRefs(texts) {
    const seen = new Set();
    const out = [];
    for (const text of Array.isArray(texts) ? texts : []) {
      for (const piece of scanText(typeof text === 'string' ? text : '')) {
        if (!piece.ref) continue;
        const key = JSON.stringify([piece.ref.kind, piece.ref.name, piece.ref.url, piece.ref.viewersWrite]);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ ...piece.ref });
      }
    }
    return out;
  }

  return { listPages, share, sharedUrlFor, pageRefs, rewriteText };
}

module.exports = { create, testRefusal };
