'use strict';
// The comment marks on pictures and videos in the shared doc. Each comment on a picture gets a dot in the picture's top-left
// corner, the first line of the block. A pin (a comment with x and y, fractions 0 to 1 of the picture) also gets a small
// round marker on the picture at its spot, numbered 1, 2, ... by when it was made (ts, then id): the same rule the server uses
// (pinNumber in server/doccore.js). The picture's own view draws the marks (image-node.js, video-node.js); nothing is written
// into the doc. The pure parts load without a DOM, so node:test can check them; the element builders run in the browser.

const PICTURE_TYPES = ['docImage', 'video'];
// The strip along the bottom of a video that holds its own controls. No pin is placed there, and no marker shows there.
const CONTROLS_PX = 48;
// A press or a click on one of these is on the picture's own marks or tools, not a place to pin.
const CONTROL_SEL = '.doc-dot, .doc-pin, .doc-pic-tools, .doc-img-open';
// The label on the owner's comments and pins ("Owner" unless the page says another). The page sets it with setOwnerLabel.
let ownerLabel = 'Owner';
function setOwnerLabel(label) { ownerLabel = label; }

// The view of each picture's figure element, so a plugin can hand it the marks after each change.
const marksViews = new WeakMap();

/**
 * A number held between 0 and 1. Anything that is not a number counts as 0.
 */
function clampUnit(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

/**
 * True for a comment that is a pin: it has an x (and a y), so it is on a point of its picture.
 */
function isPin(c) {
  return !!c && !!c.anchor && c.anchor.x !== undefined;
}

/**
 * The number of each pin, as a Map of comment id to number. Pins on the same picture are numbered from 1 by ts (ISO time),
 * then by id, the same way the server numbers them. Whole-picture comments and comments on words have no number.
 */
function pinNumbers(comments) {
  const byBlock = new Map();
  for (const id of Object.keys(comments || {})) {
    const c = comments[id];
    if (!isPin(c)) continue;
    if (!byBlock.has(c.anchor.block)) byBlock.set(c.anchor.block, []);
    byBlock.get(c.anchor.block).push({ id, ts: c.ts || '' });
  }
  const out = new Map();
  for (const list of byBlock.values()) {
    list.sort((a, b) => {
      if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
      if (a.id !== b.id) return a.id < b.id ? -1 : 1;
      return 0;
    });
    list.forEach((p, i) => out.set(p.id, i + 1));
  }
  return out;
}

/**
 * The CSS position of a pin: left and top as percentages of the picture, for a point (x, y) of 0 to 1.
 */
function pinStyle(x, y) {
  const pct = (v) => `${Math.round(clampUnit(v) * 10000) / 100}%`;
  return { left: pct(x), top: pct(y) };
}

/**
 * The picture a selection is a whole block of: { bid } for a NodeSelection of a picture or a video, else null.
 */
function pictureTarget(sel) {
  const node = sel && sel.node;
  if (!node || !node.type || !PICTURE_TYPES.includes(node.type.name) || !node.attrs || !node.attrs.bid) return null;
  return { bid: node.attrs.bid };
}

/**
 * The marks one picture shows: each comment whose anchor is this block, as { cid, by, resolved, x, y, n }. x and y are left
 * out for a whole-picture comment, and n is the pin number (null for a whole-picture one). Whole-picture comments come first,
 * then the pins in number order.
 */
function marksFor(bid, comments, nums) {
  const out = [];
  for (const cid of Object.keys(comments || {})) {
    const c = comments[cid];
    if (!c || !c.anchor || c.anchor.block !== bid) continue;
    const pin = isPin(c);
    out.push({
      cid,
      by: c.by === 'pm' ? 'pm' : 'owner',
      resolved: !!c.resolved,
      x: pin ? clampUnit(c.anchor.x) : undefined,
      y: pin ? clampUnit(c.anchor.y) : undefined,
      n: pin && nums ? (nums.get(cid) || null) : null,
    });
  }
  out.sort((p, q) => (p.n === null ? 0 : p.n) - (q.n === null ? 0 : q.n));
  return out;
}

/**
 * The point (x, y, 0 to 1 of the surface) of a pointer event on a picture's surface (the img or the video). Null when the
 * point is off the surface, or in the controls strip (stripPx from the bottom of a video). Pass stripPx 0 for a picture.
 */
function pinPoint(e, surface, stripPx) {
  if (!surface || typeof surface.getBoundingClientRect !== 'function') return null;
  const r = surface.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  const x = (e.clientX - r.left) / r.width;
  const y = (e.clientY - r.top) / r.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  if (stripPx && e.clientY - r.top > r.height - stripPx) return null;
  return { x, y };
}

/**
 * True when a press target is one of the picture's own marks or tools (see CONTROL_SEL).
 */
function isControl(target) {
  return !!target && typeof target.closest === 'function' && !!target.closest(CONTROL_SEL);
}

/**
 * The margin dot of one comment: a small round button with its comment id, who wrote it and its state. The page opens the box
 * for it when it is clicked or hovered. An orphan is a comment whose picture is gone.
 */
function dotElement(cid, by, resolved, orphan) {
  const el = document.createElement('span');
  el.className = 'doc-dot' + (by === 'pm' ? ' pm' : '') + (resolved ? ' resolved' : '') + (orphan ? ' orphan' : '');
  el.dataset.cid = cid;
  el.setAttribute('contenteditable', 'false');
  el.setAttribute('role', 'button');
  el.setAttribute('tabindex', '0');
  el.setAttribute('aria-label', `${by === 'pm' ? 'PM' : ownerLabel} comment${resolved ? ', resolved' : ''}${orphan ? ', not on any words' : ''}`);
  return el;
}

/**
 * The numbered marker of one pin, placed on the picture at its spot. It is a button: the page opens the pin's box when it is
 * pressed, hovered or focused, and Enter or Space does the same.
 */
function markerElement(m) {
  const el = document.createElement('span');
  const who = m.by === 'pm' ? 'PM' : ownerLabel;
  el.className = 'doc-pin' + (m.by === 'pm' ? ' pm' : '') + (m.resolved ? ' resolved' : '');
  el.dataset.cid = m.cid;
  el.setAttribute('contenteditable', 'false');
  el.setAttribute('role', 'button');
  el.setAttribute('tabindex', '0');
  el.setAttribute('aria-label', `Comment pin ${m.n}, ${who}${m.resolved ? ', resolved' : ''}`);
  const pos = pinStyle(m.x, m.y);
  el.style.left = pos.left;
  el.style.top = pos.top;
  el.textContent = String(m.n);
  return el;
}

/**
 * The elements for a picture's marks: a margin dot for every comment on it, and a marker for every pin.
 */
function buildMarks(list) {
  const dots = [];
  const pins = [];
  for (const m of list) {
    dots.push(dotElement(m.cid, m.by, m.resolved, false));
    if (m.x !== undefined) pins.push(markerElement(m));
  }
  return { dots, pins };
}

/**
 * A key for a list of marks. A picture's marks are drawn again only when this key changes.
 */
function marksKey(list) {
  return JSON.stringify(list.map((m) => [m.cid, m.by, m.resolved, m.x, m.y, m.n]));
}

/**
 * A button for a picture's or a video's tools: short text, a full name for the tooltip and the screen reader.
 */
function toolButton(text, label) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'doc-pic-tool';
  b.textContent = text;
  b.title = label;
  b.setAttribute('aria-label', label);
  return b;
}

/**
 * Lets a picture's view take the marks for it. The view is the object whose setMarks(list) draws them.
 */
function registerMarks(dom, view) {
  marksViews.set(dom, view);
}

/**
 * Gives a picture's view its marks, when the figure has a view. A list that is the same as last time is not drawn again.
 */
function syncMarks(dom, list) {
  const view = dom ? marksViews.get(dom) : null;
  if (view && typeof view.setMarks === 'function') view.setMarks(list);
}

module.exports = {
  setOwnerLabel,
  PICTURE_TYPES,
  CONTROLS_PX,
  CONTROL_SEL,
  clampUnit,
  isPin,
  pinNumbers,
  pinStyle,
  pictureTarget,
  marksFor,
  pinPoint,
  isControl,
  dotElement,
  markerElement,
  buildMarks,
  marksKey,
  toolButton,
  registerMarks,
  syncMarks,
};
