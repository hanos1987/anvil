'use strict';
// Guest share: a friend the owner invites into one doc tree. This file keeps the invites (only a hash of each token is saved), the
// guest's notes, the audit log and the rate limits. It runs the guest's own small server on 127.0.0.1 (its own port and its
// own route table, which is an allowlist: any path or method not in GUEST_ROUTES gets 403). It also gives the owner's app the routes
// to make invites, read the review tray, and approve or reject notes. A guest only ever sees a cut-down copy of the doc
// tree (sanitizeBlock), and the Wrappit page links in it go through server/guest-pages.js. The guest's chat goes to the owner's
// main PM (pm.sendGuest) behind the gates in this file; server/guest-chat.js keeps the chat and activity files.
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const net = require('net');
const { EventEmitter } = require('events');
const core = require('./doccore');
const store = require('./store');
const { Reply } = require('./doclinks');
const pagesModule = require('./guest-pages');
const chatLib = require('./guest-chat');
const { ownerName, ownerLabel } = require('./local');

const { fail } = core;
// Time units in milliseconds.
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Invites: the default and the most days, and the least (one hour).
const DEFAULT_DAYS = 7;
const MAX_DAYS = 30;
const MIN_DAYS = 1 / 24;
const NAME_MAX = 40;
// Notes: the text and quote limits, and the most notes one invite keeps, and the most the server keeps. The pace limits
// of an invite are LIMIT_DEFAULTS; the owner may change them, up to LIMIT_CEILINGS (hard ceilings the server never passes).
const TEXT_MAX = 1000;
const NEWLINE_MAX = 12;
const QUOTE_MAX = 200;
const NOTES_PER_INVITE_MAX = 500;
const NOTES_ALL_MAX = 5000;
// The pace of an invite. Chat is off until the owner turns it on for that invite. The chat limits have a floor as well as a ceiling.
const LIMIT_DEFAULTS = {
  notesPerMin: 6,
  notesPerHour: 30,
  notesPerDay: 100,
  dictatedPerDay: 20,
  maxPending: 50,
  chatEnabled: false,
  chatPerHour: 12,
  chatPerDay: 30,
  chatMaxChars: 1000,
  chatCooldownSec: 5,
};
const LIMIT_CEILINGS = {
  notesPerMin: 20,
  notesPerHour: 200,
  notesPerDay: 500,
  dictatedPerDay: 100,
  maxPending: 100,
  chatPerHour: 60,
  chatPerDay: 200,
  chatMaxChars: 2000,
  chatCooldownSec: 120,
};
const LIMIT_FLOORS = { chatMaxChars: 1, chatCooldownSec: 2 };
// The most chat messages all guests together may send in one day (ANVIL_GUEST_CHAT_PER_DAY, default 100).
const CHAT_PER_DAY_ALL = 100;
const CHAT_PER_DAY_ALL_MAX = 10000;
// A note body is a small JSON object. Anything bigger is a 413.
const BODY_MAX = 8 * 1024;
// Long-poll: how long a doc request waits for a change, and how many may wait at once for one invite.
const POLL_MS = 20 * 1000;
const POLLS_PER_INVITE = 4;
// Auth failures per client address: this many in the window, then a block for the block time.
const AUTH_FAILS_MAX = 10;
const AUTH_WINDOW_MS = 10 * MINUTE;
const AUTH_BLOCK_MS = 10 * MINUTE;
// Every unauthenticated failure, from all addresses together, per minute. Past it, a failure is answered 429 with no audit line.
const AUTH_FAILS_ALL_PER_MIN = 600;
// Each per-key Map (auth failures, audit throttle, note times, view log) keeps at most this many keys, oldest dropped first.
const MAP_MAX = 10000;
// How often the audit log notes a guest's doc view (the first one in an hour), and how often lastUsed is saved.
const VIEW_LOG_MS = HOUR;
const LAST_USED_SAVE_MS = MINUTE;
// Forbidden and rate-limit lines in the audit log are written at most once a minute per key.
const THROTTLE_MS = MINUTE;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/i;
const NAME_COLOR_RE = /^[a-z0-9]{1,20}$/i;
// The marks a guest keeps. Comment anchors and anything else are dropped.
const KEEP_MARKS = ['bold', 'italic', 'strike', 'code', 'highlight'];
// The statuses a guest sees on their own notes. Rejected and withdrawn notes are not shown at all (they disappear).
const SHOWN_STATUSES = ['pending', 'approved'];
const PLACEHOLDER = `${ownerName()} hasn't shared this page yet`;
const HIDDEN_BLOCK = '[not shown to guests]';
const HIDDEN_LINK = '[link hidden]';
// The one host and path shape a read-only shared page link may have (guest-pages.js makes these).
const SHARED_HOST = 'pages.wrappit.dev';
const SHARED_PATH_RE = /^\/[A-Za-z0-9_-]{20,64}\/?$/;
// Any Wrappit address at all, so one that slipped past guest-pages.js is hidden too.
const WRAPPIT_RE = /\S*wrappit\.dev\S*/gi;
const PICTURE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
// The three static files the guest page loads. Fixed: no part of a request path is joined into a file path.
const APP_DIR = path.resolve(__dirname, '..', 'app', 'guest');
const STATIC = {
  '/g/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/g/guest.js': { file: 'guest.js', type: 'application/javascript; charset=utf-8' },
  '/g/guest.css': { file: 'guest.css', type: 'text/css; charset=utf-8' },
};
// Sent on every response of the guest server.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
};
// The answers that never say why: one body for every auth failure, and one for every route that is not allowed.
const UNAUTHORIZED = { error: 'unauthorized' };
const NOT_ALLOWED = { error: 'not allowed' };
// What a paused guest gets from every call but /g/api/me.
const PAUSED_BODY = { error: 'paused', message: `${ownerName()} has paused your access for now.` };

/** The ISO time text of a millisecond time. */
const iso = (ms) => new Date(ms).toISOString();

/** True for a plain object (not null, not an array). */
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The SHA-256 of a token, as hex. Only this is ever saved. */
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

/** A new invite token: 32 random bytes as base64url (43 characters). It is shown once and never saved. */
const newToken = () => crypto.randomBytes(32).toString('base64url');

/** A new invite id: inv- and 8 hex digits. */
const newInviteId = () => `inv-${crypto.randomBytes(4).toString('hex')}`;

/** A new note id: n- and 10 hex digits. */
const newNoteId = () => `n-${crypto.randomBytes(5).toString('hex')}`;

/**
 * Text as it is kept: line ends made plain, control characters taken out (a newline stays when keepNewlines is true),
 * and the ends trimmed.
 */
function cleanText(value, keepNewlines) {
  const plain = String(value).replace(/\r\n?/g, '\n');
  const cut = keepNewlines ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g;
  return plain.replace(cut, '').trim();
}

/** A guest's note text: 1 to 1000 characters with at most 12 new lines. Anything else is a 400. */
function checkNoteText(value) {
  if (typeof value !== 'string') throw fail(400, 'text must be text');
  const text = cleanText(value, true);
  if (text.length < 1 || text.length > TEXT_MAX) throw fail(400, `text must be 1 to ${TEXT_MAX} characters`);
  if ((text.match(/\n/g) || []).length > NEWLINE_MAX) throw fail(400, `text may have at most ${NEWLINE_MAX} new lines`);
  return text;
}

/** True when a link is a read-only shared Wrappit page: https, the one host, and a token-only path. */
function safeHref(href) {
  if (typeof href !== 'string') return false;
  let u;
  try {
    u = new URL(href);
  } catch (e) {
    return false;
  }
  return u.protocol === 'https:' && u.host === SHARED_HOST && u.username === '' && u.password === '' && u.search === '' && u.hash === '' && SHARED_PATH_RE.test(u.pathname);
}

/** The marks a guest keeps from a text node: the plain ones, and a highlight with its colour when the colour is plain. */
function cleanMarks(list) {
  const out = [];
  for (const m of Array.isArray(list) ? list : []) {
    if (!isObj(m) || !KEEP_MARKS.includes(m.type)) continue;
    if (m.type !== 'highlight') {
      out.push({ type: m.type });
      continue;
    }
    const color = isObj(m.attrs) ? m.attrs.color : undefined;
    const plain = typeof color === 'string' && (COLOR_RE.test(color) || NAME_COLOR_RE.test(color));
    out.push(plain ? { type: 'highlight', attrs: { color } } : { type: 'highlight' });
  }
  return out;
}

/**
 * The guest-safe nodes for one piece of text. rewrite(text) is guest-pages.js rewriteText: it splits the text where a
 * Wrappit page is named. A shared link keeps its href (re-checked here); a blocked page gets the placeholder and a
 * pageBlocked mark; any other Wrappit address left in the text is hidden.
 */
function textNodes(text, marks, rewrite) {
  return nodesFromPieces(rewrite(String(text || '')), marks);
}

/** Guest nodes for rewrite pieces, each piece with the given marks (a shared link keeps its pageLink mark). */
function nodesFromPieces(pieces, marks) {
  const out = [];
  for (const piece of pieces) {
    let words = piece.text === undefined || piece.text === null ? '' : String(piece.text);
    const keep = marks.slice();
    if (piece.link && safeHref(piece.link.href)) {
      keep.push({ type: 'pageLink', attrs: { href: piece.link.href, name: String(piece.link.name || '') } });
    } else {
      if (piece.link) words = PLACEHOLDER;
      if (piece.link || piece.blocked) keep.push({ type: 'pageBlocked', attrs: {} });
      words = words.replace(WRAPPIT_RE, HIDDEN_LINK);
    }
    if (words) out.push(keep.length ? { type: 'text', text: words, marks: keep } : { type: 'text', text: words });
  }
  return out;
}

/**
 * The guest nodes for a run of sibling text nodes. The run is rewritten as one text, so a Wrappit address or a page name cut
 * across marks (bold, italic, a comment anchor) is still found. If the joined text names a Wrappit reference, the whole run
 * becomes unmarked text from the rewritten pieces: its marks are lost, which is fine. Otherwise each node keeps its marks.
 */
function textRunNodes(run, rewrite) {
  const joined = run.map((c) => String(c.text || '')).join('');
  const pieces = rewrite(joined);
  const touched = pieces.some((p) => p.link || p.blocked) || /wrappit/i.test(joined) || /wrappit/i.test(pieces.map((p) => p.text || '').join(''));
  if (touched) return nodesFromPieces(pieces, []);
  return run.flatMap((c) => textNodes(c.text, c.marks, rewrite));
}

/** The text of a title or a note, as a guest may see it: the same rules as textNodes, joined into plain text. */
function shown(text, rewrite) {
  return textNodes(text, [], rewrite).map((n) => n.text).join('');
}

// Strokes: at most this many on a picture, and this many points on a pen stroke. Only the fields a stroke uses are kept.
const STROKES_MAX = 200;
const POINTS_MAX = 2000;
const STROKE_KINDS = ['pen', 'arrow', 'box'];

/** A number that is finite and between 0 and 1 (the strokes' coordinates are kept inside the picture). */
const unitNumber = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

/**
 * The strokes of a picture for a guest. Each stroke is rebuilt from its own fields: an id, a hex colour, a width, a kind
 * (pen, arrow or box), and numbers only (a pen's points as [x, y] pairs, an arrow's and a box's four numbers). Anything
 * else is dropped, and the list is capped. Returns the cleaned list.
 */
function cleanStrokes(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const s of list.slice(0, STROKES_MAX)) {
    if (!isObj(s) || typeof s.id !== 'string' || !core.isBlockId(s.id)) continue;
    if (typeof s.c !== 'string' || !COLOR_RE.test(s.c)) continue;
    if (typeof s.w !== 'number' || !Number.isFinite(s.w) || s.w <= 0 || s.w > 1) continue;
    if (!STROKE_KINDS.includes(s.k)) continue;
    const base = { id: s.id, c: s.c, w: s.w, k: s.k };
    if (s.k === 'pen') {
      if (!Array.isArray(s.p) || s.p.length < 1 || s.p.length > POINTS_MAX) continue;
      if (!s.p.every((pt) => Array.isArray(pt) && pt.length === 2 && unitNumber(pt[0]) && unitNumber(pt[1]))) continue;
      out.push({ ...base, p: s.p.map((pt) => [pt[0], pt[1]]), points: s.p.length });
    } else {
      const key = s.k === 'arrow' ? 'a' : 'r';
      if (!Array.isArray(s[key]) || s[key].length !== 4 || !s[key].every(unitNumber)) continue;
      out.push({ ...base, [key]: s[key].slice() });
    }
  }
  return out;
}

/** The attributes a guest keeps on a node. Pictures keep their asset, alt text, size and strokes; nothing else on a picture. */
function keptAttrs(node, rewrite) {
  const a = isObj(node.attrs) ? node.attrs : {};
  if (node.type === 'docImage') {
    const out = { asset: a.asset, alt: shown(a.alt || '', rewrite), w: a.w, h: a.h, strokes: cleanStrokes(a.strokes) };
    if (a.animated === true) out.animated = true;
    return out;
  }
  if (node.type === 'heading') return { level: a.level };
  if (node.type === 'taskItem') return { checked: a.checked === true };
  return null;
}

/** One node for a guest: its type, kept attributes, and its children. Text children go through textNodes. */
function sanitizeNode(node, rewrite) {
  const out = { type: node.type };
  const attrs = keptAttrs(node, rewrite);
  if (attrs) out.attrs = attrs;
  if (Array.isArray(node.content)) {
    out.content = [];
    // Sibling text nodes are handled as one run (see textRunNodes); any other child ends the run.
    let run = [];
    const flush = () => {
      if (run.length) out.content.push(...textRunNodes(run, rewrite));
      run = [];
    };
    for (const child of node.content) {
      if (child.type === 'text') {
        run.push({ text: child.text, marks: cleanMarks(child.marks) });
      } else {
        flush();
        out.content.push(sanitizeNode(child, rewrite));
      }
    }
    flush();
  }
  return out;
}

/**
 * One top-level block for a guest: { id, node }. No author, time, or comment. A video or folder block is shown as a
 * line saying it is not shown to guests.
 */
function sanitizeBlock(block, rewrite) {
  if (block.node.type === 'video' || block.node.type === 'folderLink') {
    return { id: block.id, node: { type: 'paragraph', content: [{ type: 'text', text: HIDDEN_BLOCK }] } };
  }
  return { id: block.id, node: sanitizeNode(block.node, rewrite) };
}

/**
 * A token bucket for each key: it holds `capacity` tokens and gets one back every refillMs / capacity. wait(key) is how
 * long until a token is free (0 when one is free now); take(key) uses one, and is only called after wait gave 0.
 */
function bucket(capacity, refillMs, now) {
  const keys = new Map();
  const level = (key) => {
    const t = now();
    let b = keys.get(key);
    if (!b) {
      b = { tokens: capacity, at: t };
      keys.set(key, b);
    }
    b.tokens = Math.min(capacity, b.tokens + ((t - b.at) * capacity) / refillMs);
    b.at = t;
    return b;
  };
  return {
    wait(key) {
      const b = level(key);
      return b.tokens >= 1 ? 0 : Math.ceil(((1 - b.tokens) * refillMs) / capacity);
    },
    take(key) {
      level(key).tokens -= 1;
    },
  };
}

/** Whole seconds for a Retry-After header, at least one. */
const secondsOf = (ms) => Math.max(1, Math.ceil(ms / 1000));

/**
 * The key for an address: an IPv4 address as it is (an IPv4-mapped IPv6 address too), an IPv6 address by its /64 (the first
 * four groups, since one customer usually has a whole /64). Null when the text is not an address.
 */
function ipKey(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s);
  if (mapped) s = mapped[1];
  if (net.isIPv4(s)) return s;
  if (!net.isIPv6(s) || s.includes('.')) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = 8 - left.length - right.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const groups = [...left, ...new Array(fill).fill('0'), ...right];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/** True for a loopback peer: 127.x.x.x (or mapped) and ::1. */
function isLoopback(addr) {
  return addr === '::1' || /^(::ffff:)?127\./.test(addr);
}

/**
 * The client address used for limits and the audit log. The socket's address, unless the peer is loopback and this server runs
 * behind our proxy (ANVIL_GUEST_PROXY=1): then the proxy's x-real-ip (nginx sets it, and only the first address in it counts).
 * Forwarding headers from any other peer are ignored, and so is any x-real-ip that is not an address.
 */
function clientIp(req, proxy) {
  const peer = req.socket && req.socket.remoteAddress ? String(req.socket.remoteAddress) : '';
  const peerKey = ipKey(peer.replace(/^::ffff:/, '')) || ipKey(peer);
  if (proxy && isLoopback(peer)) {
    const header = req.headers['x-real-ip'];
    const first = typeof header === 'string' ? header.split(',')[0] : '';
    const key = ipKey(first);
    if (key) return key;
  }
  return peerKey || 'unknown';
}

/**
 * Sets a key in a Map, then drops the oldest keys (a Map keeps insertion order) while it holds more than max. A key that is set
 * again moves to the newest end.
 */
function setBounded(map, key, value, max = MAP_MAX) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

/** The browser's user agent, plain, at most 120 characters. */
function userAgentOf(req) {
  return cleanText(String(req.headers['user-agent'] || ''), false).slice(0, 120);
}

/** The media type of a Content-Type header, without its parameters. */
function mediaTypeOf(header) {
  return String(header || '').split(';')[0].trim().toLowerCase();
}

/** The local calendar day of a millisecond time, as YYYY-MM-DD (the server's time zone). */
function dayOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Milliseconds from a time until the next local midnight. */
function untilTomorrow(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() - ms;
}

/**
 * The most chat messages all guests may send in one day, from ANVIL_GUEST_CHAT_PER_DAY (a whole number from 0 up to 10000).
 * Unset or not a number gives the default (100).
 */
function chatPerDayAllOf(env) {
  const raw = env.ANVIL_GUEST_CHAT_PER_DAY;
  if (raw === undefined || String(raw).trim() === '') return CHAT_PER_DAY_ALL;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return CHAT_PER_DAY_ALL;
  return Math.min(CHAT_PER_DAY_ALL_MAX, n);
}

/**
 * The limits an invite gets from the owner's values, on top of base: each one a whole number from 0 up to its hard ceiling
 * (bigger is clamped down, below 0 is 0). An unknown name, or a value that is not a number, is a 400.
 */
function limitsFrom(raw, base) {
  if (raw === undefined || raw === null) return { ...base };
  if (!isObj(raw)) throw fail(400, 'limits must be an object');
  const out = { ...base };
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'chatEnabled') {
      if (typeof v !== 'boolean') throw fail(400, 'chatEnabled must be true or false');
      out[k] = v;
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(LIMIT_CEILINGS, k)) throw fail(400, `unknown limit ${k}`);
    const numeric = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '');
    if (!numeric || !Number.isFinite(Number(v))) throw fail(400, `${k} must be a number`);
    const floor = LIMIT_FLOORS[k] === undefined ? 0 : LIMIT_FLOORS[k];
    out[k] = Math.min(LIMIT_CEILINGS[k], Math.max(floor, Math.floor(Number(v))));
  }
  return out;
}

/**
 * Reads a JSON object body of at most `limit` bytes. Gives 413 when it is bigger (checked on the length it declares, and
 * again as it arrives), 400 when it is not JSON or not an object. Resolves with the object.
 */
function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) return reject(fail(413, 'body too large'));
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        done = true;
        reject(fail(413, 'body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks).toString('utf8');
      let value = {};
      try {
        value = text.trim() ? JSON.parse(text) : {};
      } catch (e) {
        return reject(fail(400, 'invalid JSON'));
      }
      if (!isObj(value)) return reject(fail(400, 'the body must be a JSON object'));
      resolve(value);
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

/** Sends a JSON answer. The security headers are already set on the response. */
function send(res, status, body, extra = {}) {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), ...extra });
  res.end(text);
}

/**
 * The guest route table. Each route: method, the exact path pattern, and either `static` (a key of STATIC) or `fn`, which
 * gets the request context and returns [status, body], or writes the answer itself and returns nothing. Ids in the
 * patterns have their exact shape, so a malformed id is simply not allowed (403). `auth: false` routes need no token.
 */
const GUEST_ROUTES = [
  { method: 'GET', re: /^\/g\/$/, static: '/g/' },
  { method: 'GET', re: /^\/g\/guest\.js$/, static: '/g/guest.js' },
  { method: 'GET', re: /^\/g\/guest\.css$/, static: '/g/guest.css' },
  { method: 'GET', re: /^\/g\/api\/me$/, fn: 'me' },
  { method: 'GET', re: /^\/g\/api\/tree$/, fn: 'tree' },
  { method: 'GET', re: /^\/g\/api\/doc\/(doc-[0-9a-f]{12})$/, fn: 'doc' },
  { method: 'GET', re: /^\/g\/api\/asset\/(doc-[0-9a-f]{12})\/(asset-[0-9a-f]{12})$/, fn: 'asset' },
  { method: 'POST', re: /^\/g\/api\/notes$/, fn: 'postNote' },
  { method: 'DELETE', re: /^\/g\/api\/notes\/(n-[0-9a-f]{10})$/, fn: 'withdraw' },
  { method: 'GET', re: /^\/g\/api\/chat$/, fn: 'chatGet' },
  { method: 'POST', re: /^\/g\/api\/chat$/, fn: 'chatPost' },
  { method: 'DELETE', re: /^\/g\/api\/chat$/, fn: 'chatClear' },
];

/**
 * Builds the guest module. ctx is the shared context (config, bus, docs, log). opts (for tests): now() gives milliseconds,
 * setTimeout / clearTimeout for the long-poll timers, and pages replaces server/guest-pages.js.
 * Returns the admin routes (routes, for server/index.js), the guest server (startServer, close, handle), the owner's calls
 * (createInvite, revokeInvite, listInvites, listNotes, attention, markSeen, approveNote, rejectNote), and _internals for tests.
 */
function create(ctx, opts = {}) {
  const { config, docs } = ctx;
  const bus = ctx.bus || new EventEmitter();
  const log = (msg) => (typeof ctx.log === 'function' ? ctx.log(msg) : console.log(`[anvil] ${msg}`));
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const later = typeof opts.setTimeout === 'function' ? opts.setTimeout : (fn, ms) => setTimeout(fn, ms);
  const cancel = typeof opts.clearTimeout === 'function' ? opts.clearTimeout : (h) => clearTimeout(h);
  const pages = opts.pages || pagesModule.create({ config, log });
  // The main PM, read when it is needed (tests inject a fake). Guest notes never touch it; only the chat and the PM routes do.
  const pmOf = typeof opts.pm === 'function' ? opts.pm : () => ctx.pm;
  const envOf = config.env || process.env;
  const chatPerDayAll = chatPerDayAllOf(envOf);

  // The files: invites (with hashes, never tokens), notes, the audit log, the chats and the activity. All under <home>/guest.
  const dir = path.join(config.home, 'guest');
  const invitesFile = path.join(dir, 'invites.json');
  const notesFile = path.join(dir, 'notes.json');
  const auditFile = path.join(dir, 'audit.jsonl');
  const activityFile = path.join(dir, 'activity.json');

  let invites = [];
  let notes = [];
  let activity = [];
  // The chat of each invite, read when first used: { next, messages }. chatBroken marks an invite whose chat file is unreadable.
  const chats = new Map();
  const chatBroken = new Set();
  // The activity record of each invite's latest guest message that the PM has not answered yet (its id).
  const openActivity = new Map();
  // Set when the saved files could not be read at start. Nothing is written then (so nothing is overwritten), and no
  // invite works, since the list is empty.
  let loadError = null;
  let boundPort = null;
  let server = null;
  let lastSaved = 0;

  /** Reads the saved invites and notes at start. A broken file leaves the guest server shut and is never written over. */
  function load() {
    try {
      invites = store.readJson(invitesFile, []);
      notes = store.readJson(notesFile, []);
      activity = store.readJson(activityFile, []);
      if (!Array.isArray(invites) || !Array.isArray(notes) || !Array.isArray(activity)) throw new Error('the file is not a list');
      invites.forEach(normalizeInvite);
      // The per-minute and per-hour counts start from the notes saved, so a restart does not reset them.
      for (const n of notes) {
        const t = Date.parse(n.ts);
        if (Number.isFinite(t) && now() - t < HOUR) timesOf(n.invite).push(t);
      }
    } catch (err) {
      loadError = err.message;
      invites = [];
      notes = [];
      log(`guest: could not read the guest files, so no invite works until they are fixed (${err.message})`);
    }
  }

  /** Fills in the pace fields an invite saved before they existed: limits, paused, and the usage counters. */
  function normalizeInvite(inv) {
    try {
      inv.limits = limitsFrom(inv.limits, LIMIT_DEFAULTS);
    } catch (err) {
      inv.limits = { ...LIMIT_DEFAULTS };
    }
    inv.paused = inv.paused === true;
    const u = isObj(inv.usage) ? inv.usage : {};
    const c = isObj(u.chat) ? u.chat : {};
    inv.usage = {
      notes: Number(u.notes) || 0,
      dictated: Number(u.dictated) || 0,
      today: isObj(u.today) ? u.today : null,
      lastNoteAt: u.lastNoteAt || null,
      lastSeenAt: u.lastSeenAt || null,
      // The chat counters. hourTimes (the send times of the last hour) is kept here, not in the chat file, so clearing the
      // chat does not reset the limits.
      chat: {
        messages: Number(c.messages) || 0,
        today: isObj(c.today) ? c.today : null,
        lastChatAt: c.lastChatAt || null,
        hourTimes: Array.isArray(c.hourTimes) ? c.hourTimes.filter((x) => Number.isFinite(x)).slice(-200) : [],
      },
    };
  }

  /** Saves one of the lists. Refused when the files could not be read at start. */
  function save(file, list) {
    if (loadError) throw fail(500, 'the guest files could not be read at start, so nothing is saved');
    store.writeJson(file, list);
  }

  /**
   * Adds one line to the audit log: { ts, ev, ...fields }. Fields never carry a token or a hash (the names 'token' and
   * 'hash' are dropped if they show up). A failed write is logged and does not stop the request.
   */
  function audit(ev, fields = {}) {
    const row = { ts: iso(now()), ev };
    for (const [k, v] of Object.entries(fields)) {
      if (k === 'token' || k === 'hash' || v === undefined) continue;
      row[k] = v;
    }
    try {
      store.appendJsonl(auditFile, row);
    } catch (err) {
      log(`guest: could not write the audit log (${err.message})`);
    }
  }

  // Audit lines for things a guest can repeat again and again (forbidden routes, rate limits): at most one a minute per key.
  const throttled = new Map();
  /** Writes the audit line for key, unless one was written for it in the last minute. */
  function auditThrottled(key, ev, fields) {
    const t = now();
    const last = throttled.get(key);
    if (last !== undefined && t - last < THROTTLE_MS) return;
    setBounded(throttled, key, t);
    audit(ev, fields);
  }

  // Rate limits. Each takes an injectable clock (now) so the tests can move time. Every /g/api request counts against one
  // bucket per invite. The note limits are per invite and set by the owner (invite.limits); see paceCheck.
  const inviteRate = bucket(120, MINUTE, now);
  // When each invite's notes were made, for the per-minute and per-hour limits: the last hour only.
  const noteTimes = new Map();
  /** The times of one invite's notes in the last hour, oldest first. */
  function timesOf(invId) {
    const t = now();
    const list = (noteTimes.get(invId) || []).filter((x) => t - x < HOUR);
    setBounded(noteTimes, invId, list);
    return list;
  }

  // Auth failures per client address: the times of the recent ones, until when the address is blocked, and the audit state
  // (when a line was last written, and how many failures came since). Only failing requests are counted or blocked.
  const authFails = new Map();
  // Every failure, from all addresses together, per minute (a flood is answered cheaply, and writes nothing to the log).
  const authFailRate = bucket(AUTH_FAILS_ALL_PER_MIN, MINUTE, now);

  /** How long (ms) an address is blocked for auth failures, or 0 when it is not. */
  function blockedFor(ip) {
    const r = authFails.get(ip);
    return r && r.blockedUntil > now() ? r.blockedUntil - now() : 0;
  }

  /**
   * Counts one auth failure for an address, and blocks it after AUTH_FAILS_MAX in the window. The audit log gets at most one
   * auth.fail line per address per minute, with the count of the failures since the last line.
   */
  function noteAuthFail(ip, ua) {
    const t = now();
    let r = authFails.get(ip);
    if (!r) r = { times: [], blockedUntil: 0, lastAudit: null, unaudited: 0 };
    setBounded(authFails, ip, r);
    r.times = r.times.filter((x) => t - x < AUTH_WINDOW_MS);
    r.times.push(t);
    r.unaudited += 1;
    if (r.lastAudit === null || t - r.lastAudit >= THROTTLE_MS) {
      audit('auth.fail', { ip, ua, count: r.unaudited });
      r.unaudited = 0;
      r.lastAudit = t;
    }
    if (r.times.length >= AUTH_FAILS_MAX) {
      r.blockedUntil = t + AUTH_BLOCK_MS;
      r.times = [];
      auditThrottled(`block:${ip}`, 'ratelimit', { ip, ua, scope: 'auth' });
    }
  }

  /** The status of an invite now: revoked, expired, or active. */
  function statusOf(inv, t = now()) {
    if (inv.revoked) return 'revoked';
    return Date.parse(inv.expires) <= t ? 'expired' : 'active';
  }

  /**
   * The invite a token belongs to, or null. Every invite's hash is compared in constant time, and the scan does not stop
   * at the first match, so the time taken does not show which invite matched.
   */
  function inviteFor(token) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
    const want = Buffer.from(hashToken(token), 'hex');
    let found = null;
    for (const inv of invites) {
      const have = Buffer.from(String(inv.hash), 'hex');
      const same = have.length === want.length && crypto.timingSafeEqual(have, want);
      if (same && found === null) found = inv;
    }
    return found;
  }

  /** The invite for the request's bearer token when it is active, else null. The token is only read from the header. */
  function authenticate(req) {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    const inv = m ? inviteFor(m[1]) : null;
    return inv && statusOf(inv) === 'active' ? inv : null;
  }

  /**
   * True when an invite may take a queued guest turn now: it exists, is active (not revoked or expired), is not paused, its
   * doc is still there, and chat is on for it. The PM asks this before it starts a guest turn.
   */
  function inviteUsable(invId) {
    const inv = invites.find((x) => x.id === invId);
    return Boolean(inv && !loadError && statusOf(inv) === 'active' && !inv.paused && inv.limits.chatEnabled === true && liveInvite(inv));
  }

  /** Notes last-used time on an invite, and saves the list at most once a minute. */
  function touch(inv) {
    const t = now();
    inv.lastUsed = iso(t);
    inv.usage.lastSeenAt = inv.lastUsed;
    if (t - lastSaved >= LAST_USED_SAVE_MS) {
      lastSaved = t;
      try {
        save(invitesFile, invites);
      } catch (err) {
        log(`guest: could not save the last-used time (${err.message})`);
      }
    }
  }

  /** The day's counters of an invite, started fresh when the day has changed. */
  function todayOf(inv) {
    const day = dayOf(now());
    if (!inv.usage.today || inv.usage.today.date !== day) inv.usage.today = { date: day, notes: 0, dictated: 0 };
    return inv.usage.today;
  }

  /** The usage counters as the owner sees them: totals, and today's (zero when today has not started yet). */
  function usageView(inv) {
    const day = dayOf(now());
    const today = inv.usage.today && inv.usage.today.date === day ? inv.usage.today : { date: day, notes: 0, dictated: 0 };
    const chat = chatTodayOf(inv);
    return {
      notes: inv.usage.notes,
      dictated: inv.usage.dictated,
      today: { date: today.date, notes: today.notes, dictated: today.dictated },
      lastNoteAt: inv.usage.lastNoteAt,
      lastSeenAt: inv.usage.lastSeenAt,
      chat: { messages: inv.usage.chat.messages, today: { date: chat.date, messages: chat.messages }, lastChatAt: inv.usage.chat.lastChatAt },
    };
  }

  /** The chat counters of an invite for today (zero when today has not started yet). Does not change anything. */
  function chatTodayOf(inv) {
    const day = dayOf(now());
    const t = inv.usage.chat.today;
    return t && t.date === day ? { date: day, messages: Number(t.messages) || 0 } : { date: day, messages: 0 };
  }

  /** The invite as the owner's app sees it: no hash, no token. */
  function publicInvite(inv) {
    const mine = notes.filter((n) => n.invite === inv.id);
    return {
      id: inv.id,
      name: inv.name,
      doc: inv.doc,
      created: inv.created,
      expires: inv.expires,
      revoked: inv.revoked,
      lastUsed: inv.lastUsed,
      status: statusOf(inv),
      paused: inv.paused === true,
      limits: inv.limits,
      usage: usageView(inv),
      notes: { pending: mine.filter((n) => n.status === 'pending').length, total: mine.length },
    };
  }

  /** The note as the owner's app sees it. */
  function adminNote(n) {
    return {
      id: n.id,
      invite: n.invite,
      guest: n.guest,
      doc: n.doc,
      block: n.block,
      quote: n.quote,
      text: n.text,
      dictated: n.dictated,
      ts: n.ts,
      status: n.status,
      seen: n.seen,
      resolved: n.resolved,
      via: n.via || null,
    };
  }

  /** The note as the guest sees their own: no invite, no resolution. Text goes through the page rules. */
  function guestNote(n, rewrite) {
    return {
      id: n.id,
      doc: n.doc,
      block: n.block,
      quote: shown(n.quote, rewrite),
      text: shown(n.text, rewrite),
      dictated: n.dictated,
      ts: n.ts,
      status: n.status,
      // A note the guest's chat helper proposed carries via 'pm', so the guest sees it was the helper's.
      via: n.via || null,
    };
  }

  /**
   * The owner's review numbers: the pending notes and the unseen pending notes overall, and per doc the unseen pending count
   * (the badge on the doc's Share button and tab, which clears once the owner has seen them).
   */
  function attention() {
    const perDoc = {};
    let pending = 0;
    let unseen = 0;
    for (const n of notes) {
      if (n.status !== 'pending') continue;
      pending += 1;
      if (n.seen) continue;
      unseen += 1;
      perDoc[n.doc] = (perDoc[n.doc] || 0) + 1;
    }
    return { pending, unseen, docs: perDoc };
  }

  /** Tells the owner's app the review numbers changed. index.js sends them on the control websocket. */
  function emitAttention() {
    bus.emit('guest.notes', attention());
  }

  // Long-polls waiting for a change: a doc (kind 'doc', with its doc id) or the chat (kind 'chat'). { invId, kind, docId, finish }.
  const waiters = new Set();

  /** Ends the waits for one doc, as changed. */
  function wakeDoc(docId) {
    for (const w of [...waiters]) if (w.kind === 'doc' && w.docId === docId) w.finish('changed');
  }

  /**
   * Wakes the doc waits of every invite whose tree holds docId (the doc and each of its sub-pages, as the guest sees them).
   * Used when a page is shared, so the new link shows up in an open guest view.
   */
  function wakeTreesHolding(docId) {
    const woke = new Set([docId]);
    for (const inv of invites) {
      const tree = treeOf(inv).map((d) => d.id);
      if (!tree.includes(docId)) continue;
      for (const id of tree) woke.add(id);
    }
    for (const id of woke) wakeDoc(id);
  }

  /** Ends the chat waits of one invite, as changed (a new message). */
  function wakeChat(invId) {
    for (const w of [...waiters]) if (w.kind === 'chat' && w.invId === invId) w.finish('changed');
  }

  /** Ends the waits of one invite with a reason ('revoked', 'paused' or 'closed'). */
  function endWaits(invId, reason) {
    for (const w of [...waiters]) if (w.invId === invId) w.finish(reason);
  }

  /**
   * Waits up to POLL_MS for a change: kind 'doc' with a docId, or kind 'chat'. Resolves with 'changed', 'timeout', 'revoked',
   * 'paused', 'closed' or 'gone' (the guest went away). The waiter is taken out as soon as it resolves.
   */
  function waitFor(inv, kind, docId, res) {
    return new Promise((resolve) => {
      const w = { invId: inv.id, kind, docId, timer: null, finish: null };
      w.finish = (reason) => {
        if (!waiters.delete(w)) return;
        cancel(w.timer);
        resolve(reason);
      };
      w.timer = later(() => w.finish('timeout'), POLL_MS);
      waiters.add(w);
      res.on('close', () => w.finish('gone'));
    });
  }

  /** How many long-polls an invite has waiting now. */
  function pollsOf(invId) {
    let n = 0;
    for (const w of waiters) if (w.invId === invId) n += 1;
    return n;
  }

  /** How many notes an invite has waiting for the owner. */
  function pendingOf(invId) {
    return notes.filter((n) => n.invite === invId && n.status === 'pending').length;
  }

  /**
   * The pace check for a new note from one invite: null when it may go, else { error, message, retryAfter? } (retryAfter in
   * seconds) for the friendly 429. Checked in this order: the day, the hour, the minute, the waiting notes, and for a
   * dictated note the dictation day. A limit of 0 turns that kind off.
   */
  function paceCheck(inv, dictated) {
    const lim = inv.limits;
    const t = now();
    if (lim.notesPerMin === 0 || lim.notesPerHour === 0 || lim.notesPerDay === 0) {
      return { error: 'off', message: 'Notes are turned off for you right now.' };
    }
    if (dictated && lim.dictatedPerDay === 0) {
      return { error: 'dictation_off', message: 'Dictation is turned off for you. You can still type notes.' };
    }
    const today = todayOf(inv);
    if (today.notes >= lim.notesPerDay) {
      return { error: 'day', message: 'Daily note limit reached. Try again tomorrow.', retryAfter: secondsOf(untilTomorrow(t)) };
    }
    const hour = timesOf(inv.id);
    if (hour.length >= lim.notesPerHour) {
      const wait = hour[hour.length - lim.notesPerHour] + HOUR - t;
      const minutes = Math.max(1, Math.ceil(wait / MINUTE));
      return { error: 'hour', message: `You've added a lot of notes this hour. Try again in ${minutes} minutes.`, retryAfter: secondsOf(wait) };
    }
    const minute = hour.filter((x) => t - x < MINUTE);
    if (minute.length >= lim.notesPerMin) {
      const seconds = secondsOf(minute[minute.length - lim.notesPerMin] + MINUTE - t);
      return { error: 'minute', message: `Slow down a little: you can add another note in ${seconds} seconds.`, retryAfter: seconds };
    }
    if (pendingOf(inv.id) >= lim.maxPending) {
      return { error: 'pending', message: `You have many notes waiting for review. Wait for ${ownerName()} to look at them.` };
    }
    if (dictated && today.dictated >= lim.dictatedPerDay) {
      return { error: 'dictated_day', message: 'Dictation limit reached for today. You can still type notes.', retryAfter: secondsOf(untilTomorrow(t)) };
    }
    return null;
  }

  /** The 429 for a pace check: the JSON body the guest sees (error, message, retryAfter) and the Retry-After header. */
  function paceError(p) {
    const body = { error: p.error, message: p.message };
    if (p.retryAfter) body.retryAfter = p.retryAfter;
    return Object.assign(fail(429, p.message), { body, retryAfter: p.retryAfter });
  }

  /** The 403 a paused guest gets from every call but /g/api/me. */
  function pausedError() {
    return Object.assign(fail(403, PAUSED_BODY.message), { body: PAUSED_BODY });
  }

  /** The pages list the guest view needs. A failed list stops the guest view for a moment (never shows links it cannot check). */
  async function ready() {
    try {
      await pages.listPages();
    } catch (err) {
      log(`guest: the page list failed (${err.message})`);
      throw fail(503, 'the page list is not ready, try again');
    }
    return (text) => pages.rewriteText(text);
  }

  /** The docs of an invite's tree, as the guest may see them (the root first). Empty when the root doc is gone. */
  function treeOf(inv) {
    return docs.subtree(inv.doc);
  }

  /** The doc with this id, when it is in the invite's tree; else null. */
  function inTree(inv, docId) {
    return treeOf(inv).find((d) => d.id === docId) || null;
  }

  /** The guest's view of one doc: its blocks cut down, and the guest's own notes on it. */
  async function docBody(inv, doc) {
    const rewrite = await ready();
    return {
      id: doc.id,
      title: shown(doc.title, rewrite),
      rev: doc.rev,
      blocks: doc.blocks.map((b) => sanitizeBlock(b, rewrite)),
      notes: notes.filter((n) => n.invite === inv.id && n.doc === doc.id && SHOWN_STATUSES.includes(n.status)).map((n) => guestNote(n, rewrite)),
    };
  }

  /** Every text in a set of docs, as plain text, for the page references. */
  function textsOf(list) {
    const out = [];
    for (const d of list) {
      out.push(d.title);
      for (const b of d.blocks) out.push(core.plainText(b.node));
    }
    return out;
  }

  /** Ends the guest's auth check: the guest's invite must be active and its root doc must still exist. */
  function liveInvite(inv) {
    return docs.hasDoc(inv.doc);
  }

  /** Guest route: who the invite is for. */
  async function routeMe(c) {
    const rewrite = await ready();
    const root = treeOf(c.inv)[0];
    const lim = c.inv.limits;
    return [
      200,
      {
        name: c.inv.name,
        owner: { name: ownerName(), label: ownerLabel() },
        doc: { id: root.id, title: shown(root.title, rewrite) },
        expires: c.inv.expires,
        paused: c.inv.paused === true,
        chat: { enabled: lim.chatEnabled === true, maxChars: lim.chatMaxChars },
      },
    ];
  }

  /** Guest route: the doc tree, titles and parents, from the invite's doc down. */
  async function routeTree(c) {
    const rewrite = await ready();
    const tree = treeOf(c.inv);
    return [
      200,
      {
        pages: tree.map((d) => ({ id: d.id, title: shown(d.title, rewrite), parent: d.id === c.inv.doc ? null : d.parent || null })),
      },
    ];
  }

  /** The `since` revision of a doc request: a whole number, or null when it is missing or not one. */
  function sinceOf(query) {
    const s = query.get('since');
    return s !== null && /^\d{1,9}$/.test(s) ? Number(s) : null;
  }

  /** Guest route: one doc. With since equal to its current revision, waits for a change (long-poll). */
  async function routeDoc(c) {
    const docId = c.m[1];
    let doc = inTree(c.inv, docId);
    if (!doc) {
      auditThrottled(`forbidden:${c.inv.id}:${c.ip}`, 'forbidden', { invite: c.inv.id, guest: c.inv.name, doc: docId, ip: c.ip, ua: c.ua });
      throw fail(403, NOT_ALLOWED.error);
    }
    const since = sinceOf(c.url.searchParams);
    if (since !== null && since === doc.rev) {
      if (pollsOf(c.inv.id) >= POLLS_PER_INVITE) throw Object.assign(fail(429, 'too many waits: try again in a moment'), { retryAfter: 1 });
      const reason = await waitFor(c.inv, 'doc', docId, c.res);
      if (reason === 'paused') throw pausedError();
      if (reason === 'revoked') throw fail(401, UNAUTHORIZED.error);
      if (reason === 'closed') throw fail(503, 'the guest server is closing');
      if (reason === 'gone') return undefined;
      doc = inTree(c.inv, docId);
      if (!doc) throw fail(403, NOT_ALLOWED.error);
      if (reason === 'timeout' && doc.rev === since) return [200, { unchanged: true, rev: since }];
    }
    if (!viewLogged.has(c.inv.id) || now() - viewLogged.get(c.inv.id) >= VIEW_LOG_MS) {
      setBounded(viewLogged, c.inv.id, now());
      audit('guest.view', { invite: c.inv.id, guest: c.inv.name, doc: docId, ip: c.ip, ua: c.ua });
    }
    return [200, await docBody(c.inv, doc)];
  }

  // When each invite last had its doc view logged.
  const viewLogged = new Map();

  /** Guest route: one picture of a doc (PNG, JPEG, GIF or WebP), only when a picture block of that doc refers to it. */
  async function routeAsset(c) {
    const docId = c.m[1];
    const assetId = c.m[2];
    const doc = inTree(c.inv, docId);
    if (!doc) {
      auditThrottled(`forbidden:${c.inv.id}:${c.ip}`, 'forbidden', { invite: c.inv.id, guest: c.inv.name, doc: docId, ip: c.ip, ua: c.ua });
      throw fail(403, NOT_ALLOWED.error);
    }
    const used = doc.blocks.some((b) => b.node.type === 'docImage' && isObj(b.node.attrs) && b.node.attrs.asset === assetId);
    if (!used || !core.isAssetId(assetId)) throw fail(404, 'not found');
    let raw = null;
    try {
      raw = docs.raw(doc.id, assetId);
    } catch (e) {
      throw fail(404, 'not found');
    }
    const type = raw.headers['Content-Type'];
    if (raw.status !== 200 || !PICTURE_TYPES.includes(type)) throw fail(404, 'not found');
    const size = raw.headers['Content-Length'];
    c.res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Content-Security-Policy': "default-src 'none'" });
    if (size === 0) return c.res.end();
    const stream = fs.createReadStream(raw.path, { start: raw.start, end: raw.end });
    stream.on('error', () => c.res.destroy());
    c.res.on('close', () => stream.destroy());
    stream.pipe(c.res);
    return undefined;
  }

  /** Guest route: a new note on a doc of the tree. Body: { doc, block?, quote?, text, dictated? }. */
  async function routePostNote(c) {
    const type = mediaTypeOf(c.req.headers['content-type']);
    if (type !== 'application/json') throw fail(415, 'send the note as application/json');
    const b = await readJsonBody(c.req, BODY_MAX);
    const doc = typeof b.doc === 'string' ? inTree(c.inv, b.doc) : null;
    if (!doc) {
      auditThrottled(`forbidden:${c.inv.id}:${c.ip}`, 'forbidden', { invite: c.inv.id, guest: c.inv.name, doc: String(b.doc || '').slice(0, 40), ip: c.ip, ua: c.ua });
      throw fail(403, NOT_ALLOWED.error);
    }
    const text = checkNoteText(b.text);
    if (b.dictated !== undefined && typeof b.dictated !== 'boolean') throw fail(400, 'dictated must be true or false');
    const dictated = b.dictated === true;
    let block = null;
    if (b.block !== undefined && b.block !== null) {
      if (!core.isBlockId(b.block)) throw fail(400, 'block must be a block id');
      // A block the owner has since removed is kept as no block, so the note still goes in.
      if (doc.blocks.some((x) => x.id === b.block)) block = b.block;
    }
    let quote = '';
    if (block !== null && typeof b.quote === 'string') quote = cleanText(b.quote, false).slice(0, QUOTE_MAX);
    const blocked = paceCheck(c.inv, dictated);
    if (blocked) {
      auditThrottled(`ratelimit:${c.inv.id}:${c.ip}:${blocked.error}`, 'ratelimit', { invite: c.inv.id, guest: c.inv.name, scope: blocked.error, ip: c.ip, ua: c.ua });
      throw paceError(blocked);
    }
    makeRoom(c.inv);
    const note = {
      id: newNoteId(),
      invite: c.inv.id,
      guest: c.inv.name,
      doc: doc.id,
      block,
      quote,
      text,
      dictated,
      ts: iso(now()),
      status: 'pending',
      seen: false,
      resolved: null,
    };
    notes.push(note);
    timesOf(c.inv.id).push(now());
    const today = todayOf(c.inv);
    today.notes += 1;
    c.inv.usage.notes += 1;
    if (dictated) {
      today.dictated += 1;
      c.inv.usage.dictated += 1;
    }
    c.inv.usage.lastNoteAt = note.ts;
    save(notesFile, notes);
    save(invitesFile, invites);
    audit('note.create', { invite: c.inv.id, guest: c.inv.name, doc: doc.id, note: note.id, ip: c.ip, ua: c.ua });
    if (dictated) audit('note.dictated', { invite: c.inv.id, guest: c.inv.name, doc: doc.id, note: note.id, ip: c.ip, ua: c.ua });
    wakeDoc(doc.id);
    emitAttention();
    return [201, { note: guestNote(note, await ready()) }];
  }

  /**
   * Checks the caps for a new note from one invite: 500 in all for the invite, and 5000 in the server. The
   * oldest resolved note goes when the server is full. Throws 429 when the cap is hit with nothing to drop.
   */
  function makeRoom(inv) {
    const mine = notes.filter((n) => n.invite === inv.id);
    if (mine.length >= NOTES_PER_INVITE_MAX) throw fail(429, 'this invite has reached its note limit');
    if (notes.length >= NOTES_ALL_MAX) {
      const i = notes.findIndex((n) => n.status !== 'pending');
      if (i < 0) throw fail(429, 'the guest server is full, try again later');
      notes.splice(i, 1);
    }
  }

  /** Guest route: withdraws one of the guest's own notes while it is pending. */
  async function routeWithdraw(c) {
    const note = notes.find((n) => n.id === c.m[1] && n.invite === c.inv.id);
    if (!note) throw fail(404, 'no such note');
    if (note.status !== 'pending') throw fail(409, 'only a pending note can be withdrawn');
    note.status = 'withdrawn';
    save(notesFile, notes);
    audit('note.withdraw', { invite: c.inv.id, guest: c.inv.name, doc: note.doc, note: note.id, ip: c.ip, ua: c.ua });
    wakeDoc(note.doc);
    emitAttention();
    return [200, { ok: true }];
  }

  // ---- Guest chat: the guest talks to the owner's main PM through pm.sendGuest (server/pm.js). Gates run here, before the PM. ----

  // How many replies and how many notes the PM may make in one guest turn.
  const PM_REPLIES_PER_TURN = 3;
  // Every reply attempt counts toward this (a refused one does not use up one of the three replies).
  const PM_REPLY_ATTEMPTS_PER_TURN = 6;
  const PM_NOTES_PER_TURN = 3;
  // How many pages one turn may read, and how many characters of them in all.
  const PM_READS_PER_TURN = 4;
  const PM_READ_CHARS_PER_TURN = 80000;
  const READ_CAP_MESSAGE = 'You have read enough pages for this turn. Answer from what you have.';

  /** The PM, or null when there is none (tests inject one with opts.pm). */
  function pmNow() {
    return pmOf() || null;
  }

  // Invites whose guest turn was seen running and has since ended without a reply (see chatBusy), and the number of the guest
  // message that such a turn ended on (that message no longer keeps the chat busy).
  const turnSeen = new Set();
  const closedGuestMsg = new Map();

  /** The chat of an invite, read once and kept. Throws 503 when its file cannot be read (nothing is written over it). */
  function chatOf(invId) {
    if (chatBroken.has(invId)) throw fail(503, 'the chat history could not be read');
    if (!chats.has(invId)) {
      try {
        setBounded(chats, invId, chatLib.readChat(chatLib.chatFileOf(dir, invId)));
      } catch (err) {
        chatBroken.add(invId);
        log(`guest: could not read the chat of ${invId} (${err.message})`);
        throw fail(503, 'the chat history could not be read');
      }
    }
    return chats.get(invId);
  }

  /** Saves one invite's chat. Refused when the guest files could not be read at start. */
  function saveChat(invId) {
    if (loadError) throw fail(500, 'the guest files could not be read at start, so nothing is saved');
    chatLib.writeChat(chatLib.chatFileOf(dir, invId), chats.get(invId));
  }

  /** Saves the activity list. A failed write is logged, since the tray copy is not vital to the guest. */
  function saveActivity() {
    try {
      save(activityFile, activity);
    } catch (err) {
      log(`guest: could not save the activity (${err.message})`);
    }
  }

  /** True while the guest's last message has no answer yet and is recent (the chat shows "busy"). */
  function chatBusy(invId) {
    const chat = chatOf(invId);
    const last = chat.messages[chat.messages.length - 1];
    if (!last || last.role !== 'guest' || closedGuestMsg.get(invId) === last.n) {
      turnSeen.delete(invId);
      return false;
    }
    const pm = pmNow();
    if (pm && typeof pm.guestTurn === 'function') {
      const turn = pm.guestTurn();
      if (turn && turn.inviteId === invId) {
        turnSeen.add(invId);
        return true;
      }
      // A turn for this invite ran and is over, with no reply: this message is closed, and the chat is free again.
      if (turnSeen.has(invId)) {
        turnSeen.delete(invId);
        setBounded(closedGuestMsg, invId, last.n);
        return false;
      }
    }
    return now() - Date.parse(last.ts) < chatLib.BUSY_MS;
  }

  /** The send times (ms) of an invite's chat messages in the last hour, oldest first. Keeps only those. */
  function chatHourOf(inv) {
    const t = now();
    inv.usage.chat.hourTimes = inv.usage.chat.hourTimes.filter((x) => t - x < HOUR);
    return inv.usage.chat.hourTimes;
  }

  /** Every invite's chat messages today, added up (the global cap). */
  function chatTodayAll() {
    return invites.reduce((sum, inv) => sum + chatTodayOf(inv).messages, 0);
  }

  /**
   * The first chat gate a message fails, as { status, error, message, retryAfter? }, or null when it may go. The order is
   * the spec's: chat on, length, cooldown, the hour, the day, the day for all guests, then the message still being answered.
   */
  function chatGate(inv, text) {
    const lim = inv.limits;
    const t = now();
    if (!lim.chatEnabled) return { status: 429, error: 'chat_off', message: `Chat is off. ${ownerName()} can turn it on. You can still leave a sticky note with the Note button.` };
    if (text.length > lim.chatMaxChars) return { status: 429, error: 'length', message: `Messages can be up to ${lim.chatMaxChars} characters.` };
    const cool = lim.chatCooldownSec * 1000;
    const last = inv.usage.chat.lastChatAt ? Date.parse(inv.usage.chat.lastChatAt) : null;
    if (last !== null && t - last < cool) {
      const wait = secondsOf(cool - (t - last));
      return { status: 429, error: 'cooldown', message: 'Give me a few seconds between messages.', retryAfter: wait };
    }
    const hour = chatHourOf(inv);
    if (hour.length >= lim.chatPerHour) {
      const wait = lim.chatPerHour > 0 ? hour[hour.length - lim.chatPerHour] + HOUR - t : HOUR;
      const minutes = Math.max(1, Math.ceil(wait / MINUTE));
      return { status: 429, error: 'chat_hour', message: `That's a lot of messages this hour. Try again in ${minutes} minutes.`, retryAfter: secondsOf(wait) };
    }
    if (chatTodayOf(inv).messages >= lim.chatPerDay) {
      return { status: 429, error: 'chat_day', message: 'Daily chat limit reached. Try again tomorrow.', retryAfter: secondsOf(untilTomorrow(t)) };
    }
    if (chatTodayAll() >= chatPerDayAll) {
      return { status: 429, error: 'chat_day_all', message: 'Chat is used up for today. Try again tomorrow.', retryAfter: secondsOf(untilTomorrow(t)) };
    }
    if (chatBusy(inv.id)) return { status: 409, error: 'busy', message: 'Still working on your last message.' };
    return null;
  }

  /** The error a gate gives: the friendly JSON body (error, message, retryAfter) and the Retry-After header. */
  function chatError(g) {
    const body = { error: g.error, message: g.message };
    if (g.retryAfter) body.retryAfter = g.retryAfter;
    return Object.assign(fail(g.status, g.message), { body, retryAfter: g.retryAfter });
  }

  /** The activity record of an invite's open guest message, or null. */
  function openRecord(invId) {
    const id = openActivity.get(invId);
    return id ? activity.find((a) => a.id === id) || null : null;
  }

  /** Clears the invite's queued chat items at the PM and stops its turn when that one is running. Called on pause and revoke. */
  function stopChatTurn(invId) {
    const pm = pmNow();
    if (!pm) return;
    try {
      // The PM may keep a queue of guest items; clearing them is its own job when it offers the call.
      if (typeof pm.clearGuest === 'function') pm.clearGuest(invId);
      const turn = typeof pm.guestTurn === 'function' ? pm.guestTurn() : null;
      if (turn && turn.inviteId === invId && typeof pm.stop === 'function') pm.stop();
    } catch (err) {
      log(`guest: could not stop the chat turn (${err.message})`);
    }
  }

  /** Guest route: the chat messages after a number, and whether the chat is busy. With since, waits for a new one. */
  async function routeChatGet(c) {
    const since = sinceOf(c.url.searchParams);
    let chat = chatOf(c.inv.id);
    if (since !== null && chatLib.messagesAfter(chat, since).length === 0) {
      if (pollsOf(c.inv.id) >= POLLS_PER_INVITE) throw Object.assign(fail(429, 'too many waits: try again in a moment'), { retryAfter: 1 });
      const reason = await waitFor(c.inv, 'chat', null, c.res);
      if (reason === 'paused') throw pausedError();
      if (reason === 'revoked') throw fail(401, UNAUTHORIZED.error);
      if (reason === 'closed') throw fail(503, 'the guest server is closing');
      if (reason === 'gone') return undefined;
      chat = chatOf(c.inv.id);
    }
    return [200, { messages: chatLib.messagesAfter(chat, since).map(chatLib.viewOf), busy: chatBusy(c.inv.id) }];
  }

  /**
   * Counts one chat message in memory before the PM is asked: the day, the total and the hour's list. The cooldown
   * (lastChatAt) is kept even when the PM refuses. Returns a function that takes the day, total and hour back again.
   */
  function countChat(inv, ts) {
    const cc = inv.usage.chat;
    const today = dayOf(now());
    if (!cc.today || cc.today.date !== today) cc.today = { date: today, messages: 0 };
    const day = cc.today;
    day.messages += 1;
    cc.messages += 1;
    cc.lastChatAt = ts;
    const t = now();
    chatHourOf(inv).push(t);
    return () => {
      day.messages -= 1;
      cc.messages -= 1;
      const list = chatHourOf(inv);
      const i = list.lastIndexOf(t);
      if (i >= 0) list.splice(i, 1);
    };
  }

  /** Saves the chat and the invites. Best effort: a failed write is logged, and the counters stay in memory for the next save. */
  function saveChatSoon(invId) {
    try {
      saveChat(invId);
      save(invitesFile, invites);
    } catch (err) {
      log(`guest: could not save the chat (${err.message})`);
    }
  }

  /** Guest route: sends one chat message to the PM. Body: { text, dictated? }. Answers 202 with the message number. */
  async function routeChatPost(c) {
    const type = mediaTypeOf(c.req.headers['content-type']);
    if (type !== 'application/json') throw fail(415, 'send the message as application/json');
    const b = await readJsonBody(c.req, BODY_MAX);
    if (typeof b.text !== 'string') throw fail(400, 'text must be text');
    const text = cleanText(b.text, true);
    if (text.length < 1) throw fail(400, 'write a message first');
    if (b.dictated !== undefined && typeof b.dictated !== 'boolean') throw fail(400, 'dictated must be true or false');
    // The cheap gates come first, so a refused message never waits on the page list (wrappit).
    const g = chatGate(c.inv, text);
    if (g) {
      auditThrottled(`chatblock:${c.inv.id}:${c.ip}:${g.error}`, 'chat.blocked', { invite: c.inv.id, guest: c.inv.name, scope: g.error, ip: c.ip, ua: c.ua });
      throw chatError(g);
    }
    const pm = pmNow();
    if (!pm || typeof pm.sendGuest !== 'function') {
      throw chatError({ status: 503, error: 'pm_unavailable', message: 'The helper is not running right now. Try again in a moment.' });
    }
    const rewrite = await ready();
    const title = shown(treeOf(c.inv)[0].title, rewrite);
    // The counters go up before the PM is asked, so a burst cannot slip past the caps while the first message is handed over.
    const ts = iso(now());
    const undo = countChat(c.inv, ts);
    try {
      pm.sendGuest({ inviteId: c.inv.id, name: c.inv.name, docId: c.inv.doc, docTitle: title, text });
    } catch (err) {
      undo();
      if (err.status === 409) throw chatError({ status: 409, error: 'busy', message: 'Still working on your last message.' });
      if (err.status === 429) throw chatError({ status: 429, error: 'pm_busy', message: 'The helper is busy right now. Try again in a moment.', retryAfter: 30 });
      log(`guest: the chat message could not be sent (${err.message})`);
      throw chatError({ status: 503, error: 'pm_unavailable', message: 'The helper is not running right now. Try again in a moment.' });
    }
    // The PM has the message: now it is kept in the chat and shown as the guest's open message on the owner's tray.
    const msg = chatLib.appendMessage(chatOf(c.inv.id), { role: 'guest', text, ts, dictated: b.dictated === true });
    saveChatSoon(c.inv.id);
    const rec = chatLib.newActivity(`act-${crypto.randomBytes(5).toString('hex')}`, c.inv, c.inv.doc, text, ts);
    activity.push(rec);
    chatLib.trimActivity(activity);
    setBounded(openActivity, c.inv.id, rec.id);
    saveActivity();
    audit('chat.send', { invite: c.inv.id, guest: c.inv.name, ip: c.ip, ua: c.ua });
    wakeChat(c.inv.id);
    return [202, { id: msg.n }];
  }

  /** Guest route: clears the guest's chat history (the message numbers keep counting). */
  async function routeChatClear(c) {
    const chat = chatOf(c.inv.id);
    chat.messages = [];
    saveChat(c.inv.id);
    audit('chat.clear', { invite: c.inv.id, guest: c.inv.name, ip: c.ip, ua: c.ua });
    wakeChat(c.inv.id);
    return [200, { ok: true }];
  }

  // ---- The PM's routes (ctx.guest.pmRoutes): they act only for the invite of the running guest turn. ----

  /** The guest turn's invite, or a 403 when no guest turn is running or its invite may not be used now. */
  function turnNow() {
    const pm = pmNow();
    const turn = pm && typeof pm.guestTurn === 'function' ? pm.guestTurn() : null;
    if (!turn) throw fail(403, 'no guest turn is running');
    const inv = invites.find((x) => x.id === turn.inviteId);
    // Chat must still be on: a turn that lands after the owner turned it off, paused or revoked gets nothing.
    if (!inv || statusOf(inv) !== 'active' || inv.paused || !liveInvite(inv) || inv.limits.chatEnabled !== true) {
      throw fail(403, 'this guest is not allowed right now');
    }
    return { turn, inv };
  }

  /** PM route: the doc tree of the guest's invite, as the guest sees it. */
  async function pmPages() {
    const { inv } = turnNow();
    const out = await routeTree({ inv });
    return out[1];
  }

  /** PM route: one doc of the guest's tree as plain text with block ids, cut to 40 KB. A doc outside the tree is a 403. */
  async function pmPage(q) {
    const { turn, inv } = turnNow();
    // The reads of one turn are capped (by count and by characters), so a long doc cannot be pulled over and over.
    // Only a read that is answered counts; a refused one is not charged.
    if ((turn.reads || 0) >= PM_READS_PER_TURN || (turn.readChars || 0) >= PM_READ_CHARS_PER_TURN) throw fail(429, READ_CAP_MESSAGE);
    const id = q.get('id');
    const doc = typeof id === 'string' ? inTree(inv, id) : null;
    if (!doc) throw fail(403, 'that page is not in the guest doc');
    const rewrite = await ready();
    const title = shown(doc.title, rewrite);
    const out = chatLib.pageText(doc, title, (b) => sanitizeBlock(b, rewrite));
    if ((turn.readChars || 0) + out.text.length > PM_READ_CHARS_PER_TURN) throw fail(429, READ_CAP_MESSAGE);
    turn.reads = (turn.reads || 0) + 1;
    turn.readChars = (turn.readChars || 0) + out.text.length;
    return { id: doc.id, title, text: out.text, truncated: out.truncated };
  }

  /** PM route: a pending note on a doc of the guest's tree, marked as the PM's. Max 3 per turn; the guest's own caps are not used. */
  async function pmNote(b) {
    const first = turnNow();
    if ((first.turn.notes || 0) >= PM_NOTES_PER_TURN) throw fail(429, `this turn has used its ${PM_NOTES_PER_TURN} notes`);
    if (!isObj(b)) throw fail(400, 'a note needs page_id and text');
    const doc = typeof b.page_id === 'string' ? inTree(first.inv, b.page_id) : null;
    if (!doc) throw fail(403, 'that page is not in the guest doc');
    const text = checkNoteText(b.text);
    const rewrite = await ready();
    // The guest sees its own notes, so a PM note gets the same leak check as a reply (after the page rewrite).
    const shownText = chatLib.flattenPieces(rewrite(text).map((p) => (p.link && !safeHref(p.link.href) ? { text: PLACEHOLDER } : p))).text;
    const reason = chatLib.leakReason(shownText, [config.token, ctx.pmToken], config.home);
    if (reason) throw fail(422, `That note would show ${reason}, which a guest must not see. Rephrase it without it.`);
    // The turn may have ended while the page list was read: the note only goes in for the same turn, still running.
    const { turn, inv } = turnNow();
    if (turn.turnId !== first.turn.turnId) throw fail(403, 'this guest turn is over');
    let block = null;
    if (b.block_id !== undefined && b.block_id !== null) {
      if (!core.isBlockId(b.block_id)) throw fail(400, 'block_id must be a block id');
      if (doc.blocks.some((x) => x.id === b.block_id)) block = b.block_id;
    }
    let quote = '';
    if (block !== null && typeof b.quote === 'string') quote = cleanText(b.quote, false).slice(0, QUOTE_MAX);
    makeRoom(inv);
    turn.notes = (turn.notes || 0) + 1;
    const note = {
      id: newNoteId(),
      invite: inv.id,
      guest: inv.name,
      doc: doc.id,
      block,
      quote,
      text,
      dictated: false,
      ts: iso(now()),
      status: 'pending',
      seen: false,
      resolved: null,
      via: 'pm',
    };
    notes.push(note);
    save(notesFile, notes);
    audit('note.create', { invite: inv.id, guest: inv.name, doc: doc.id, note: note.id, via: 'pm', ip: 'pm', ua: '' });
    const rec = openRecord(inv.id);
    if (rec) {
      rec.noteIds.push(note.id);
      saveActivity();
    }
    wakeDoc(doc.id);
    emitAttention();
    return new Reply(201, { note: { id: note.id, doc: doc.id, block, quote, text, status: 'pending', via: 'pm' } });
  }

  /** PM route: the answer to the guest's message. Max 3 per turn. The text is rewritten, checked for leaks, then kept in the chat. */
  async function pmReply(b) {
    const first = turnNow();
    if ((first.turn.replies || 0) >= PM_REPLIES_PER_TURN) throw fail(429, `this turn has used its ${PM_REPLIES_PER_TURN} replies`);
    if ((first.turn.attempts || 0) >= PM_REPLY_ATTEMPTS_PER_TURN) throw fail(429, `this turn has used its ${PM_REPLY_ATTEMPTS_PER_TURN} reply attempts`);
    if (!isObj(b) || typeof b.text !== 'string') throw fail(400, 'text must be text');
    const text = cleanText(b.text, true);
    if (text.length < 1 || text.length > chatLib.REPLY_MAX) throw fail(400, `text must be 1 to ${chatLib.REPLY_MAX} characters`);
    // Every attempt counts toward the attempt cap; only a reply that goes out counts toward the three replies.
    first.turn.attempts = (first.turn.attempts || 0) + 1;
    const rewrite = await ready();
    // The turn may have ended while the page list was read: the reply only goes out for the same turn, still running.
    const { turn, inv } = turnNow();
    if (turn.turnId !== first.turn.turnId) throw fail(403, 'this guest turn is over');
    const pieces = rewrite(text).map((p) => (p.link && !safeHref(p.link.href) ? { text: PLACEHOLDER } : p));
    const flat = chatLib.flattenPieces(pieces);
    // The filter reads the text after the page rewrite, before the display copy hides any leftover address.
    const reason = chatLib.leakReason(flat.text, [config.token, ctx.pmToken], config.home);
    if (reason) throw fail(422, `That reply would show ${reason}, which a guest must not see. Rephrase it without it.`);
    turn.replies = (turn.replies || 0) + 1;
    const plain = flat.text.replace(WRAPPIT_RE, HIDDEN_LINK).slice(0, 4000);
    const chat = chatOf(inv.id);
    const msg = { role: 'pm', text: plain, ts: iso(now()) };
    if (flat.links.length) msg.links = flat.links;
    chatLib.appendMessage(chat, msg);
    saveChat(inv.id);
    const rec = openRecord(inv.id);
    if (rec) {
      rec.reply = plain.slice(0, chatLib.REPLY_SHOW_MAX);
      openActivity.delete(inv.id);
      saveActivity();
    }
    wakeChat(inv.id);
    audit('chat.reply', { invite: inv.id, guest: inv.name, chars: plain.length, ip: 'pm', ua: '' });
    const pm = pmNow();
    try {
      if (pm && typeof pm.guestReplied === 'function') pm.guestReplied(inv.name);
    } catch (err) {
      log(`guest: could not tell the PM about the reply (${err.message})`);
    }
    return { ok: true };
  }

  /** The guest route table's handlers, by name. */
  const handlers = {
    me: routeMe,
    tree: routeTree,
    doc: routeDoc,
    asset: routeAsset,
    postNote: routePostNote,
    withdraw: routeWithdraw,
    chatGet: routeChatGet,
    chatPost: routeChatPost,
    chatClear: routeChatClear,
  };

  /** Serves one of the three static files. Read each time, so a change to app/guest shows on the next load. */
  function serveStatic(route, res) {
    const entry = STATIC[route.static];
    fs.readFile(path.join(APP_DIR, entry.file), (err, buf) => {
      if (err) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': entry.type, 'Content-Length': buf.length });
      res.end(buf);
    });
  }

  /** Writes the answer for an error from a handler: its status and message, or a plain 500 for anything unexpected. */
  function sendError(res, err) {
    const status = err.status || 500;
    if (status === 500) log(`guest: request failed (${err.message})`);
    const extra = {};
    if (err.retryAfter) extra['Retry-After'] = String(err.retryAfter);
    if (status === 413) extra.Connection = 'close';
    if (err.body) return send(res, status, err.body, extra);
    if (status === 401) return send(res, 401, UNAUTHORIZED, extra);
    if (status === 403 && err.message === NOT_ALLOWED.error) return send(res, 403, NOT_ALLOWED, extra);
    return send(res, status, { error: status === 500 ? 'server error' : err.message }, extra);
  }

  /**
   * Answers one request to the guest server. The order: the route must be in GUEST_ROUTES (method and exact path, else 403);
   * for a /g/api route the client address must not be blocked (429), the token must be an active invite (401, and
   * counted against the address), the invite's doc must still exist (403), and the invite's request limit must have room
   * (429). Then the route runs.
   */
  async function handle(req, res) {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    let p;
    try {
      p = new URL(req.url || '/', 'http://guest.invalid').pathname;
    } catch (e) {
      return send(res, 403, NOT_ALLOWED);
    }
    let route = null;
    let m = null;
    for (const r of GUEST_ROUTES) {
      if (r.method !== req.method) continue;
      m = r.re.exec(p);
      if (m) {
        route = r;
        break;
      }
    }
    const ip = clientIp(req, config.guestProxy === true);
    const ua = userAgentOf(req);
    if (!route) {
      auditThrottled(`forbidden:${ip}`, 'forbidden', { ip, ua });
      return send(res, 403, NOT_ALLOWED);
    }
    if (route.static) return serveStatic(route, res);
    // A valid token always gets past the auth checks; the block and the failure bucket only ever answer failing requests.
    const inv = authenticate(req);
    if (!inv) {
      const blocked = blockedFor(ip);
      if (blocked > 0) {
        auditThrottled(`block:${ip}`, 'ratelimit', { ip, ua, scope: 'auth' });
        return send(res, 429, { error: 'too many requests' }, { 'Retry-After': String(secondsOf(blocked)) });
      }
      if (authFailRate.wait('all') > 0) {
        // Answered cheaply, with no audit line, so a flood cannot fill the log.
        return send(res, 429, { error: 'too many requests' }, { 'Retry-After': String(secondsOf(authFailRate.wait('all'))) });
      }
      authFailRate.take('all');
      noteAuthFail(ip, ua);
      return send(res, 401, UNAUTHORIZED);
    }
    if (!liveInvite(inv)) return send(res, 403, NOT_ALLOWED);
    if (inv.paused && route.fn !== 'me') return send(res, 403, PAUSED_BODY);
    const wait = inviteRate.wait(inv.id);
    if (wait > 0) {
      auditThrottled(`ratelimit:${inv.id}:${ip}:all`, 'ratelimit', { invite: inv.id, guest: inv.name, scope: 'requests', ip, ua });
      const message = 'Slow down a little: too many requests. Try again in a moment.';
      return send(res, 429, { error: 'slow_down', message, retryAfter: secondsOf(wait) }, { 'Retry-After': String(secondsOf(wait)) });
    }
    inviteRate.take(inv.id);
    touch(inv);
    try {
      const out = await handlers[route.fn]({ m, req, res, url: new URL(req.url, 'http://guest.invalid'), inv, ip, ua });
      if (out !== undefined) send(res, out[0], out[1]);
    } catch (err) {
      sendError(res, err);
    }
  }

  /**
   * Starts the guest server on 127.0.0.1 at this port (0 picks a free one). Resolves with { port, close }. Any upgrade
   * request (websockets included) is refused, and every request not on the allowlist is 403.
   */
  function startServer(port) {
    return new Promise((resolve, reject) => {
      if (server) return reject(new Error('the guest server is already running'));
      const srv = http.createServer({ headersTimeout: 10 * 1000, requestTimeout: 15 * 1000, maxHeaderSize: 8 * 1024 }, (req, res) => {
        handle(req, res).catch((err) => {
          log(`guest: request failed (${err.message})`);
          if (!res.headersSent) send(res, 500, { error: 'server error' });
        });
      });
      srv.on('upgrade', (req, socket) => {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      });
      srv.once('error', reject);
      srv.listen(port, '127.0.0.1', () => {
        srv.removeAllListeners('error');
        srv.on('error', (err) => log(`guest: server error (${err.message})`));
        server = srv;
        boundPort = srv.address().port;
        resolve({ port: boundPort, close: closeServer });
      });
    });
  }

  /** Stops the guest server: open long-polls end, and the open connections are dropped. Safe to call twice. */
  function closeServer() {
    if (!server) return Promise.resolve();
    const srv = server;
    server = null;
    boundPort = null;
    for (const w of [...waiters]) w.finish('closed');
    return new Promise((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections();
    });
  }

  /** The address invite links start with: the configured public base, else the guest server's own address. */
  function baseUrl() {
    if (config.guestBaseUrl) return config.guestBaseUrl;
    return `http://127.0.0.1:${boundPort || config.guestPort || 0}`;
  }

  /**
   * Makes an invite for a doc: { doc, name, days? }. The token is returned once, with the link to open. Throws 404 when
   * the doc is not there, 400 for a bad name or days, and nothing is saved then. reqInfo ({ ip, ua }) goes in the audit line.
   */
  function createInvite(b, reqInfo = {}) {
    if (!isObj(b)) throw fail(400, 'an invite needs a doc and a name');
    if (typeof b.doc !== 'string' || !docs.hasDoc(b.doc)) throw fail(404, 'no such doc');
    const name = typeof b.name === 'string' ? cleanText(b.name, false) : '';
    if (name.length < 1 || name.length > NAME_MAX) throw fail(400, `name must be 1 to ${NAME_MAX} characters`);
    const days = b.days === undefined || b.days === null ? DEFAULT_DAYS : b.days;
    if (typeof days !== 'number' || !Number.isFinite(days) || days < MIN_DAYS || days > MAX_DAYS) {
      throw fail(400, `days must be from 1 hour to ${MAX_DAYS} days`);
    }
    const token = newToken();
    const t = now();
    const inv = {
      id: newInviteId(),
      name,
      doc: b.doc,
      hash: hashToken(token),
      created: iso(t),
      expires: iso(t + days * DAY),
      revoked: null,
      lastUsed: null,
      limits: limitsFrom(b.limits, LIMIT_DEFAULTS),
      paused: false,
      usage: {
        notes: 0,
        dictated: 0,
        today: { date: dayOf(t), notes: 0, dictated: 0 },
        lastNoteAt: null,
        lastSeenAt: null,
        chat: { messages: 0, today: { date: dayOf(t), messages: 0 }, lastChatAt: null, hourTimes: [] },
      },
    };
    invites.push(inv);
    save(invitesFile, invites);
    audit('invite.create', { invite: inv.id, guest: name, doc: inv.doc, ip: reqInfo.ip || 'owner', ua: reqInfo.ua || '' });
    return { invite: publicInvite(inv), token, link: `${baseUrl()}/g/#t=${token}` };
  }

  /** Revokes an invite: its token stops working at once and its open long-polls end. Idempotent. */
  function revokeInvite(id, reqInfo = {}) {
    const inv = invites.find((x) => x.id === id);
    if (!inv) throw fail(404, 'no such invite');
    if (!inv.revoked) {
      inv.revoked = iso(now());
      save(invitesFile, invites);
      audit('invite.revoke', { invite: inv.id, guest: inv.name, doc: inv.doc, ip: reqInfo.ip || 'owner', ua: reqInfo.ua || '' });
      stopChatTurn(inv.id);
    }
    endWaits(inv.id, 'revoked');
    return { invite: publicInvite(inv) };
  }

  /**
   * The owner changes an invite: its limits (a partial set, clamped to the ceilings) and whether it is paused. Only the values
   * that change are audited. Pausing ends the guest's open long-polls. Returns { invite }.
   */
  function updateInvite(id, b, reqInfo = {}) {
    const inv = invites.find((x) => x.id === id);
    if (!inv) throw fail(404, 'no such invite');
    if (!isObj(b)) throw fail(400, 'an update needs limits or paused');
    if (b.paused !== undefined && typeof b.paused !== 'boolean') throw fail(400, 'paused must be true or false');
    const next = b.limits === undefined || b.limits === null ? inv.limits : limitsFrom(b.limits, inv.limits);
    const changes = {};
    for (const k of Object.keys(LIMIT_DEFAULTS)) {
      if (next[k] !== inv.limits[k]) changes[k] = { from: inv.limits[k], to: next[k] };
    }
    const pauseNow = b.paused === undefined ? inv.paused : b.paused;
    if (pauseNow !== inv.paused) changes.paused = { from: inv.paused, to: pauseNow };
    if (Object.keys(changes).length === 0) return { invite: publicInvite(inv) };
    inv.limits = next;
    inv.paused = pauseNow;
    save(invitesFile, invites);
    const who = { invite: inv.id, guest: inv.name, doc: inv.doc, ip: reqInfo.ip || 'owner', ua: reqInfo.ua || '' };
    audit('invite.update', { ...who, changes });
    if (changes.paused) {
      audit('guest.paused', { ...who, paused: pauseNow });
      if (pauseNow) {
        endWaits(inv.id, 'paused');
        stopChatTurn(inv.id);
      }
    }
    return { invite: publicInvite(inv) };
  }

  /** The invites, for one doc when doc is given (the root doc of the invite). */
  function listInvites(doc) {
    return invites.filter((inv) => !doc || inv.doc === doc).map(publicInvite);
  }

  /**
   * Notes for the owner's review tray: those on a doc and its sub-pages when doc is given (a note on a deleted doc is still
   * listed under its own id), and with that status when status is given.
   */
  function listNotes({ doc, status } = {}) {
    let scope = null;
    if (doc) {
      scope = new Set(docs.subtree(doc).map((d) => d.id));
      scope.add(doc);
    }
    return notes.filter((n) => (!scope || scope.has(n.doc)) && (!status || n.status === status)).map(adminNote);
  }

  /** The chat activity for one doc tree when doc is given (the invite's root doc), else all of it. Newest last. */
  function listActivity(doc) {
    let scope = null;
    if (doc) {
      scope = new Set(docs.subtree(doc).map((d) => d.id));
      scope.add(doc);
    }
    return activity.filter((a) => !scope || scope.has(a.doc)).map(chatLib.activityView);
  }

  /** The note with this id, or a 404. */
  function noteById(id) {
    const n = notes.find((x) => x.id === id);
    if (!n) throw fail(404, 'no such note');
    return n;
  }

  /**
   * Approves a pending note: { as: 'comment' | 'block', text? }. With text, it is an edit and approve, and the text is the
   * one that goes into the doc. The doc change is made first, so a failed write leaves the note pending. Returns { note, ref }.
   */
  function approveNote(id, b, reqInfo = {}) {
    const n = noteById(id);
    if (n.status !== 'pending') throw fail(409, 'that note is not pending');
    if (b.as !== 'comment' && b.as !== 'block') throw fail(400, 'as must be comment or block');
    const edited = b.text !== undefined && b.text !== null;
    const text = edited ? checkNoteText(b.text) : n.text;
    const out = docs.applyGuestNote(n.doc, { blockId: n.block, quote: n.quote, text, guest: n.guest, as: b.as });
    const at = iso(now());
    n.status = 'approved';
    n.resolved = { as: b.as, at, text };
    save(notesFile, notes);
    audit(edited ? 'note.edit_approve' : 'note.approve', { invite: n.invite, guest: n.guest, doc: n.doc, note: n.id, ip: reqInfo.ip || 'owner', ua: reqInfo.ua || '' });
    wakeDoc(n.doc);
    emitAttention();
    return { note: adminNote(n), ref: out.ref };
  }

  /** Rejects a pending note: the guest's copy shows it as rejected. */
  function rejectNote(id, reqInfo = {}) {
    const n = noteById(id);
    if (n.status !== 'pending') throw fail(409, 'that note is not pending');
    n.status = 'rejected';
    n.resolved = { as: 'reject', at: iso(now()), text: null };
    save(notesFile, notes);
    audit('note.reject', { invite: n.invite, guest: n.guest, doc: n.doc, note: n.id, ip: reqInfo.ip || 'owner', ua: reqInfo.ua || '' });
    wakeDoc(n.doc);
    emitAttention();
    return { note: adminNote(n) };
  }

  /** Marks the notes on a doc tree as seen by the owner (the doc and its sub-pages). Returns the review numbers. */
  function markSeen(docId) {
    const tree = new Set(docs.subtree(docId).map((d) => d.id));
    tree.add(docId);
    let changedAny = false;
    for (const n of notes) {
      if (tree.has(n.doc) && !n.seen) {
        n.seen = true;
        changedAny = true;
      }
    }
    if (changedAny) {
      save(notesFile, notes);
      emitAttention();
    }
    return attention();
  }

  /**
   * The wrappit page references in a doc tree, for the owner's invite dialog: each with its state, whether the owner has shared it,
   * and its shared link when it has one. Owner links are listed without any address.
   */
  async function pageList(docId) {
    const tree = docs.subtree(docId);
    if (tree.length === 0) throw fail(404, 'no such doc');
    // The listing first: pageRefs and sharedUrlFor read the last listing.
    const known = await pages.listPages();
    const refs = pages.pageRefs(textsOf(tree));
    const stateOf = new Map(known.map((p) => [p.name, p.state]));
    const out = [];
    for (const r of refs) {
      if (r.kind === 'owner') {
        out.push({ kind: 'owner', name: null, state: null, viewersWrite: false, shared: false });
        continue;
      }
      const url = pages.sharedUrlFor(r.name);
      // shared is the flag coder B defined: a read-only shared link in the doc. url is that link, when there is one.
      const item = { kind: r.kind, name: r.name, state: stateOf.get(r.name) || (r.kind === 'shared' ? 'link' : 'private'), viewersWrite: r.viewersWrite === true, shared: r.kind === 'shared' && r.viewersWrite !== true };
      if (url) item.url = url;
      out.push(item);
    }
    return out;
  }

  /**
   * Shares one page read-only, when the page is linked in the doc tree. Body: { name, doc, confirm: true }. Only a page
   * named in the tree can be shared. Returns { name, url }.
   */
  async function sharePage(b, reqInfo = {}) {
    if (b.confirm !== true) throw fail(400, 'confirm must be true to share a page');
    if (typeof b.name !== 'string' || typeof b.doc !== 'string') throw fail(400, 'a page share needs a name and a doc');
    const linked = (await pageList(b.doc)).some((p) => p.name === b.name && p.kind !== 'owner');
    if (!linked) throw fail(404, 'that page is not linked in this doc');
    let result;
    try {
      result = await pages.share(b.name, { readOnly: true });
    } catch (err) {
      if (err.status) throw err;
      throw fail(502, 'wrappit did not share the page');
    }
    audit('page.share', { doc: b.doc, page: b.name, ip: reqInfo.ip || 'owner', ua: reqInfo.ua || '' });
    // An open guest view picks the new link up without a reload: every invite tree that holds the page is woken.
    wakeTreesHolding(b.doc);
    return { name: result.name, url: result.url };
  }

  // The owner's app routes (protected by the owner's token in server/index.js like every /api route). Each fn gets (m, body, query).
  const param = (m) => decodeURIComponent(m[1]);
  const routes = [
    { method: 'GET', re: /^\/api\/guest\/invites$/, fn: (m, b, q) => ({ invites: listInvites(q.get('doc') || '') }) },
    {
      method: 'POST',
      re: /^\/api\/guest\/invites$/,
      fn: (m, b) => new Reply(201, createInvite(b, { ip: 'owner' })),
    },
    { method: 'POST', re: /^\/api\/guest\/invites\/([^/]+)\/revoke$/, fn: (m) => revokeInvite(param(m), { ip: 'owner' }) },
    { method: 'POST', re: /^\/api\/guest\/invites\/([^/]+)\/update$/, fn: (m, b) => updateInvite(param(m), b, { ip: 'owner' }) },
    {
      method: 'GET',
      re: /^\/api\/guest\/notes$/,
      fn: (m, b, q) => ({ notes: listNotes({ doc: q.get('doc') || '', status: q.get('status') || '' }) }),
    },
    { method: 'GET', re: /^\/api\/guest\/attention$/, fn: () => attention() },
    {
      method: 'POST',
      re: /^\/api\/guest\/notes\/seen$/,
      fn: (m, b) => {
        if (typeof b.doc !== 'string' || !b.doc) throw fail(400, 'doc must be a doc id');
        return markSeen(b.doc);
      },
    },
    { method: 'POST', re: /^\/api\/guest\/notes\/([^/]+)\/approve$/, fn: (m, b) => approveNote(param(m), b, { ip: 'owner' }) },
    { method: 'POST', re: /^\/api\/guest\/notes\/([^/]+)\/reject$/, fn: (m) => rejectNote(param(m), { ip: 'owner' }) },
    {
      method: 'GET',
      re: /^\/api\/guest\/pages$/,
      fn: async (m, b, q) => {
        if (!q.get('doc')) throw fail(400, 'doc is needed');
        return { pages: await pageList(q.get('doc')) };
      },
    },
    { method: 'POST', re: /^\/api\/guest\/pages\/share$/, fn: (m, b) => sharePage(b, { ip: 'owner' }) },
    // The owner's tray summary of the guest chat: what each guest asked, the PM's answer, and the notes it proposed.
    { method: 'GET', re: /^\/api\/guest\/activity$/, fn: (m, b, q) => ({ activity: listActivity(q.get('doc') || '') }) },
  ];

  // The PM's routes (ctx.guest.pmRoutes; index.js adds them to the main server, where the PM's token and the guest turn decide who may call them).
  const pmRoutes = [
    { method: 'GET', re: /^\/api\/guest\/pm\/pages$/, fn: () => pmPages() },
    { method: 'GET', re: /^\/api\/guest\/pm\/page$/, fn: (m, b, q) => pmPage(q) },
    { method: 'POST', re: /^\/api\/guest\/pm\/note$/, fn: (m, b) => pmNote(b) },
    { method: 'POST', re: /^\/api\/guest\/pm\/reply$/, fn: (m, b) => pmReply(b) },
  ];

  // Bus: a doc change wakes the long-polls on that doc. The note changes are sent in the functions above.
  const onDocUpdate = (ev) => {
    if (ev && typeof ev.id === 'string') wakeDoc(ev.id);
  };
  bus.on('doc.update', onDocUpdate);

  /** Stops the guest server and stops listening to the bus. index.js calls this when the backend closes. */
  async function close() {
    bus.off('doc.update', onDocUpdate);
    await closeServer();
  }

  load();

  return {
    routes,
    pmRoutes,
    startServer,
    close,
    handle,
    createInvite,
    revokeInvite,
    listInvites,
    listNotes,
    attention,
    markSeen,
    approveNote,
    rejectNote,
    inviteUsable,
    _internals: {
      clientIp,
      ipKey,
      auditThrottled,
      noteAuthFail,
      authFailsSize: () => authFails.size,
      throttledSize: () => throttled.size,
      authFailRate,
      GUEST_ROUTES,
      hashToken,
      newToken,
      cleanText,
      checkNoteText,
      safeHref,
      cleanMarks,
      sanitizeBlock,
      bucket,
      statusOf,
      inviteFor,
      clientIp,
      limits: { inviteRate, LIMIT_DEFAULTS, LIMIT_CEILINGS, LIMIT_FLOORS, NOTES_PER_INVITE_MAX, NOTES_ALL_MAX, POLLS_PER_INVITE, POLL_MS },
      chatGate,
      chatPerDayAll,
      chatPerDayAllOf,
      chatOf,
      state: () => ({ invites, notes, activity }),
      activityFile,
      chatFile: (invId) => chatLib.chatFileOf(dir, invId),
      paceCheck,
      limitsFrom,
      usageView,
      updateInvite,
      files: { invitesFile, notesFile, auditFile },
      pollsOf,
      waiterCount: () => waiters.size,
      loadError: () => loadError,
      authFailsOf: (ip) => (authFails.get(ip) ? authFails.get(ip).times.length : 0),
      blockedFor,
      baseUrl,
    },
  };
}

module.exports = { create, GUEST_ROUTES, hashToken, bucket, sanitizeBlock, safeHref, cleanText, checkNoteText, cleanMarks };
