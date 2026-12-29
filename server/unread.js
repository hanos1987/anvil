'use strict';
// Unread markers for the Project Manager's replies: which PM entries the owner has not seen yet, and which need him. A quiet
// reply is routine and is never unread, unless it asks a question, carries a picture or a file, or is flagged.
// The list is saved in <home>/pm/unread.json, so every device (the Electron app and the web page) sees the same markers.
// Every change goes out over ctx.bus as pm.unread.

const path = require('path');

// Most items kept. Over that, the oldest go first, and items that need the owner's attention last.
const MAX_ITEMS = 500;
const PREVIEW_MAX = 120;
// A last line that ends in a question mark, allowing closing quotes, brackets and markdown marks after it.
const QUESTION_RE = /\?[\s"'`)*_\]]*$/;

/** Short text for the list: the first non-empty line of a reply, cut to PREVIEW_MAX characters. */
function previewOf(text) {
  const line = String(text || '').split('\n').map((s) => s.trim()).find(Boolean) || '';
  return line.length > PREVIEW_MAX ? `${line.slice(0, PREVIEW_MAX - 3)}...` : line;
}

/** True when the last non-empty line of a reply is a question. */
function isQuestion(text) {
  const lines = String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
  return lines.length > 0 && QUESTION_RE.test(lines[lines.length - 1]);
}

/** True for an item that is unread only because a quiet reply was once counted: nothing in it needs the owner. */
function onlyQuiet(item) {
  return !item.attention && item.reasons.length === 1 && item.reasons[0] === 'quiet';
}

/**
 * The unread item for one PM entry. Its reasons say why it stays unread until the owner ticks it: quiet, question,
 * image or file. An entry with no reasons is a plain spoken reply, and it is cleared when the owner replies.
 * docId is the doc the reply came from (null for the PM tab), so the tab strip can put a dot on that doc's tab.
 */
function itemFor(entry) {
  const reasons = [];
  if (entry.quiet) reasons.push('quiet');
  if (isQuestion(entry.text)) reasons.push('question');
  if (Array.isArray(entry.images) && entry.images.length > 0) reasons.push('image');
  if (Array.isArray(entry.files) && entry.files.length > 0) reasons.push('file');
  return {
    id: entry.id,
    ts: entry.ts,
    preview: previewOf(entry.text),
    sticky: reasons.length > 0,
    reasons,
    attention: null,
    docId: entry.docId || null,
  };
}

/**
 * Build the unread module. ctx supplies config (config.home), bus and store, and optionally log(msg).
 * The saved list is read once, here. It is saved again after every change.
 */
function create(ctx) {
  const { config, bus, store } = ctx;
  const log = (msg) => (typeof ctx.log === 'function' ? ctx.log(msg) : console.log(`[anvil] ${msg}`));
  const file = path.join(config.home, 'pm', 'unread.json');

  /**
   * Read the saved list, without the plain quiet replies an earlier version kept in it. A broken file starts the list empty;
   * the next change replaces it.
   */
  function load() {
    try {
      const data = store.readJson(file, { items: [] });
      const saved = data && Array.isArray(data.items) ? data.items : [];
      // Items saved before docId was kept have none, which is the same as a reply from the PM tab.
      const valid = saved.filter((it) => it && typeof it.id === 'string' && Array.isArray(it.reasons));
      const kept = valid.filter((it) => !onlyQuiet(it)).map((it) => ({ ...it, docId: it.docId || null }));
      if (kept.length !== valid.length) store.writeJson(file, { items: kept });
      return kept;
    } catch (err) {
      log(`unread: could not read ${file}, starting empty (${err.message})`);
      return [];
    }
  }

  let items = load(); // oldest first

  /** The list as the app sees it: the items, how many, and how many need the owner's attention. */
  function list() {
    return {
      items: items.map((it) => ({ ...it, reasons: [...it.reasons] })),
      count: items.length,
      attention: items.filter((it) => !!it.attention).length,
    };
  }

  /** Save the list and tell the app. Only called after a real change. */
  function changed() {
    store.writeJson(file, { items });
    bus.emit('pm.unread', list());
  }

  /** Over the cap: drop the oldest items first, but keep the ones that need attention while others go. */
  function trim() {
    while (items.length > MAX_ITEMS) {
      const i = items.findIndex((it) => !it.attention);
      items.splice(i >= 0 ? i : 0, 1);
    }
  }

  /**
   * A transcript entry was added. Only PM entries become unread; owner, tool, event and system entries never do, nor does a
   * quiet reply with nothing in it that needs the owner, and an entry already in the list is not added twice. A quiet reply
   * that is flagged later joins the list then (flag).
   */
  function add(entry) {
    if (!entry || entry.role !== 'pm' || items.some((it) => it.id === entry.id)) return;
    const item = itemFor(entry);
    if (onlyQuiet(item)) return;
    items.push(item);
    trim();
    changed();
  }

  /**
   * Remove these entries from the list. With auto (the page saw them on screen), only the entries that need the owner's attention
   * stay until he ticks them. Returns the list.
   */
  function markRead(ids, opts = {}) {
    const wanted = new Set(Array.isArray(ids) ? ids : []);
    const auto = !!(opts && opts.auto);
    const before = items.length;
    items = items.filter((it) => !(wanted.has(it.id) && !(auto && it.attention)));
    if (items.length !== before) changed();
    return list();
  }

  /** The owner ticked everything ("Mark all read"). Sticky entries go too. Returns the list. */
  function markAllRead() {
    if (items.length > 0) {
      items = [];
      changed();
    }
    return list();
  }

  /** The owner sent a message, so he has seen the replies so far: every non-sticky entry is cleared. Returns the list. */
  function autoReadOnReply() {
    const before = items.length;
    items = items.filter((it) => it.sticky);
    if (items.length !== before) changed();
    return list();
  }

  /**
   * Flag a PM entry as needing the owner (the needs_attention tool). The entry joins the list first if it is not there yet.
   * A flagged entry is sticky. A later flag replaces the summary. Returns the list.
   */
  function flag(entry, summary) {
    const text = String(summary || '').trim();
    if (!entry || entry.role !== 'pm' || !text) return list();
    let item = items.find((it) => it.id === entry.id);
    if (!item) {
      item = itemFor(entry);
      items.push(item);
    }
    item.attention = text;
    if (!item.reasons.includes('attention')) item.reasons.push('attention');
    item.sticky = true;
    trim();
    changed();
    return list();
  }

  return { add, list, markRead, markAllRead, autoReadOnReply, flag };
}

module.exports = { create };
