'use strict';
// Pinned messages: chat messages (the owner's own, and the PM's replies) that are kept at the top of the list so they are
// easy to find again. The list is saved in <home>/pm/pins.json, so every device (the Electron app and the web page)
// sees the same pins. Newest pin first. Every change goes out over ctx.bus as pm.pins.

const path = require('path');

// Most pins kept. Over that, the oldest pins are dropped.
const MAX_ITEMS = 200;
const PREVIEW_MAX = 160;
const TEXT_MAX = 4000;

/**
 * Short text for the list: the first non-empty line of the message, cut to PREVIEW_MAX characters. A message with no
 * text shows "Picture" when it has images, or "File: <name>" when it has files.
 */
function previewOf(entry) {
  const line = String(entry.text || '').split('\n').map((s) => s.trim()).find(Boolean) || '';
  if (line) return line.length > PREVIEW_MAX ? `${line.slice(0, PREVIEW_MAX - 3)}...` : line;
  if (Array.isArray(entry.images) && entry.images.length > 0) return 'Picture';
  if (Array.isArray(entry.files) && entry.files.length > 0) return `File: ${entry.files[0].name}`;
  return '';
}

/**
 * The pin item for one transcript entry: who wrote it, what it says, and who pinned it. The summary is set by the
 * caller. Only messages from the owner or the PM can be pinned; anything else is refused by the caller.
 */
function itemFor(entry, by, now) {
  const text = String(entry.text || '');
  return {
    id: entry.id,
    ts: entry.ts,
    role: entry.role,
    preview: previewOf(entry),
    text: text.length > TEXT_MAX ? text.slice(0, TEXT_MAX) : text,
    images: Array.isArray(entry.images) ? entry.images.length : 0,
    files: Array.isArray(entry.files) ? entry.files.map((f) => f.name) : [],
    summary: null,
    by,
    pinnedAt: now,
  };
}

/**
 * Build the pins module. ctx supplies config (config.home), bus and store, and optionally log(msg).
 * The saved list is read once, here. It is saved again after every change.
 */
function create(ctx) {
  const { config, bus, store } = ctx;
  const log = (msg) => (typeof ctx.log === 'function' ? ctx.log(msg) : console.log(`[anvil] ${msg}`));
  const file = path.join(config.home, 'pm', 'pins.json');

  /** Read the saved list. A broken file starts the list empty; the next change replaces it. */
  function load() {
    try {
      const data = store.readJson(file, { items: [] });
      const saved = data && Array.isArray(data.items) ? data.items : [];
      return saved.filter((it) => it && typeof it.id === 'string');
    } catch (err) {
      log(`pins: could not read ${file}, starting empty (${err.message})`);
      return [];
    }
  }

  let items = load(); // newest first

  /** The list as the app sees it: the items, and how many. */
  function list() {
    return {
      items: items.map((it) => ({ ...it, files: [...it.files] })),
      count: items.length,
    };
  }

  /** Save the list and tell the app. Only called after a real change. */
  function changed() {
    store.writeJson(file, { items });
    bus.emit('pm.pins', list());
  }

  /**
   * Pin a transcript entry (the owner's or the PM's). A message already pinned moves to the top, with the summary changed
   * when one is given. Only messages can be pinned: any other role is refused with status 400. Returns the list.
   */
  function pin(entry, opts = {}) {
    if (!entry || (entry.role !== 'pm' && entry.role !== 'owner')) {
      throw Object.assign(new Error('only messages can be pinned'), { status: 400 });
    }
    const by = opts && opts.by === 'pm' ? 'pm' : 'owner';
    const given = opts && typeof opts.summary === 'string' ? opts.summary.trim() : null;
    const before = items.find((it) => it.id === entry.id) || null;
    const item = itemFor(entry, by, new Date().toISOString());
    item.summary = given !== null ? (given || null) : (before ? before.summary : null);
    items = [item, ...items.filter((it) => it.id !== entry.id)];
    if (items.length > MAX_ITEMS) items = items.slice(0, MAX_ITEMS);
    changed();
    return list();
  }

  /** Unpin a message. An id that is not pinned changes nothing. Returns the list. */
  function unpin(id) {
    const before = items.length;
    items = items.filter((it) => it.id !== id);
    if (items.length !== before) changed();
    return list();
  }

  /** True when this message is pinned. */
  function has(id) {
    return items.some((it) => it.id === id);
  }

  return { pin, unpin, has, list };
}

module.exports = { create };
