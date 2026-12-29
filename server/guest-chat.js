'use strict';
// Guest chat helpers (used by server/guest.js). The guest's chat talks to the owner's main PM: this file keeps each invite's chat
// history (the last 100 messages), the owner's activity list (what a guest asked and what the PM answered, for the review tray),
// the leak filter that every PM reply passes, and the plain-text copy of a doc that the PM reads. None of it calls the PM.
const path = require('path');
const store = require('./store');

// How many chat messages an invite keeps, how many activity records the server keeps, and the text sizes.
const CHAT_KEEP = 100;
const ACTIVITY_MAX = 500;
const ASKED_MAX = 300;
const REPLY_SHOW_MAX = 300;
// The most text the PM may read of one doc (characters; the plain text is ASCII-heavy, so this stays near 40 KB).
const PM_TEXT_MAX = 40 * 1024;
// The most a PM reply may be, in characters.
const REPLY_MAX = 2000;
// A guest message still waiting for an answer keeps the chat "busy" this long, unless the PM's guest turn is seen to end first.
// The PM's turn watchdog is 45 seconds, so a turn that is stuck has ended well before this.
const BUSY_MS = 60 * 1000;
// Invite ids have this shape; the chat file is named from one, so anything else is refused.
const INVITE_ID_RE = /^inv-[0-9a-f]{8}$/;
/** The chat file of an invite, under the guest folder. Refuses an id of the wrong shape. */
function chatFileOf(dir, invId) {
  if (!INVITE_ID_RE.test(invId)) throw new Error('bad invite id for a chat file');
  return path.join(dir, 'chats', `${invId}.json`);
}

/**
 * Reads one invite's chat: { next, messages }. next is the number the next message gets (it keeps counting after a clear).
 * A missing file is an empty chat. A broken file throws, so nothing is written over it.
 */
function readChat(file) {
  const data = store.readJson(file, null);
  if (data === null) return { next: 1, messages: [] };
  if (!data || typeof data !== 'object' || !Array.isArray(data.messages)) throw new Error('the chat file is not a chat');
  const next = Number.isInteger(data.next) && data.next > 0 ? data.next : 1;
  return { next, messages: data.messages.filter((m) => m && typeof m === 'object') };
}

/** Saves one invite's chat (atomic write). */
function writeChat(file, chat) {
  store.writeJson(file, chat);
}

/**
 * Adds a message to a chat with the next number, and drops the oldest past CHAT_KEEP. Returns the message. The message is
 * { n, role: 'guest' | 'pm', text, ts, dictated?, links? }.
 */
function appendMessage(chat, msg) {
  const row = { n: chat.next, ...msg };
  chat.next += 1;
  chat.messages.push(row);
  if (chat.messages.length > CHAT_KEEP) chat.messages.splice(0, chat.messages.length - CHAT_KEEP);
  return row;
}

/** The messages with a number above since (all of them when since is null). */
function messagesAfter(chat, since) {
  return chat.messages.filter((m) => since === null || m.n > since);
}

/** What a guest is sent for one message: its number, who wrote it, the text, the time, and any shared page links. */
function viewOf(m) {
  const out = { n: m.n, role: m.role, text: m.text, ts: m.ts };
  if (Array.isArray(m.links) && m.links.length) out.links = m.links;
  return out;
}

// The leak filter is a typo guard, NOT a security boundary. It catches a secret, a server path or a Wrappit address that a
// PM writes by accident, including the common ways of hiding one (spaces, zero-width characters, look-alike dashes and dots,
// upper case, percent escapes). What a guest may see is decided by the guest sanitizer and the page rewrite, not by this.
const UNICODE_DOT_RE = /[。．․﹒]/g; // ideographic full stop, fullwidth full stop, one-dot leader, small full stop
const UNICODE_DASH_RE = /[‐‑‒–—−﹘﹣－]/g; // hyphens, dashes and minus signs
const FORMAT_RE = /\p{Cf}/gu; // zero-width and other format characters
// The shortest piece of a secret the filter looks for in a reply.
const SECRET_PIECE = 12;
// A run of token characters (letters, digits, + / _ = -) of 32 or more, with spaces (or any other character) on both sides.
const TOKEN_RUN_RE = /(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_=-]{32,}(?![A-Za-z0-9+/_=-])/;
// A private key block: BEGIN, the key type, PRIVATE KEY, in capitals or not. Prose such as "the private key" does not match.
const PRIVATE_KEY_RE = /BEGIN\s+(?:RSA\s+|OPENSSH\s+|EC\s+|DSA\s+|PGP\s+|ENCRYPTED\s+)?PRIVATE\s+KEY/i;
// A Wrappit host in the squashed text: wrappit, a dot, dev; or the pages host spelled out.
const WRAPPIT_SQ_RE = /wrappit\.dev|pageswrappit/;
// Path and key words in the squashed text (lower case, no spaces). Each gives the reason it was refused.
const SQUASHED_WORDS = [
  ['/root', 'a file path'],
  ['root/', 'a file path'],
  ['~/', 'a file path'],
  ['/etc/anvil', 'a file path'],
  ['/var/lib/anvil', 'a file path'],
  ['appdata\\', 'a file path'],
  ['\\users\\', 'a file path'],
  ['/opt/anvil', 'a file path'],
  ['.ssh', 'a file path'],
  ['id_ed25519', 'a key file'],
  ['id_rsa', 'a key file'],
];
// The key prefix, which must start a word (checked on the text with its spaces, so a word before it does not join up).
const SK_ANT_RE = /(?<![a-z0-9])sk-ant/;

/** The text for the typo guard: NFKC, look-alike dots and dashes made plain, format characters removed. Spaces are kept. */
function plainForGuard(text) {
  return String(text).normalize('NFKC').replace(UNICODE_DOT_RE, '.').replace(UNICODE_DASH_RE, '-').replace(FORMAT_RE, '');
}

/** The squashed text: plainForGuard, lower case, and every whitespace character gone (so a split word joins up again). */
function squash(text) {
  return plainForGuard(text).toLowerCase().replace(/\s+/gu, '');
}

/** The text with percent escapes decoded, up to three times (so %2e becomes a dot, and a doubled escape too). */
function decodedVariants(text) {
  const out = [String(text)];
  let cur = out[0];
  for (let i = 0; i < 3; i += 1) {
    let next;
    try {
      next = decodeURIComponent(cur);
    } catch (e) {
      next = cur.replace(/%2e/gi, '.');
    }
    if (next === cur) break;
    out.push(next);
    cur = next;
  }
  return out;
}

/**
 * The reason a PM reply (or note) must not go to the guest, or null when it may. Run on the text after the page rewrite. Each
 * variant of the text (as written, and percent-decoded) is checked: a secret (the whole value, or any SECRET_PIECE-character
 * piece of it, in the squashed text), the server's own data folder, a Wrappit host, a private key block, a long token-like
 * run, a long hex run, and the path and key words.
 */
function leakReason(text, secrets, home) {
  const secretsSq = secrets.filter((x) => typeof x === 'string' && x.length >= 8).map(squash);
  const homeSq = typeof home === 'string' && home.length >= 4 ? squash(home) : null;
  for (const raw of decodedVariants(text)) {
    const q = squash(raw);
    const p = plainForGuard(raw);
    for (const sec of secretsSq) {
      // The whole secret, or any piece of it this long (a short piece of a token is still the token).
      const piece = Math.min(SECRET_PIECE, sec.length);
      for (let i = 0; i + piece <= sec.length; i += 1) {
        if (q.includes(sec.slice(i, i + piece))) return 'a secret';
      }
    }
    if (homeSq && q.includes(homeSq)) return 'a file path';
    if (WRAPPIT_SQ_RE.test(q)) return 'a Wrappit address';
    if (PRIVATE_KEY_RE.test(p)) return 'a private key';
    if (/[0-9a-f]{40,}/.test(q)) return 'a long hex code';
    if (TOKEN_RUN_RE.test(p)) return 'a long token-like code';
    if (SK_ANT_RE.test(p.toLowerCase())) return 'a key';
    for (const [word, why] of SQUASHED_WORDS) {
      if (q.includes(word)) return why;
    }
  }
  return null;
}

/**
 * The plain text and the shared links of a list of rewrite pieces (from guest-pages rewriteText): the text fields joined,
 * and each piece that is a read-only shared link as { href, name }.
 */
function flattenPieces(pieces) {
  let text = '';
  const links = [];
  for (const p of pieces) {
    text += p.text || '';
    if (p.link) links.push({ href: p.link.href, name: p.link.name });
  }
  return { text, links };
}

/** The flat text of one sanitized node: text children joined, a picture as its alt text in brackets. */
function nodeText(node) {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') return String(node.text || '');
  if (node.type === 'docImage') return node.attrs && node.attrs.alt ? `[picture: ${node.attrs.alt}]` : '[picture]';
  if (!Array.isArray(node.content)) return '';
  return node.content.map(nodeText).join('');
}

/**
 * The plain text of one doc as the guest sees it, for the PM: its title, then one line per top-level block, each starting
 * with the block id in brackets. sanitize(block) is the guest sanitizer (server/guest.js sanitizeBlock, with the page
 * rewrite already bound). Capped at PM_TEXT_MAX characters; truncated says whether it was cut.
 */
function pageText(doc, title, sanitize) {
  const lines = [`Title: ${title}`];
  for (const b of doc.blocks) {
    const sb = sanitize(b);
    lines.push(`[${b.id}] ${nodeText(sb.node)}`);
  }
  let text = lines.join('\n');
  const truncated = text.length > PM_TEXT_MAX;
  if (truncated) text = `${text.slice(0, PM_TEXT_MAX)}\n[cut short: the page is longer than 40 KB]`;
  return { text, truncated };
}

/** A new activity record's stored fields, with the guest's text cut to its limit. */
function newActivity(id, inv, doc, asked, ts) {
  return { id, invite: inv.id, guest: inv.name, doc, ts, asked: String(asked).slice(0, ASKED_MAX), reply: null, noteIds: [] };
}

/** An activity record as the owner's tray sees it. */
function activityView(a) {
  return { id: a.id, invite: a.invite, guest: a.guest, doc: a.doc, ts: a.ts, asked: a.asked, reply: a.reply, noteIds: a.noteIds };
}

/** Keeps the activity list at ACTIVITY_MAX, dropping the oldest. */
function trimActivity(list) {
  if (list.length > ACTIVITY_MAX) list.splice(0, list.length - ACTIVITY_MAX);
  return list;
}

module.exports = {
  CHAT_KEEP,
  ACTIVITY_MAX,
  REPLY_SHOW_MAX,
  REPLY_MAX,
  PM_TEXT_MAX,
  BUSY_MS,
  INVITE_ID_RE,
  chatFileOf,
  readChat,
  writeChat,
  appendMessage,
  messagesAfter,
  viewOf,
  leakReason,
  flattenPieces,
  pageText,
  newActivity,
  activityView,
  trimActivity,
};
