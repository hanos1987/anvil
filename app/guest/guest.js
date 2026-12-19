'use strict';
// Guest view: the read-only doc page that an invite link opens. The guest server (server/guest.js) serves this file with
// index.html and guest.css, and nothing else. Every bit of text from the doc or from a note goes in with textContent or
// createElement, never innerHTML, so nothing from the doc can run as markup. The render helpers (renderNode, safeHref) are
// plain functions that load under node for the tests; the page itself starts only in a browser.

const GUEST_API = '/g/api/';
// The id shapes the server makes (server/doccore.js). They are checked again before a request is built from them.
const DOC_ID_RE = /^doc-[0-9a-f]{12}$/;
const ASSET_ID_RE = /^asset-[0-9a-f]{12}$/;
// A shared page link: https, host pages.wrappit.dev, and one token as the whole path. The server checks the same thing.
const PAGE_PATH_RE = /^\/[A-Za-z0-9_-]{20,64}\/?$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{20,100}$/;
const NOTE_MAX = 1000;
const QUOTE_MAX = 200;
const SVG_NS = 'http://www.w3.org/2000/svg';
const EXPIRED_TEXT = 'This invite link has expired or was revoked';
// The owner's name as this page says it: "the owner" until /g/api/me gives the real one. The texts below keep {owner} (or
// {Owner} at the start of a sentence) where the name goes, and say() puts it in.
let ownerName = 'the owner';
function say(text) {
  return text.replace(/\{(owner|Owner)\}/g, (m, w) => (w === 'Owner' ? ownerName.charAt(0).toUpperCase() + ownerName.slice(1) : ownerName));
}
// Sets the owner's name for the texts (say) and for the words marked data-owner-name in the page.
function setOwnerName(name) {
  ownerName = name;
  document.querySelectorAll('[data-owner-name]').forEach((el) => { el.textContent = name; });
}
const CHAT_OFF_TEMPLATE = 'Chat is off. {Owner} can turn it on. You can still leave a sticky note with the Note button.';
const PAUSED_TEMPLATE = '{Owner} has paused your access for now. This page comes back on its own when {owner} turns access back on.';
// One dictation clip stops by itself after a minute (the pace rule), and a paused invite is looked at again every minute.
const DICTATE_MAX_MS = 60000;
const PAUSE_RECHECK_MS = 60000;
// The guest chat: the log keeps its newest messages, and the message box takes up to the server's limit (1000, 2000 at most).
const CHAT_KEEP = 100;
const CHAT_MAX_DEFAULT = 1000;
const CHAT_MAX_CEIL = 2000;
// The words a guest sees when chat is off for the invite (the same sentence the server sends), and when the owner pauses access.

/** True for a plain object: not null, not an array. */
function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** True for a finite number. */
function finite(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/** True for an array of exactly n finite numbers. */
function finiteArray(a, n) {
  return Array.isArray(a) && a.length === n && a.every(finite);
}

/** An element made by the given document, with one class when a class is given. */
function make(dom, tag, cls) {
  const el = dom.createElement(tag);
  if (cls) el.classList.add(cls);
  return el;
}

/** An element holding one child, for the mark that wraps a piece of text. */
function wrap(dom, tag, child, cls) {
  const el = make(dom, tag, cls);
  el.appendChild(child);
  return el;
}

/** The plain-object children of a list, a table or a row. */
function itemsOf(node) {
  return Array.isArray(node.content) ? node.content.filter(isObj) : [];
}

/** All the text inside a node, with no markup. Used for code blocks and for block types this page does not know. */
function plainText(node) {
  if (!isObj(node)) return '';
  if (node.type === 'text') return String(node.text == null ? '' : node.text);
  if (node.type === 'hardBreak') return ' ';
  return (Array.isArray(node.content) ? node.content : []).map(plainText).join('');
}

/**
 * The href of a link the guest may open, or null. Only an https address on pages.wrappit.dev whose path is one shared-page
 * token passes, the same check the server makes. Owner links, other hosts, javascript: and anything with a user name, a
 * port, a query or a space around it give null. Never throws.
 */
function safeHref(href) {
  if (typeof href !== 'string' || href !== href.trim() || href.length > 300) return null;
  let u;
  try {
    u = new URL(href);
  } catch (err) {
    return null;
  }
  if (u.protocol !== 'https:' || u.hostname !== 'pages.wrappit.dev') return null;
  if (u.username || u.password || u.port || u.search || u.hash) return null;
  if (!PAGE_PATH_RE.test(u.pathname)) return null;
  return href;
}

/**
 * Puts inline children (text and hard breaks) into a parent. Any other inline child gives its plain text, so nothing in
 * the doc is ever read as markup.
 */
function appendInline(parent, nodes, dom) {
  for (const n of Array.isArray(nodes) ? nodes : []) {
    if (!isObj(n)) continue;
    if (n.type === 'hardBreak') parent.appendChild(make(dom, 'br'));
    else if (n.type === 'text') parent.appendChild(markedText(n, dom));
    else parent.appendChild(dom.createTextNode(plainText(n)));
  }
}

/**
 * One piece of text with its marks. The marks wrap the text from the inside out: code, bold, italic, strike, highlight,
 * then the link (or the muted text of a blocked page link). A highlight takes its colour only when it is a six-digit hex.
 */
function markedText(n, dom) {
  let out = dom.createTextNode(String(n.text == null ? '' : n.text));
  const marks = Array.isArray(n.marks) ? n.marks.filter(isObj) : [];
  const mark = (type) => marks.find((m) => m.type === type);
  if (mark('code')) out = wrap(dom, 'code', out);
  if (mark('bold')) out = wrap(dom, 'strong', out);
  if (mark('italic')) out = wrap(dom, 'em', out);
  if (mark('strike')) out = wrap(dom, 's', out);
  const hl = mark('highlight');
  if (hl) {
    const el = wrap(dom, 'mark', out);
    const color = isObj(hl.attrs) ? hl.attrs.color : undefined;
    if (typeof color === 'string' && HEX_COLOR_RE.test(color)) el.style.backgroundColor = color;
    out = el;
  }
  const link = mark('pageLink');
  if (link) {
    const href = safeHref(isObj(link.attrs) ? link.attrs.href : undefined);
    if (href) {
      const a = wrap(dom, 'a', out);
      a.setAttribute('href', href);
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
      out = a;
    } else {
      out = wrap(dom, 'span', out, 'g-muted');
    }
  }
  if (mark('pageBlocked')) out = wrap(dom, 'span', out, 'g-muted');
  return out;
}

/**
 * Puts the children of a list item, a cell or a quote into a parent: blocks as blocks (a paragraph becomes a p), bare text
 * as text.
 */
function appendBlocks(parent, nodes, dom) {
  for (const n of Array.isArray(nodes) ? nodes : []) {
    if (!isObj(n)) continue;
    if (n.type === 'text' || n.type === 'hardBreak') {
      appendInline(parent, [n], dom);
    } else {
      const el = renderNode(n, dom);
      if (el) parent.appendChild(el);
    }
  }
}

/**
 * One stroke of a picture as an SVG shape, in the picture's own pixels (w by h). A stroke with a bad colour or bad numbers
 * gives null and is left out. The three kinds are a pen line, an arrow and a box, as the editor draws them.
 */
function strokeEl(s, w, h, dom) {
  if (!isObj(s) || typeof s.c !== 'string' || !HEX_COLOR_RE.test(s.c) || !finite(s.w)) return null;
  const sw = s.w * w;
  const shape = (tag, attrs) => {
    const el = dom.createElementNS(SVG_NS, tag);
    for (const k of Object.keys(attrs)) el.setAttribute(k, String(attrs[k]));
    return el;
  };
  if (s.k === 'pen' && Array.isArray(s.p)) {
    const pts = s.p.filter((pt) => finiteArray(pt, 2)).map(([x, y]) => `${x * w},${y * h}`).join(' ');
    return shape('polyline', { fill: 'none', stroke: s.c, 'stroke-width': sw, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', points: pts });
  }
  if (s.k === 'arrow' && finiteArray(s.a, 4)) {
    const x1 = s.a[0] * w;
    const y1 = s.a[1] * h;
    const x2 = s.a[2] * w;
    const y2 = s.a[3] * h;
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const len = Math.max(10, sw * 4);
    const left = `${x2 - len * Math.cos(ang - 0.45)},${y2 - len * Math.sin(ang - 0.45)}`;
    const right = `${x2 - len * Math.cos(ang + 0.45)},${y2 - len * Math.sin(ang + 0.45)}`;
    const g = dom.createElementNS(SVG_NS, 'g');
    g.appendChild(shape('line', { x1, y1, x2, y2, stroke: s.c, 'stroke-width': sw, 'stroke-linecap': 'round' }));
    g.appendChild(shape('polygon', { points: `${x2},${y2} ${left} ${right}`, fill: s.c }));
    return g;
  }
  if (Array.isArray(s.r) && finiteArray(s.r, 4)) {
    const [x, y, bw, bh] = s.r;
    return shape('rect', { x: x * w, y: y * h, width: bw * w, height: bh * h, fill: 'none', stroke: s.c, 'stroke-width': sw });
  }
  return null;
}

/**
 * A picture block: the figure with its img. The img has no src here; the page fills it in with the picture's bytes (fetched
 * with the invite header), so renderNode never makes a request. Strokes are drawn over it as SVG.
 */
function imageFigure(attrs, dom) {
  const a = isObj(attrs) ? attrs : {};
  const fig = make(dom, 'figure', 'g-figure');
  const frame = make(dom, 'div', 'g-frame');
  const img = make(dom, 'img', 'g-pic');
  img.setAttribute('alt', typeof a.alt === 'string' ? a.alt : '');
  if (typeof a.asset === 'string') img.setAttribute('data-asset', a.asset);
  if (finite(a.w) && a.w > 0) img.setAttribute('width', String(a.w));
  if (finite(a.h) && a.h > 0) img.setAttribute('height', String(a.h));
  frame.appendChild(img);
  if (Array.isArray(a.strokes) && finite(a.w) && finite(a.h) && a.w > 0 && a.h > 0) {
    const svg = dom.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'g-strokes');
    svg.setAttribute('viewBox', `0 0 ${a.w} ${a.h}`);
    svg.setAttribute('aria-hidden', 'true');
    for (const s of a.strokes) {
      const shape = strokeEl(s, a.w, a.h, dom);
      if (shape) svg.appendChild(shape);
    }
    frame.appendChild(svg);
  }
  fig.appendChild(frame);
  return fig;
}

/**
 * The element for one top-level block of a doc, read-only: a paragraph, a heading, the lists (a task shows a checkbox that
 * cannot be ticked), a quote, a code block, a rule, a table or a picture. A video or a folder link shows the same muted
 * note the server gives a guest, and a block type this page does not know shows its text. Returns null for a value that is
 * not a block. dom is the document to build with (the page's, or a stub in the tests).
 */
function renderNode(node, dom) {
  const d = dom || document;
  if (!isObj(node)) return null;
  switch (node.type) {
    case 'paragraph': {
      const p = make(d, 'p');
      appendInline(p, node.content, d);
      return p;
    }
    case 'heading': {
      // The editor's levels are 1 to 3: a number is clamped to that range, and a missing level reads as 2.
      const raw = Math.round(Number(isObj(node.attrs) ? node.attrs.level : NaN));
      const level = Number.isFinite(raw) ? Math.min(3, Math.max(1, raw)) : 2;
      const h = make(d, 'h' + level);
      appendInline(h, node.content, d);
      return h;
    }
    case 'bulletList':
    case 'orderedList': {
      const list = make(d, node.type === 'orderedList' ? 'ol' : 'ul');
      for (const item of itemsOf(node)) {
        const li = make(d, 'li');
        appendBlocks(li, item.content, d);
        list.appendChild(li);
      }
      return list;
    }
    case 'taskList': {
      const list = make(d, 'ul', 'g-tasks');
      for (const item of itemsOf(node)) {
        const li = make(d, 'li');
        // The box is read-only: the guest sees the state the owner left it in.
        const box = make(d, 'input');
        box.setAttribute('type', 'checkbox');
        box.disabled = true;
        box.checked = !!(isObj(item.attrs) && item.attrs.checked);
        li.appendChild(box);
        const body = make(d, 'div', 'g-task-body');
        appendBlocks(body, item.content, d);
        li.appendChild(body);
        list.appendChild(li);
      }
      return list;
    }
    case 'blockquote': {
      const q = make(d, 'blockquote');
      appendBlocks(q, node.content, d);
      return q;
    }
    case 'codeBlock': {
      const pre = make(d, 'pre');
      const code = make(d, 'code');
      code.appendChild(d.createTextNode(plainText(node)));
      pre.appendChild(code);
      return pre;
    }
    case 'horizontalRule':
      return make(d, 'hr');
    case 'table': {
      // The wrapper scrolls sideways on a phone, so a wide table never pushes the page wider than the screen.
      const outer = make(d, 'div', 'g-table-wrap');
      const table = make(d, 'table');
      for (const row of itemsOf(node)) {
        const tr = make(d, 'tr');
        for (const cell of itemsOf(row)) {
          const td = make(d, cell.type === 'tableHeader' ? 'th' : 'td');
          appendBlocks(td, cell.content, d);
          tr.appendChild(td);
        }
        table.appendChild(tr);
      }
      outer.appendChild(table);
      return outer;
    }
    case 'docImage':
      return imageFigure(node.attrs, d);
    case 'video':
    case 'folderLink': {
      const p = make(d, 'p', 'g-muted-block');
      p.appendChild(d.createTextNode('[not shown to guests]'));
      return p;
    }
    default: {
      const p = make(d, 'p');
      p.appendChild(d.createTextNode(plainText(node)));
      return p;
    }
  }
}

/**
 * How many seconds a rate limit asks the guest to wait: the retryAfter in the server's JSON body when it gives one, else the
 * Retry-After header, else 5.
 */
function retryWait(err) {
  const body = isObj(err) && isObj(err.body) ? err.body.retryAfter : undefined;
  if (finite(body) && body > 0) return Math.ceil(body);
  if (err && err.retryAfter > 0) return err.retryAfter;
  return 5;
}

/** Whole seconds left in a dictation clip that started at startedMs and may run maxMs. Never below 0. */
function clipSeconds(startedMs, nowMs, maxMs) {
  return Math.max(0, Math.ceil((maxMs - (nowMs - startedMs)) / 1000));
}

/**
 * The chat log once new messages come in. state is { list, last }: the messages kept and the highest message number seen.
 * incoming is the server's list. A message already seen is skipped, the rest are added in number order, and the log keeps
 * its newest CHAT_KEEP messages. Gives a new state; the state passed in is not changed.
 */
function mergeChat(state, incoming) {
  const list = state.list.slice();
  let last = state.last;
  const fresh = (Array.isArray(incoming) ? incoming : []).filter((m) => isObj(m) && finite(m.n)).sort((a, b) => a.n - b.n);
  for (const m of fresh) {
    if (m.n > last) {
      list.push(m);
      last = m.n;
    }
  }
  return { list: list.slice(-CHAT_KEEP), last };
}

/**
 * The server's own friendly message from its JSON body ({ message }), shown as it is, or the fallback when the body has none.
 */
function friendlyText(err, fallback) {
  return err && isObj(err.body) && typeof err.body.message === 'string' && err.body.message ? err.body.message : fallback;
}

/**
 * Why a note's Send is off, in words for the guest, or '' when there is nothing to say (an empty note needs no reason).
 * o is { len, max, waitSecs, paused, stopped }: the length of the note and its limit, the seconds a rate limit still asks
 * for (0 when none), and the page state. The ended link comes first, then a pause, then the length, then the wait.
 */
function sendOffReason(o) {
  if (o.stopped) return say(EXPIRED_TEXT + '. Ask {owner} for a new link.');
  if (o.paused) return say(PAUSED_TEMPLATE);
  if (o.len > o.max) return `This note is over ${o.max} characters. Shorten it to send.`;
  if (o.waitSecs > 0) return `Notes are coming in too fast. Send comes back in ${waitText(o.waitSecs)}.`;
  return '';
}

// Under node (the tests) the render helpers and the pure helpers are exported. In the browser the page starts at the bottom.
if (typeof module !== 'undefined') {
  module.exports = { CHAT_OFF_TEXT: say(CHAT_OFF_TEMPLATE), renderNode, safeHref, mergeChat, retryWait, clipSeconds, friendlyText, sendOffReason };
}

// ---- the page (browser only) ------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

let token = '';             // the invite token: kept here only, never in storage or the address bar
let me = null;              // { name, doc: { id, title }, expires } from /g/api/me
let tree = [];              // the pages of the invite's tree: [{ id, title, parent }]
let view = null;            // the open doc: { id, title, rev, blocks }
let myNotes = [];           // this doc's own notes, as the server gives them
let loopGen = 0;            // bumped on each page switch, so the old follow loop stops
let inflight = null;        // the AbortController of the doc request that is waiting now
let stopped = false;        // true once the link is expired or revoked: nothing more is sent
let composer = null;        // the note being written: { block, quote, text, dictated }, or null
let composerEls = null;     // the DOM of the note card: { card, ta, count, send, dictate, tip, err }
let sending = false;        // a note is on its way to the server
let blockEls = new Map();   // block id -> the wrapper element it was drawn in
let assetUrls = new Map();  // doc/asset -> blob: URL of a picture already fetched
let recognition = null;     // the running speech recognition, while dictating
let recKind = null;         // which box the running clip writes into: 'note' or 'chat'
let dictateStarted = 0;     // when the running clip started (ms), for its one-minute cap
let dictateTimer = 0;       // the one-second tick that shows the countdown and stops the clip
let flashTimer = 0;
let paused = false;         // the owner has paused this invite: the page waits and looks again
let currentDocId = null;    // the doc last opened, so a resume can open it again
let pauseTimer = 0;         // the next look at /g/api/me while paused
let sendBlockedUntil = 0;   // ms timestamp: Send stays off until a rate limit's wait is over
let sendRetryTimer = 0;     // wakes the note's Send button when that wait is over
let chatGen = 0;            // bumped to stop the chat long-poll loop
let chatCtl = null;         // the AbortController of the chat request that is waiting now
let chatMsgs = [];          // the chat log: [{ n, role: 'guest' | 'pm', text, ts }]
let chatLast = 0;           // the highest chat message number seen
let chatBusy = false;       // Helper is working on a message
let chatSending = false;    // a chat message is on its way to the server
let chatBlockedUntil = 0;   // ms timestamp: chat Send stays off until a rate limit's wait is over
let chatRetryTimer = 0;     // wakes the chat Send button when that wait is over
let chatDictated = false;   // the chat message box has dictated words in it
let chatMax = CHAT_MAX_DEFAULT; // the most characters a chat message may have (the server can lower or raise it)
let chatOff = false;        // the owner has turned chat off for this invite: the box and its buttons are off, and the page looks again each minute
let chatOffTimer = 0;       // the next look at /g/api/me while chat is off

/** An error from the guest server: its HTTP status (0 when the network failed), Retry-After seconds, and the parsed body. */
class GuestError extends Error {
  constructor(status, retryAfter, body) {
    super('HTTP ' + status);
    this.status = status;
    this.retryAfter = retryAfter;
    this.body = body;
  }
}

/** Retry-After as whole seconds: 0 when it is missing or not a positive number. */
function parseRetry(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * One request to the guest server, with the invite token in the Authorization header. Gives the parsed JSON, or throws a
 * GuestError for a status that is not 2xx. An aborted request throws its AbortError as it is.
 */
async function api(path, opts) {
  const o = opts || {};
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
  const init = { method: o.method || 'GET', headers, cache: 'no-store', signal: o.signal };
  if (o.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(o.body);
  }
  let res;
  try {
    res = await fetch(GUEST_API + path, init);
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    throw new GuestError(0, 0, null);
  }
  let body = null;
  try {
    body = await res.json();
  } catch (err) {
    body = null;
  }
  if (!res.ok) throw new GuestError(res.status, parseRetry(res.headers.get('Retry-After')), body);
  return body;
}

/** A promise that waits for ms milliseconds. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** How long to wait before the next try: the server's Retry-After when it gives one, else 1, 2, 4 ... up to 30 seconds. */
function backoffMs(err, fails) {
  if (err && err.status === 429 && err.retryAfter > 0) return Math.min(err.retryAfter, 600) * 1000;
  return Math.min(30000, 1000 * 2 ** (fails - 1));
}

/** A date and time for a person to read, or '' when the value is not a date. */
function timeText(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
}

/**
 * Takes the invite token out of the fragment (#t=...) and out of the address bar, and gives it back. The token then lives
 * only in the page's memory. Gives '' when there is no usable token.
 */
function takeToken() {
  const m = /(?:^#|&)t=([^&]*)/.exec(location.hash || '');
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  const v = m ? m[1] : '';
  return TOKEN_RE.test(v) ? v : '';
}

/** Shows the live dot: on while the server answers, off with a word while the page retries. */
function setLive(on, text) {
  const el = $('g-live');
  el.classList.toggle('g-live-on', !!on);
  el.classList.toggle('g-live-off', !on);
  $('g-live-text').textContent = text || (on ? 'live' : 'reconnecting');
}

/** Shows a message in place of the doc (loading, or why there is no page to show). An empty text hides it. */
function showStatus(text) {
  const el = $('g-status');
  el.textContent = text || '';
  el.hidden = !text;
  $('g-page').hidden = !!text;
}

/** A short line at the top of the page for a moment (a note sent, a note withdrawn). */
function flash(text) {
  const el = $('g-flash');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { el.hidden = true; }, 6000);
}

/** True when the error is a 401: the link is expired or revoked, so the page stops for good. */
function isExpiredError(err) {
  if (err && err.status === 401) {
    expired();
    return true;
  }
  return false;
}

/** The link no longer works: stop every request, drop the note being written and say so. */
function expired() {
  if (stopped) return;
  stopped = true;
  loopGen += 1;
  chatGen += 1;
  if (inflight) inflight.abort();
  if (chatCtl) chatCtl.abort();
  clearTimeout(pauseTimer);
  composer = null;
  remountComposer();
  setLive(false, 'stopped');
  $('g-note-page').disabled = true;
  $('g-note-page').title = say(EXPIRED_TEXT + '. Ask {owner} for a new link.');
  updateChatUI();
  showStatus(say(EXPIRED_TEXT + '. Ask {owner} for a new link.'));
}

/** True for the 403 the server gives while the owner has paused this invite. */
function isPausedError(err) {
  return !!(err && err.status === 403 && isObj(err.body) && err.body.error === 'paused');
}

/**
 * The owner has paused this invite: every request stops, the note being written is dropped, and the page says so calmly. The
 * page looks again at /g/api/me once a minute and opens the doc again when the pause is over. The owner's own words are shown
 * when the server sends them.
 */
function enterPaused(err) {
  if (stopped) return;
  paused = true;
  loopGen += 1;
  chatGen += 1;
  if (inflight) inflight.abort();
  if (chatCtl) chatCtl.abort();
  composer = null;
  remountComposer();
  setLive(false, 'paused');
  $('g-note-page').disabled = true;
  $('g-note-page').title = say(PAUSED_TEMPLATE);
  updateChatUI();
  const msg = err && isObj(err.body) && typeof err.body.message === 'string' ? err.body.message : '';
  showStatus((msg || say('{Owner} has paused your access for now.')) + say(' This page comes back on its own when {owner} turns access back on.'));
  clearTimeout(pauseTimer);
  pauseTimer = setTimeout(resumeCheck, PAUSE_RECHECK_MS);
}

/** Looks at /g/api/me while paused. Still paused: wait another minute. Access back: open the doc and the chat again. */
async function resumeCheck() {
  if (!paused || stopped) return;
  try {
    const data = await api('me');
    if (isObj(data) && data.paused === true) {
      pauseTimer = setTimeout(resumeCheck, PAUSE_RECHECK_MS);
      return;
    }
    paused = false;
    $('g-note-page').disabled = false;
    $('g-note-page').title = '';
    showStatus('');
    refreshTree();
    if (currentDocId) openDoc(currentDocId);
    setChatOff(chatIsOff(data));
    startChat();
  } catch (err) {
    if (isExpiredError(err)) return;
    pauseTimer = setTimeout(resumeCheck, PAUSE_RECHECK_MS);
  }
}

/** A wait in words for a person: seconds under a minute and a half, else minutes. */
function waitText(s) {
  if (!s) return 'a few minutes';
  if (s < 90) return `${s} seconds`;
  return `${Math.ceil(s / 60)} minutes`;
}

/** Holds Send off until the rate limit's wait is over, then turns it back on. */
function blockSend(err) {
  const secs = retryWait(err);
  sendBlockedUntil = Date.now() + secs * 1000;
  clearTimeout(sendRetryTimer);
  sendRetryTimer = setTimeout(updateComposer, secs * 1000 + 50);
}

/** Holds the chat's Send off until the server's wait is over, then turns it back on. */
function blockChat(err) {
  const secs = retryWait(err);
  chatBlockedUntil = Date.now() + secs * 1000;
  clearTimeout(chatRetryTimer);
  chatRetryTimer = setTimeout(updateChatUI, secs * 1000 + 50);
}

/** True when /g/api/me says chat is off for this invite (chat.enabled is false). An old server that says nothing means on. */
function chatIsOff(data) {
  return isObj(data) && isObj(data.chat) && data.chat.enabled === false;
}

/** True for the 429 the server gives when chat is off for the invite. */
function isChatOffError(err) {
  return !!(err && isObj(err.body) && err.body.error === 'chat_off');
}

/**
 * Turns the chat's off state on or off. Off: the message box, Dictate and Send are off and the panel says why, and /g/api/me
 * is looked at again each minute. The chat log stays on the page either way.
 */
function setChatOff(off) {
  clearTimeout(chatOffTimer);
  chatOffTimer = 0;
  chatOff = off;
  const el = $('g-chat-off');
  el.textContent = off ? say(CHAT_OFF_TEMPLATE) : '';
  el.hidden = !off;
  if (off && recKind === 'chat') stopDictation();
  if (off && !stopped && !paused) chatOffTimer = setTimeout(chatOffCheck, PAUSE_RECHECK_MS);
  updateChatUI();
}

/** Looks at /g/api/me while chat is off. Chat on again: the box comes back and the chat log starts again. */
async function chatOffCheck() {
  chatOffTimer = 0;
  if (!chatOff || stopped || paused) return;
  try {
    const data = await api('me');
    if (stopped || paused) return;
    if (!chatIsOff(data)) {
      setChatOff(false);
      startChat();
      return;
    }
    chatOffTimer = setTimeout(chatOffCheck, PAUSE_RECHECK_MS);
  } catch (err) {
    if (isExpiredError(err)) return;
    if (isPausedError(err)) {
      enterPaused(err);
      return;
    }
    chatOffTimer = setTimeout(chatOffCheck, PAUSE_RECHECK_MS);
  }
}

/**
 * The words for a note that did not go. A rate limit shows the server's own friendly message as it is, else a plain line
 * with the wait. A refused note says why.
 */
function noteErrorText(err) {
  if (err.status === 429) return friendlyText(err, `Notes are coming in too fast. Try again in ${waitText(retryWait(err))}.`);
  if (err.status === 0) return 'Could not reach the guest view. Check your connection and try again.';
  const msg = isObj(err.body) && typeof err.body.error === 'string' ? err.body.error : '';
  return msg ? `Not sent: ${msg}.` : 'Not sent. Try again in a moment.';
}

/** The browser's speech recognition class, or null where the browser has none. */
function speechClass() {
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

/** Gets the page list of the invite's tree for the sidebar. A failure keeps the list there is. */
async function refreshTree() {
  try {
    const data = await api('tree');
    tree = isObj(data) && Array.isArray(data.pages) ? data.pages.filter((p) => isObj(p) && typeof p.id === 'string') : [];
    renderTree();
  } catch (err) {
    if (isPausedError(err)) enterPaused(err);
    else isExpiredError(err);
  }
}

/** Draws the page list as a nested list. A page whose parent is not in the list is shown at the top. */
function renderTree() {
  const nav = $('g-tree');
  nav.textContent = '';
  const ids = new Set(tree.map((p) => p.id));
  const kids = new Map();
  for (const p of tree) {
    const key = typeof p.parent === 'string' && ids.has(p.parent) ? p.parent : null;
    if (!kids.has(key)) kids.set(key, []);
    kids.get(key).push(p);
  }
  const seen = new Set();
  const listOf = (parentId, depth) => {
    const here = (kids.get(parentId) || []).filter((p) => !seen.has(p.id));
    if (!here.length) return null;
    const ul = make(document, 'ul', 'g-tree-list');
    for (const p of here) {
      seen.add(p.id);
      const li = make(document, 'li');
      const b = make(document, 'button', 'g-tree-item');
      b.setAttribute('type', 'button');
      b.textContent = typeof p.title === 'string' && p.title ? p.title : 'Untitled';
      b.style.paddingLeft = `${0.7 + depth * 0.9}rem`;
      if (view && view.id === p.id) {
        b.classList.add('g-current');
        b.setAttribute('aria-current', 'page');
      }
      b.addEventListener('click', () => openDoc(p.id));
      li.appendChild(b);
      const sub = listOf(p.id, depth + 1);
      if (sub) li.appendChild(sub);
      ul.appendChild(li);
    }
    return ul;
  };
  const root = listOf(null, 0);
  if (root) nav.appendChild(root);
}

/**
 * Opens a page of the tree. The old page's follow loop stops, and the new page is followed from its first request.
 * Pictures from the old page are let go.
 */
function openDoc(id) {
  if (stopped || paused || !DOC_ID_RE.test(id)) return;
  currentDocId = id;
  loopGen += 1;
  if (inflight) inflight.abort();
  composer = null;
  remountComposer();
  releasePictures();
  view = null;
  myNotes = [];
  renderMyNotes();
  showStatus('Loading…');
  renderTree();
  closeDrawer();
  follow(loopGen, id).catch(() => {});
}

/**
 * Keeps one doc up to date until another doc is opened. The first request gets the whole doc; after that each request waits
 * on the server (the long-poll, ?since=rev) until the doc changes, and an unchanged answer just asks again. A failure waits
 * with backoff and tries again; a 401 stops for good.
 */
async function follow(gen, id) {
  let fails = 0;
  let since = null;
  while (gen === loopGen && !stopped) {
    const ctl = new AbortController();
    inflight = ctl;
    try {
      const q = since === null ? '' : `?since=${encodeURIComponent(since)}`;
      const data = await api(`doc/${id}${q}`, { signal: ctl.signal });
      if (gen !== loopGen) return;
      fails = 0;
      setLive(true);
      if (isObj(data) && data.unchanged) {
        since = data.rev;
        continue;
      }
      applyDoc(data);
      since = view ? view.rev : null;
      refreshTree();
    } catch (err) {
      if (gen !== loopGen || (err && err.name === 'AbortError')) return;
      if (isExpiredError(err)) return;
      if (isPausedError(err)) {
        enterPaused(err);
        return;
      }
      if (err.status === 403 || err.status === 404) {
        setLive(false, 'unavailable');
        showStatus('This page is no longer part of this invite.');
        return;
      }
      fails += 1;
      setLive(false);
      if (!view) showStatus('Could not load this page. Retrying…');
      await sleep(backoffMs(err, fails));
    } finally {
      if (inflight === ctl) inflight = null;
    }
  }
}

/** Takes a doc from the server (the whole doc, or a changed one) and draws its sheet, its notes and the page list. */
function applyDoc(data) {
  if (!isObj(data) || typeof data.id !== 'string') return;
  const first = !view || view.id !== data.id;
  view = {
    id: data.id,
    title: typeof data.title === 'string' ? data.title : '',
    rev: data.rev,
    blocks: Array.isArray(data.blocks) ? data.blocks : [],
  };
  myNotes = Array.isArray(data.notes) ? data.notes.filter((n) => isObj(n)) : [];
  document.title = (view.title || 'Shared page') + ' | Anvil';
  renderSheet(first);
  renderMyNotes();
  renderTree();
}

/**
 * Draws the open doc on the white sheet. Each top-level block gets a wrapper with its Note button. The note card is put back
 * on its block afterwards, with what was typed, so a live update does not wipe a note being written.
 */
function renderSheet(first) {
  const main = $('g-main');
  const keep = first ? 0 : main.scrollTop;
  const blocksEl = $('g-blocks');
  $('g-title').textContent = view.title || 'Untitled';
  blocksEl.textContent = '';
  blockEls = new Map();
  for (const b of view.blocks) {
    if (!isObj(b) || typeof b.id !== 'string' || !isObj(b.node)) continue;
    const body = renderNode(b.node, document);
    if (!body) continue;
    const wrapEl = make(document, 'div', 'g-block');
    wrapEl.setAttribute('data-block-id', b.id);
    wrapEl.appendChild(body);
    const btn = make(document, 'button', 'g-note-btn');
    btn.setAttribute('type', 'button');
    btn.setAttribute('aria-label', 'Add a note on this block');
    btn.textContent = 'Note';
    wrapEl.appendChild(btn);
    blocksEl.appendChild(wrapEl);
    blockEls.set(b.id, wrapEl);
  }
  if (!blocksEl.firstChild) {
    const empty = make(document, 'p', 'g-muted-block');
    empty.textContent = 'This page has no text yet.';
    blocksEl.appendChild(empty);
  }
  showStatus('');
  loadPictures();
  remountComposer();
  main.scrollTop = keep;
}

/** Puts the pictures of the open doc in place: each is fetched once with the invite header, then kept as a blob: URL. */
function loadPictures() {
  const docId = view.id;
  for (const img of $('g-blocks').querySelectorAll('img[data-asset]')) {
    const asset = img.getAttribute('data-asset');
    if (!ASSET_ID_RE.test(asset)) {
      markMissing(img);
      continue;
    }
    const key = docId + '/' + asset;
    if (assetUrls.has(key)) {
      img.src = assetUrls.get(key);
      continue;
    }
    fetchPicture(docId, asset, key, img);
  }
}

/** Fetches one picture's bytes and shows them in its img. A picture that fails shows its alt text and a muted note. */
async function fetchPicture(docId, asset, key, img) {
  try {
    const res = await fetch(`${GUEST_API}asset/${docId}/${asset}`, { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
    if (!res.ok) throw new GuestError(res.status, 0, null);
    const url = URL.createObjectURL(await res.blob());
    assetUrls.set(key, url);
    if (view && view.id === docId && img.isConnected) img.src = url;
  } catch (err) {
    if (isExpiredError(err)) return;
    if (isPausedError(err)) {
      enterPaused(err);
      return;
    }
    markMissing(img);
  }
}

/** A picture that could not be shown: its figure gets the muted note (CSS adds the words). */
function markMissing(img) {
  const fig = img.closest('.g-figure');
  if (fig) fig.classList.add('g-missing');
}

/** Lets go of every blob: URL of the pictures of the page being left. */
function releasePictures() {
  for (const url of assetUrls.values()) URL.revokeObjectURL(url);
  assetUrls = new Map();
}

/** Draws the guest's own notes on this doc, each with its status chip, and a withdraw button on a pending one. */
function renderMyNotes() {
  const list = $('g-my-notes');
  list.textContent = '';
  for (const n of myNotes) {
    if (!isObj(n) || typeof n.id !== 'string') continue;
    const approved = n.status === 'approved';
    const li = make(document, 'li', 'g-note-item');
    const head = make(document, 'div', 'g-note-head');
    const chip = make(document, 'span', 'g-chip');
    chip.classList.add(approved ? 'g-chip-approved' : 'g-chip-pending');
    chip.textContent = approved ? 'Approved' : 'Pending';
    head.appendChild(chip);
    const when = timeText(n.ts);
    if (when) {
      const t = make(document, 'span');
      t.textContent = when;
      head.appendChild(t);
    }
    li.appendChild(head);
    if (typeof n.quote === 'string' && n.quote) {
      const q = make(document, 'p', 'g-note-quote');
      q.textContent = `“${n.quote}”`;
      li.appendChild(q);
    }
    const text = make(document, 'p', 'g-note-text');
    text.textContent = typeof n.text === 'string' ? n.text : '';
    li.appendChild(text);
    if (!approved) {
      const btn = make(document, 'button', 'g-btn');
      btn.setAttribute('type', 'button');
      btn.setAttribute('aria-label', 'Withdraw this note');
      btn.textContent = 'Withdraw';
      btn.addEventListener('click', () => withdraw(n.id));
      li.appendChild(btn);
    }
    list.appendChild(li);
  }
  $('g-notes-empty').hidden = list.childNodes.length > 0;
}

/** Takes back a note that is still pending. The list follows on the next update from the server. */
async function withdraw(id) {
  if (stopped) return;
  try {
    await api('notes/' + encodeURIComponent(id), { method: 'DELETE' });
    myNotes = myNotes.filter((n) => n.id !== id);
    renderMyNotes();
    flash('Note withdrawn.');
  } catch (err) {
    if (isExpiredError(err)) return;
    if (isPausedError(err)) {
      enterPaused(err);
      return;
    }
    flash('That note can no longer be withdrawn.');
  }
}

/** Opens the note card on a block, or on the page when blockId is null. Moving it to another block keeps the text typed. */
function openComposer(blockId, quote) {
  if (stopped || paused || !view) return;
  if (blockId !== null && !blockEls.has(blockId)) return;
  composer = composer || { block: null, quote: '', text: '', dictated: false };
  composer.block = blockId;
  composer.quote = quote || '';
  remountComposer();
  if (composerEls) composerEls.ta.focus();
}

/** Drops the note being written: stops dictation and takes the card off the page. */
function closeComposer() {
  if (recKind === 'note') stopDictation();
  composer = null;
  remountComposer();
}

/**
 * Draws the note card where the composer says: under its block (beside it on a wide screen, by CSS), or at the top of the
 * sheet for a note on the whole page. The card keeps the typed text and the focus across a redraw.
 */
function remountComposer() {
  const hadFocus = !!(composerEls && document.activeElement === composerEls.ta);
  if (composerEls) composerEls.card.remove();
  for (const el of $('g-blocks').querySelectorAll('.g-noting')) el.classList.remove('g-noting');
  composerEls = null;
  if (!composer || !view) {
    updateDictateButtons();
    return;
  }
  const els = buildComposer();
  composerEls = els;
  if (composer.block === null) {
    const blocksEl = $('g-blocks');
    blocksEl.insertBefore(els.card, blocksEl.firstChild);
  } else {
    const w = blockEls.get(composer.block);
    if (!w) {
      composer = null;
      updateDictateButtons();
      return;
    }
    w.classList.add('g-noting');
    w.appendChild(els.card);
  }
  updateComposer();
  updateDictateButtons();
  if (hadFocus) els.ta.focus();
}

/** Builds the note card: its head, the quote, the text box, the counter, Dictate, Send, and a line for errors. */
function buildComposer() {
  const card = make(document, 'div', 'g-sticky');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', say('Note for {owner}'));

  const head = make(document, 'div', 'g-sticky-head');
  const title = make(document, 'span', 'g-sticky-title');
  title.textContent = say('Note for {owner}');
  const close = make(document, 'button', 'g-sticky-x');
  close.setAttribute('type', 'button');
  close.setAttribute('aria-label', 'Close note');
  close.textContent = '×';
  close.addEventListener('click', closeComposer);
  head.appendChild(title);
  head.appendChild(close);
  card.appendChild(head);

  if (composer.quote) {
    const q = make(document, 'p', 'g-sticky-quote');
    q.textContent = `“${composer.quote}”`;
    card.appendChild(q);
  }

  const ta = make(document, 'textarea', 'g-sticky-text');
  ta.setAttribute('rows', '4');
  ta.setAttribute('aria-label', 'Your note');
  ta.setAttribute('placeholder', 'Say what to change, add or check.');
  ta.value = composer.text;
  ta.addEventListener('input', () => {
    if (composer) composer.text = ta.value;
    updateComposer();
  });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeComposer();
    } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      sendNote();
    }
  });
  card.appendChild(ta);

  const foot = make(document, 'div', 'g-sticky-foot');
  const count = make(document, 'span', 'g-count');
  const dictate = make(document, 'button', 'g-btn');
  dictate.setAttribute('type', 'button');
  dictate.setAttribute('aria-pressed', 'false');
  dictate.textContent = 'Dictate';
  dictate.addEventListener('click', () => toggleDictation('note'));
  const tip = make(document, 'span', 'g-tip');
  tip.textContent = 'Dictation works in Chrome and Edge.';
  const speech = !!speechClass();
  dictate.hidden = !speech;
  tip.hidden = speech;
  const send = make(document, 'button', 'g-btn');
  send.setAttribute('type', 'button');
  send.classList.add('g-btn-primary');
  send.textContent = say('Send to {owner}');
  send.addEventListener('click', sendNote);
  foot.appendChild(count);
  foot.appendChild(dictate);
  foot.appendChild(tip);
  foot.appendChild(send);
  card.appendChild(foot);

  const err = make(document, 'p', 'g-sticky-err');
  err.setAttribute('role', 'alert');
  err.hidden = true;
  card.appendChild(err);
  // The one line that says why Send is off (too long, or a wait), with what to do about it.
  const hint = make(document, 'p', 'g-sticky-hint');
  hint.hidden = true;
  card.appendChild(hint);
  return { card, ta, count, send, dictate, tip, err, hint };
}

/** Brings the counter, the Send button, its reason and the error line in line with the note being written. */
function updateComposer() {
  if (!composer || !composerEls) return;
  const els = composerEls;
  const n = composer.text.length;
  els.count.textContent = `${n} / ${NOTE_MAX}`;
  els.count.classList.toggle('g-over', n > NOTE_MAX);
  const waiting = Date.now() < sendBlockedUntil;
  els.send.disabled = composer.text.trim().length === 0 || n > NOTE_MAX || sending || paused || waiting;
  const why = sendOffReason({
    len: n,
    max: NOTE_MAX,
    waitSecs: waiting ? Math.ceil((sendBlockedUntil - Date.now()) / 1000) : 0,
    paused,
    stopped,
  });
  els.send.title = why;
  els.hint.textContent = why;
  els.hint.hidden = !why;
}

/** Shows an error line on the note card; an empty text hides it. */
function setComposerError(text) {
  if (!composerEls) return;
  composerEls.err.textContent = text || '';
  composerEls.err.hidden = !text;
}

/** Sends the note being written. A note the server takes joins the guest's list as pending, until the owner reviews it. */
async function sendNote() {
  if (!composer || !composerEls || sending || stopped || paused || !view) return;
  if (Date.now() < sendBlockedUntil) return;
  const text = composer.text.trim();
  if (!text || text.length > NOTE_MAX) return;
  const body = { doc: view.id, text, dictated: !!composer.dictated };
  if (composer.block !== null) body.block = composer.block;
  if (composer.quote) body.quote = composer.quote;
  const sentFor = composer;
  sending = true;
  setComposerError('');
  if (composerEls) composerEls.send.textContent = 'Sending…';
  updateComposer();
  try {
    const data = await api('notes', { method: 'POST', body });
    sending = false;
    if (isObj(data) && isObj(data.note) && typeof data.note.id === 'string') myNotes.unshift(data.note);
    renderMyNotes();
    if (composer === sentFor) closeComposer();
    flash(say('Sent. {Owner} reviews it before it shows up here.'));
  } catch (err) {
    sending = false;
    if (isExpiredError(err)) return;
    if (isPausedError(err)) {
      enterPaused(err);
      return;
    }
    if (err.status === 429) blockSend(err);
    if (composerEls) {
      composerEls.send.textContent = say('Send to {owner}');
      setComposerError(noteErrorText(err));
    }
  }
  if (composerEls) composerEls.send.textContent = say('Send to {owner}');
  updateComposer();
}

/** The box a dictation writes into, for a kind ('note' or 'chat'), or null when that box is not on the page. */
function dictationTarget(kind) {
  if (kind === 'note') {
    if (!composer || !composerEls) return null;
    return {
      ta: composerEls.ta,
      setText: (t) => {
        if (!composer || !composerEls) return;
        composer.text = t;
        composerEls.ta.value = t;
        updateComposer();
      },
      markDictated: () => {
        if (composer) composer.dictated = true;
      },
      fail: (msg) => setComposerError(msg),
    };
  }
  if (kind === 'chat') {
    const ta = $('g-chat-text');
    return {
      ta,
      setText: (t) => {
        ta.value = t;
        updateChatUI();
      },
      markDictated: () => {
        chatDictated = true;
      },
      fail: (msg) => setChatError(msg),
    };
  }
  return null;
}

/**
 * Starts dictation into the note's box or the chat box (kind), or stops it when that box is already dictating. Words go into
 * the box as they are heard. One clip is at most a minute (DICTATE_MAX_MS): the button counts down, and the clip stops itself.
 */
function toggleDictation(kind) {
  if (recognition) {
    const same = recKind === kind;
    stopDictation();
    updateDictateButtons();
    if (same) return;
  }
  const SR = speechClass();
  const t = dictationTarget(kind);
  if (!SR || !t) return;
  let base = t.ta.value;
  if (base && !/\s$/.test(base)) base += ' ';
  let committed = '';
  const rec = new SR();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = navigator.language || 'en-US';
  rec.onresult = (ev) => {
    let interim = '';
    for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
      const r = ev.results[i];
      if (r.isFinal) committed += r[0].transcript;
      else interim += r[0].transcript;
    }
    const now = dictationTarget(kind);
    if (!now) return;
    now.setText(base + committed + interim);
    now.markDictated();
  };
  rec.onerror = () => {
    stopDictation();
    updateDictateButtons();
    const now = dictationTarget(kind);
    if (now) now.fail('Dictation stopped. You can keep typing.');
  };
  rec.onend = () => {
    if (recognition === rec) {
      recognition = null;
      recKind = null;
      clearInterval(dictateTimer);
      updateDictateButtons();
    }
  };
  try {
    rec.start();
  } catch (err) {
    t.fail('Dictation could not start. You can type instead.');
    return;
  }
  recognition = rec;
  recKind = kind;
  dictateStarted = Date.now();
  clearInterval(dictateTimer);
  dictateTimer = setInterval(tickDictation, 1000);
  updateDictateButtons();
}

/** Once a second while a clip runs: the countdown on the button, and the stop at one minute. */
function tickDictation() {
  if (dictateLeft() > 0) {
    updateDictateButtons();
    return;
  }
  const kind = recKind;
  stopDictation();
  updateDictateButtons();
  const t = dictationTarget(kind);
  if (t) t.fail('Dictation stopped after one minute. Start it again for another clip.');
}

/** Seconds left in the running clip, from 60 down to 0. */
function dictateLeft() {
  return clipSeconds(dictateStarted, Date.now(), DICTATE_MAX_MS);
}

/** Stops a running dictation (its words so far stay in the box). */
function stopDictation() {
  clearInterval(dictateTimer);
  if (!recognition) return;
  const r = recognition;
  recognition = null;
  recKind = null;
  try {
    r.abort();
  } catch (err) {
    // Nothing to do: the recogniser is gone.
  }
}

/** Shows both Dictate buttons as on or off, with the seconds left while a clip runs in that box. */
function updateDictateButtons() {
  const on = (kind) => !!recognition && recKind === kind;
  const label = (kind) => (on(kind) ? `Stop (${dictateLeft()} s)` : 'Dictate');
  if (composerEls) {
    composerEls.dictate.setAttribute('aria-pressed', on('note') ? 'true' : 'false');
    composerEls.dictate.textContent = label('note');
  }
  const cd = $('g-chat-dictate');
  cd.setAttribute('aria-pressed', on('chat') ? 'true' : 'false');
  cd.textContent = label('chat');
}

/** Shows an error line under the chat box; an empty text hides it. */
function setChatError(text) {
  const el = $('g-chat-err');
  el.textContent = text || '';
  el.hidden = !text;
}

/** Brings the chat's counter, Send button and busy line in line with the box and the state. */
function updateChatUI() {
  const input = $('g-chat-text');
  const n = input.value.length;
  const count = $('g-chat-count');
  count.textContent = `${n} / ${chatMax}`;
  count.classList.toggle('g-over', n > chatMax);
  const send = $('g-chat-send');
  send.disabled = chatOff || input.value.trim().length === 0 || n > chatMax || chatSending || chatBusy || paused || stopped
    || Date.now() < chatBlockedUntil;
  // With chat off, the box and Dictate are off too, and Send says why.
  input.disabled = chatOff;
  $('g-chat-dictate').disabled = chatOff;
  send.setAttribute('aria-disabled', chatOff ? 'true' : 'false');
  send.title = chatOff ? say(CHAT_OFF_TEMPLATE) : '';
  $('g-chat-busy').hidden = !chatBusy;
}

/** Draws the chat log: guest lines and Helper lines, as text only. A new message scrolls the log down when it was at the bottom. */
function renderChat(full) {
  const log = $('g-chat-log');
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  log.textContent = '';
  for (const m of chatMsgs) {
    if (!isObj(m) || typeof m.text !== 'string') continue;
    const li = make(document, 'li', 'g-bubble');
    li.classList.add(m.role === 'pm' ? 'g-bubble-pm' : 'g-bubble-guest');
    const who = make(document, 'span', 'g-bubble-who');
    who.textContent = m.role === 'pm' ? 'Helper' : 'You';
    li.appendChild(who);
    const text = make(document, 'p', 'g-bubble-text');
    text.textContent = m.text;
    li.appendChild(text);
    const when = timeText(m.ts);
    if (when) {
      const t = make(document, 'span', 'g-bubble-time');
      t.textContent = when;
      li.appendChild(t);
    }
    log.appendChild(li);
  }
  $('g-chat-empty').hidden = chatMsgs.length > 0;
  if (full || nearBottom) log.scrollTop = log.scrollHeight;
  updateChatUI();
}

/**
 * Takes the server's chat answer (the messages after `since`, and whether Helper is busy) into the log. Gives how many new
 * messages came in, so the loop can tell a quiet answer from a busy one.
 */
function applyChat(data, full) {
  if (!isObj(data)) return 0;
  const base = full ? { list: [], last: 0 } : { list: chatMsgs, last: chatLast };
  const incoming = Array.isArray(data.messages) ? data.messages : [];
  const added = incoming.filter((m) => isObj(m) && finite(m.n) && m.n > base.last).length;
  const next = mergeChat(base, incoming);
  chatMsgs = next.list;
  chatLast = next.last;
  chatBusy = !!data.busy;
  renderChat(full);
  return added;
}

/**
 * Keeps the chat log up to date: the first request gets the whole log, then each one waits on the server (the long-poll,
 * ?since=n) until a message comes or Helper's busy state changes. An aborted wait just asks again (a kick after a send);
 * a 401 or a pause stops it, and a failure waits with backoff.
 */
async function chatLoop(gen) {
  let fails = 0;
  let since = null;
  while (gen === chatGen && !stopped && !paused) {
    const ctl = new AbortController();
    chatCtl = ctl;
    const began = Date.now();
    try {
      const q = since === null ? '' : `?since=${since}`;
      const data = await api('chat' + q, { signal: ctl.signal });
      if (gen !== chatGen) return;
      fails = 0;
      const added = applyChat(data, since === null);
      since = chatLast;
      // A quiet answer that came back at once is not asked again straight away.
      if (added === 0 && Date.now() - began < 1000) await sleep(1500);
    } catch (err) {
      if (gen !== chatGen) return;
      if (err && err.name === 'AbortError') continue;
      if (isExpiredError(err)) return;
      if (isPausedError(err)) {
        enterPaused(err);
        return;
      }
      // Chat was turned off while the log was being followed: the loop stops, and the restore starts it again.
      if (isChatOffError(err)) {
        setChatOff(true);
        return;
      }
      if (err.status === 403 || err.status === 404) {
        setChatError(friendlyText(err, 'Chat is not available for this page.'));
        return;
      }
      fails += 1;
      await sleep(backoffMs(err, fails));
    } finally {
      if (chatCtl === ctl) chatCtl = null;
    }
  }
}

/** Starts the chat log's loop from the top, and stops any loop already running. */
function startChat() {
  chatGen += 1;
  if (chatCtl) chatCtl.abort();
  chatLoop(chatGen);
}

/** Asks the chat loop to look again now (after a send), without stopping it. */
function kickChat() {
  if (chatCtl) chatCtl.abort();
}

/**
 * Sends the chat box's text. A message the server takes gets a busy line until Helper answers; a 429 or a 409 shows the
 * server's own message and holds Send off for the wait it gives. A pause takes the page to its calm message.
 */
async function sendChat() {
  const input = $('g-chat-text');
  const text = input.value.trim();
  if (!text || text.length > chatMax || chatOff || chatSending || chatBusy || paused || stopped || Date.now() < chatBlockedUntil) return;
  const body = { text };
  if (chatDictated) body.dictated = true;
  chatSending = true;
  setChatError('');
  updateChatUI();
  try {
    await api('chat', { method: 'POST', body });
    input.value = '';
    chatDictated = false;
    chatBusy = true;
    kickChat();
  } catch (err) {
    if (isExpiredError(err)) return;
    if (isPausedError(err)) {
      enterPaused(err);
      return;
    }
    // Chat was turned off after the page loaded: the box goes to its calm off state, with no red error line.
    if (isChatOffError(err)) {
      setChatOff(true);
      setChatError('');
      return;
    }
    if (err.status === 429 || (isObj(err.body) && finite(err.body.retryAfter))) blockChat(err);
    if (err.status === 409) chatBusy = true;
    if (isObj(err.body) && finite(err.body.max) && err.body.max > 0) chatMax = Math.min(CHAT_MAX_CEIL, Math.round(err.body.max));
    setChatError(friendlyText(err, err.status === 0 ? 'Could not reach the guest view. Check your connection and try again.' : 'Not sent. Try again in a moment.'));
  } finally {
    chatSending = false;
    updateChatUI();
  }
}

/** Clears the chat log for this invite. The server keeps the numbering, so only the new messages come in after it. */
async function clearChat() {
  if (stopped || paused) return;
  try {
    await api('chat', { method: 'DELETE' });
    chatMsgs = [];
    renderChat(true);
    flash('Chat cleared.');
  } catch (err) {
    if (isExpiredError(err)) return;
    if (isPausedError(err)) {
      enterPaused(err);
      return;
    }
    flash(friendlyText(err, 'Could not clear the chat.'));
  }
}

/** True while the page drawer (the page list and notes, on a phone) is open. */
function drawerOpen() {
  return $('g-app').classList.contains('g-side-open');
}

/** Opens the page drawer on a phone. On a wide screen the sidebar is always there, so this only matters for the phone. */
function openDrawer() {
  closeChat();
  $('g-app').classList.add('g-side-open');
  $('g-menu').setAttribute('aria-expanded', 'true');
  $('g-side-close').focus();
}

/** Closes the page drawer and gives the focus back to its button. */
function closeDrawer() {
  if (!drawerOpen()) return;
  $('g-app').classList.remove('g-side-open');
  $('g-menu').setAttribute('aria-expanded', 'false');
  $('g-menu').focus();
}

/** True while the chat panel is open on a phone. */
function chatOpen() {
  return $('g-app').classList.contains('g-chat-open');
}

/** Opens the chat panel. On a phone it covers the page; on a wide screen it is always beside the doc. */
function openChat() {
  closeDrawer();
  $('g-app').classList.add('g-chat-open');
  $('g-chat-menu').setAttribute('aria-expanded', 'true');
  $('g-chat-text').focus();
}

/** Closes the chat panel on a phone and gives the focus back to its button. */
function closeChat() {
  if (!chatOpen()) return;
  $('g-app').classList.remove('g-chat-open');
  $('g-chat-menu').setAttribute('aria-expanded', 'false');
  $('g-chat-menu').focus();
}

/** Finds the block wrapper that a node is in, or null. */
function blockOf(node) {
  const el = node && node.nodeType === 3 ? node.parentElement : node;
  return el && el.closest ? el.closest('.g-block') : null;
}

/** Wires the page's controls once: the menus, the note on the whole page, the Note buttons, a click on a block or a selection, the chat. */
function bindControls() {
  $('g-menu').addEventListener('click', () => (drawerOpen() ? closeDrawer() : openDrawer()));
  $('g-side-close').addEventListener('click', closeDrawer);
  $('g-note-page').addEventListener('click', () => {
    closeDrawer();
    openComposer(null, '');
  });
  $('g-chat-menu').addEventListener('click', () => (chatOpen() ? closeChat() : openChat()));
  $('g-chat-close').addEventListener('click', closeChat);
  $('g-chat-clear').addEventListener('click', clearChat);
  const input = $('g-chat-text');
  input.addEventListener('input', () => {
    if (!input.value) chatDictated = false;
    updateChatUI();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      sendChat();
    }
  });
  $('g-chat-send').addEventListener('click', sendChat);
  $('g-chat-dictate').addEventListener('click', () => toggleDictation('chat'));
  const speech = !!speechClass();
  $('g-chat-dictate').hidden = !speech;
  $('g-chat-tip').hidden = speech;
  const blocksEl = $('g-blocks');
  blocksEl.addEventListener('click', (e) => {
    const btn = e.target.closest ? e.target.closest('.g-note-btn') : null;
    if (!btn) return;
    const w = btn.closest('.g-block');
    if (w) openComposer(w.getAttribute('data-block-id'), '');
  });
  // A click on a block (or a selection in one) opens the note card on it. Links, the note card and the Note buttons are left alone.
  blocksEl.addEventListener('mouseup', (e) => {
    const t = e.target;
    if (!t || !t.closest || t.closest('a, .g-sticky, .g-note-btn')) return;
    const w = t.closest('.g-block');
    if (!w) return;
    const sel = window.getSelection ? window.getSelection() : null;
    if (sel && !sel.isCollapsed) {
      const anchor = blockOf(sel.anchorNode);
      const quote = sel.toString().trim().slice(0, QUOTE_MAX);
      if (anchor && quote) {
        openComposer(anchor.getAttribute('data-block-id'), quote);
        return;
      }
    }
    openComposer(w.getAttribute('data-block-id'), '');
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (composer) closeComposer();
    else if (chatOpen()) closeChat();
    else if (drawerOpen()) closeDrawer();
  });
}

/** Starts the page: reads the token, gets the invite's name and page list, then opens the invite's doc and its chat. */
async function start() {
  token = takeToken();
  bindControls();
  updateChatUI();
  if (!token) {
    showStatus(say('This page needs its invite link. Open the full link {owner} sent you.'));
    setLive(false, 'no link');
    return;
  }
  try {
    me = await api('me');
  } catch (err) {
    if (isPausedError(err)) {
      enterPaused(err);
    } else if (!isExpiredError(err)) {
      showStatus('Could not reach this page. Reload to try again.');
      setLive(false, 'offline');
    }
    return;
  }
  if (me.owner && me.owner.name) setOwnerName(me.owner.name);
  $('g-who').textContent = `Viewing as ${typeof me.name === 'string' ? me.name : 'a guest'}`;
  const until = timeText(me.expires);
  $('g-expires').textContent = until ? `This link works until ${until}.` : '';
  if (me.doc && typeof me.doc.id === 'string') currentDocId = me.doc.id;
  setChatOff(chatIsOff(me));
  if (me.paused === true) {
    enterPaused(null);
    return;
  }
  await refreshTree();
  if (!stopped && me.doc && typeof me.doc.id === 'string') openDoc(me.doc.id);
  if (!stopped && !paused) startChat();
}

// In the browser the page starts here, once the file is loaded (it is deferred, so the page is in place).
if (typeof module === 'undefined' && typeof window !== 'undefined' && typeof document !== 'undefined') {
  start();
}
