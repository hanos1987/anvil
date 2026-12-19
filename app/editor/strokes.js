'use strict';
// Pure pen-marking helpers for pictures in the shared doc: the colours offered, checking and tidying a stroke from any
// source (the editor, the server or the PM), dropping points that sit too close together, turning a mouse position into
// a 0..1 point on the picture, and the add and undo steps. No DOM here, so node:test can load it.
// A stroke is data laid over the picture; its coordinates run 0..1 of the picture width (x) and height (y).

const { randomChars } = require('./blocks.js');

// The colours offered in the draw bar, in the order they show.
const COLOURS = ['#d64a1f', '#e8930f', '#3f9a5a', '#2d8fb0', '#1a1d22'];
const COLOUR_NAMES = ['Red', 'Amber', 'Green', 'Blue', 'Black'];
const KINDS = ['pen', 'arrow', 'box'];
const DEFAULT_WIDTH = 0.006;
const MIN_WIDTH = 0.001;
const MAX_WIDTH = 0.2;
// The width slider in the draw bar, as a fraction of the picture's width. It is the same range as the viewer's (viewer.js).
const WIDTH_MIN = 0.002;
const WIDTH_MAX = 0.03;
const WIDTH_STEP = 0.001;
// Shortest gap between two kept pen points. Closer points add nothing you can see.
const MIN_POINT_GAP = 0.002;
// Most points kept in one pen stroke, and most strokes kept on one picture.
const MAX_POINTS = 2000;
const MAX_STROKES = 200;

const ID_RE = /^s-[A-Za-z0-9_-]{1,12}$/;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

/**
 * A new stroke id: 's-' and six random characters.
 */
function newStrokeId() {
  return `s-${randomChars(6)}`;
}

/**
 * A finite number kept to four decimals and held to 0..1, or null when the value is not a number.
 */
function unit(v) {
  const n = Number(v);
  if (typeof v === 'boolean' || v === null || v === undefined || !Number.isFinite(n)) return null;
  return Math.round(Math.min(1, Math.max(0, n)) * 10000) / 10000;
}

/**
 * A point [x, y] from raw data, or null when either value is missing or not a number.
 */
function unitPoint(q) {
  if (!Array.isArray(q)) return null;
  const x = unit(q[0]);
  const y = unit(q[1]);
  return x === null || y === null ? null : [x, y];
}

/**
 * Distance between two points in picture units.
 */
function dist(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

/**
 * Pen points with the ones closer than minGap to the last kept point dropped. The final point is always kept, so the
 * line still ends where the pen lifted.
 */
function simplifyPoints(points, minGap = MIN_POINT_GAP) {
  const out = [];
  for (const p of points || []) {
    if (!out.length || dist(out[out.length - 1], p) >= minGap) out.push(p);
  }
  const last = points && points.length ? points[points.length - 1] : null;
  if (last && out[out.length - 1] !== last) out.push(last);
  return out;
}

/**
 * The length of a path through the points, in picture units.
 */
function pathLength(pts) {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) total += dist(pts[i - 1], pts[i]);
  return total;
}

/**
 * A stroke checked and tidied, or null when it cannot be drawn. Unknown kinds and bad points are refused. A bad colour
 * falls back to the first colour, a bad width to the default, and a bad id gets a new one. Pen strokes need at least two
 * points after tidying, and a path long enough to see. Arrows must have some length. Boxes must have some width and height.
 */
function normaliseStroke(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!KINDS.includes(raw.k)) return null;
  const id = typeof raw.id === 'string' && ID_RE.test(raw.id) ? raw.id : newStrokeId();
  const c = typeof raw.c === 'string' && HEX_RE.test(raw.c) ? raw.c.toLowerCase() : COLOURS[0];
  const wRaw = Number(raw.w);
  const w = Number.isFinite(wRaw) && wRaw > 0 ? Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, wRaw)) : DEFAULT_WIDTH;
  const stroke = { id, k: raw.k, c, w: Math.round(w * 10000) / 10000 };
  if (raw.k === 'pen') {
    const pts = (Array.isArray(raw.p) ? raw.p.slice(0, MAX_POINTS * 4) : [])
      .map(unitPoint).filter(Boolean);
    const kept = simplifyPoints(pts).slice(0, MAX_POINTS);
    if (kept.length < 2 || pathLength(kept) < MIN_POINT_GAP) return null;
    stroke.p = kept;
    return stroke;
  }
  if (raw.k === 'arrow') {
    const a = Array.isArray(raw.a) ? raw.a : [];
    const start = unitPoint([a[0], a[1]]);
    const end = unitPoint([a[2], a[3]]);
    if (!start || !end || dist(start, end) < MIN_POINT_GAP) return null;
    stroke.a = [start[0], start[1], end[0], end[1]];
    return stroke;
  }
  const r = Array.isArray(raw.r) ? raw.r : [];
  const x = unit(r[0]);
  const y = unit(r[1]);
  if (x === null || y === null) return null;
  const bw = Math.min(unit(r[2]) ?? 0, 1 - x);
  const bh = Math.min(unit(r[3]) ?? 0, 1 - y);
  if (bw < MIN_POINT_GAP || bh < MIN_POINT_GAP) return null;
  stroke.r = [x, y, Math.round(bw * 10000) / 10000, Math.round(bh * 10000) / 10000];
  return stroke;
}

/**
 * The strokes from a raw list that pass normaliseStroke, in their order. Anything past MAX_STROKES is dropped.
 */
function normaliseStrokes(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    const s = normaliseStroke(raw);
    if (s) out.push(s);
    if (out.length >= MAX_STROKES) break;
  }
  return out;
}

/**
 * A 0..1 point on a picture from a mouse or touch position and the picture's box on screen. Null when the box has no size.
 */
function normalisePoint(clientX, clientY, rect) {
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
  const x = unit((clientX - rect.left) / rect.width);
  const y = unit((clientY - rect.top) / rect.height);
  return x === null || y === null ? null : [x, y];
}

/**
 * The list with one more stroke at the end. The old list is not changed.
 */
function withStroke(list, stroke) {
  return [...(list || []), stroke];
}

/**
 * The list with its last stroke taken off, which is what Undo does. The old list is not changed.
 */
function withoutLastStroke(list) {
  return (list || []).slice(0, -1);
}

module.exports = {
  COLOURS,
  COLOUR_NAMES,
  KINDS,
  DEFAULT_WIDTH,
  WIDTH_MIN,
  WIDTH_MAX,
  WIDTH_STEP,
  MIN_POINT_GAP,
  MAX_POINTS,
  MAX_STROKES,
  newStrokeId,
  normaliseStroke,
  normaliseStrokes,
  simplifyPoints,
  normalisePoint,
  withStroke,
  withoutLastStroke,
};
