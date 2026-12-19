// Anvil: shapes on an open land (land.mjs), changed one step at a time by 3d_shape. A shape is a region of the ground (water,
// cliff, woods, field, a road's ground, building), a region of a biome, a road (an open line) or a field of cover (a closed
// outline). A ground or biome region is the cells of one kind that touch each other in the snapshot, numbered per kind in the
// order a row-by-row scan finds them (water:3, biome:1). Its outline is the traced outer edge, simplified to about one cell.
// An edit keeps the new outline (edits.shapes, or addedShapes for a new shape), and the ground is worked out again from the
// snapshot, so undo and redo, the viewport and the queries agree. The snapshot and the game's files are not changed; a
// shape's edge collision circles can be made again as ordinary circle edits.
import { inLand, colliderNow, addCollider, setCollider } from "./land.mjs";

export const SHAPE_ACTIONS = ["list", "get", "set_points", "move_points", "add_point", "delete_point", "add", "delete", "regen_colliders"];
const ID = /^[A-Za-z0-9_.:-]{1,60}$/;
const MAX_POINTS = 2000; // per shape
const OUTLINE = 300; // most points an outline is simplified to
const MAX_SHAPES = 500; // shapes added by edits
const MAX_LIST = 80; // shapes listed at most
const MAX_CIRCLES = 2000; // circles one regenerate makes at most (the land takes 2000 added circles)
const LINK_M = 3; // a circle this near an outline (about a cell) belongs to it

const r2 = (n) => Math.round(n * 100) / 100;
const isNum = (n) => typeof n === "number" && Number.isFinite(n);
// A word from the land file or the caller, safe inside a line of text or a history label.
const word = (v, max = 40) => String(v ?? "").replace(/[^A-Za-z0-9:_. -]/g, "").slice(0, max);
const fmt = (n) => `${r2(n)}`;
const fmtBounds = (b) => `x ${fmt(b[0])} to ${fmt(b[2])}, z ${fmt(b[1])} to ${fmt(b[3])}`;

// ---- what the land's shapes are, read once per land file -------------------------------------------

const TABLES = new WeakMap(); // land -> its shapes

const groupOf = (kind) => (kind === "biome" ? "biome" : kind === "road" || kind === "cover" ? kind : "ground");

function tableOf(land) {
  if (TABLES.has(land)) return TABLES.get(land);
  const d = land.d;
  const t = {
    cols: d.ground.cols,
    cellM: d.ground.cellM,
    ox: d.origin.x,
    oz: d.origin.z,
    base: { ground: land.cells, biome: land.biomes },
    names: { ground: d.ground.classes, biome: land.biomes ? d.biomes.names : [] },
    label: {},
    entries: new Map(),
    vectors: [],
    edge: new Map(), // kind -> the snapshot's edge circles of that kind
    derived: new WeakMap(), // edits -> the ground and biome cells as the shapes leave them
  };
  for (const group of ["ground", "biome"]) {
    if (!t.base[group]) continue;
    const r = regionsOf(t, group);
    t.label[group] = r.label;
    for (const e of r.list) t.entries.set(e.id, e);
  }
  for (const r of land.roads.values()) addVector(t, "road", r.id, word(r.kind), r.points, r.width);
  for (const a of land.cover.values()) addVector(t, "cover", a.id, word(a.kind), a.points);
  for (const c of land.colliders.values()) {
    if (c.src !== "edge" || !c.kind) continue;
    if (t.edge.has(c.kind)) t.edge.get(c.kind).push(c);
    else t.edge.set(c.kind, [c]);
  }
  TABLES.set(land, t);
  return t;
}

function addVector(t, kind, base, cls, points, width) {
  const e = { id: `${kind}:${base}`, base, kind, cls, group: kind, vector: true, points, width, bounds: boundsOf(points) };
  t.entries.set(e.id, e);
  t.vectors.push(e);
}

// The regions of one group ("ground" or "biome") as { label: region of each cell, list: the regions in scan order }.
function regionsOf(t, group) {
  const { cols, cellM, ox, oz } = t;
  const values = t.base[group];
  const names = t.names[group];
  const label = new Int32Array(values.length).fill(-1);
  const list = [];
  const perValue = new Map();
  const stack = [];
  for (let i = 0; i < values.length; i++) {
    if (label[i] >= 0) continue;
    const v = values[i];
    const region = list.length;
    const cells = [];
    label[i] = region;
    stack.push(i);
    while (stack.length) {
      const k = stack.pop();
      cells.push(k);
      const c = k % cols;
      const r = (k - c) / cols;
      for (const [cc, rr] of [[c - 1, r], [c + 1, r], [c, r - 1], [c, r + 1]]) {
        if (cc < 0 || rr < 0 || cc >= cols || rr >= cols) continue;
        const nb = rr * cols + cc;
        if (label[nb] < 0 && values[nb] === v) {
          label[nb] = region;
          stack.push(nb);
        }
      }
    }
    // Numbered per kind: each biome region is biome:<n>, each ground class has its own count.
    const kind = group === "biome" ? "biome" : names[v];
    const key = kind;
    const n = perValue.get(key) ?? 0;
    perValue.set(key, n + 1);
    list.push({ id: `${kind}:${n}`, kind, cls: names[v], group, value: v, region, cells, bounds: cellBounds(cells, cols, cellM, ox, oz), area: cells.length * cellM * cellM });
  }
  return { label, list };
}

function cellBounds(cells, cols, cellM, ox, oz) {
  let c0 = Infinity;
  let c1 = -Infinity;
  let r0 = Infinity;
  let r1 = -Infinity;
  for (const k of cells) {
    const c = k % cols;
    const r = (k - c) / cols;
    c0 = Math.min(c0, c);
    c1 = Math.max(c1, c);
    r0 = Math.min(r0, r);
    r1 = Math.max(r1, r);
  }
  return [ox + c0 * cellM, oz + r0 * cellM, ox + (c1 + 1) * cellM, oz + (r1 + 1) * cellM];
}

function boundsOf(points) {
  const xs = points.map((p) => p.x);
  const zs = points.map((p) => p.z);
  return [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)];
}

// The outer edge of a region as points, simplified. A road or cover shape's outline is its own points.
function outlineOf(t, e) {
  if (e.vector) return e.points;
  if (e.outline) return e.outline;
  const { cols, cellM, ox, oz } = t;
  const W = cols + 1; // corners per row
  const label = t.label[e.group];
  const inside = (c, r) => c >= 0 && r >= 0 && c < cols && r < cols && label[r * cols + c] === e.region;
  // Every edge of the region's boundary, oriented the same way round, from one corner to the next.
  const next = new Map();
  const add = (from, to) => {
    const out = next.get(from);
    if (out) out.push(to);
    else next.set(from, [to]);
  };
  for (const k of e.cells) {
    const c = k % cols;
    const r = (k - c) / cols;
    const a = r * W + c;
    const b = a + 1;
    const d = a + W;
    const f = d + 1;
    if (!inside(c, r - 1)) add(a, b);
    if (!inside(c + 1, r)) add(b, f);
    if (!inside(c, r + 1)) add(f, d);
    if (!inside(c - 1, r)) add(d, a);
  }
  const loops = [];
  while (next.size) {
    const start = next.keys().next().value;
    const loop = [];
    let v = start;
    do {
      loop.push({ x: ox + (v % W) * cellM, z: oz + Math.floor(v / W) * cellM });
      const out = next.get(v);
      const to = out.pop();
      if (!out.length) next.delete(v);
      v = to;
    } while (v !== start);
    loops.push(loop);
  }
  // The outer edge is the loop around the most ground; any others go round holes.
  let best = loops[0];
  for (const loop of loops) if (polyArea(loop) > polyArea(best)) best = loop;
  const n = best.length;
  // Corners that run straight on are no help to anyone.
  const corners = best.filter((p, i) => {
    const a = best[(i + n - 1) % n];
    const b = best[(i + 1) % n];
    return (p.x - a.x) * (b.z - p.z) - (p.z - a.z) * (b.x - p.x) !== 0;
  });
  let eps = cellM;
  let out = simplifyClosed(corners, eps);
  while (out.length > OUTLINE) {
    eps *= 1.5;
    out = simplifyClosed(corners, eps);
  }
  e.outline = out;
  return out;
}

function segDist(p, a, b) {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len2 = dx * dx + dz * dz;
  const u = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / len2)) : 0;
  return Math.hypot(p.x - (a.x + u * dx), p.z - (a.z + u * dz));
}

// Douglas-Peucker on an open line, and on a closed loop (cut at the point farthest from its first).
function simplifyOpen(pts, eps) {
  if (pts.length < 3) return pts;
  const a = pts[0];
  const b = pts[pts.length - 1];
  let far = 0;
  let most = -1;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = segDist(pts[i], a, b);
    if (d > most) {
      most = d;
      far = i;
    }
  }
  if (most <= eps) return [a, b];
  return simplifyOpen(pts.slice(0, far + 1), eps).slice(0, -1).concat(simplifyOpen(pts.slice(far), eps));
}

function simplifyClosed(pts, eps) {
  if (pts.length < 4) return pts;
  let far = 1;
  let most = -1;
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i].x - pts[0].x, pts[i].z - pts[0].z);
    if (d > most) {
      most = d;
      far = i;
    }
  }
  const first = simplifyOpen(pts.slice(0, far + 1), eps);
  const second = simplifyOpen(pts.slice(far).concat([pts[0]]), eps);
  return first.slice(0, -1).concat(second.slice(0, -1));
}

function polyArea(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    s += a.x * b.z - b.x * a.z;
  }
  return Math.abs(s) / 2;
}

function polyLength(pts, closed) {
  let s = 0;
  for (let i = 1; i < pts.length; i++) s += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
  return closed && pts.length > 2 ? s + Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].z - pts[pts.length - 1].z) : s;
}

// The value the cells just outside a region have most often: what it turns into when it is cleared. null if there are none.
function fallbackOf(t, e) {
  if (e.fallback !== undefined) return e.fallback;
  const { cols } = t;
  const label = t.label[e.group];
  const base = t.base[e.group];
  const count = new Map();
  for (const k of e.cells) {
    const c = k % cols;
    const r = (k - c) / cols;
    for (const [cc, rr] of [[c - 1, r], [c + 1, r], [c, r - 1], [c, r + 1]]) {
      if (cc < 0 || rr < 0 || cc >= cols || rr >= cols) continue;
      const nb = rr * cols + cc;
      if (label[nb] !== e.region) count.set(base[nb], (count.get(base[nb]) ?? 0) + 1);
    }
  }
  let best = null;
  let most = 0;
  for (const [v, n] of count) {
    if (n > most) {
      best = v;
      most = n;
    }
  }
  e.fallback = best;
  return best;
}

// Fills the cells whose centres lie inside the polygon (even-odd), a row at a time.
function paint(vals, t, points, value) {
  const { cols, cellM, ox, oz } = t;
  const n = points.length;
  const u = points.map((p) => (p.x - ox) / cellM);
  const v = points.map((p) => (p.z - oz) / cellM);
  const from = Math.max(0, Math.floor(Math.min(...v)));
  const to = Math.min(cols - 1, Math.floor(Math.max(...v)));
  for (let row = from; row <= to; row++) {
    const y = row + 0.5;
    const xs = [];
    for (let i = 0, j = n - 1; i < n; j = i++) {
      if (v[i] > y !== v[j] > y) xs.push(u[i] + ((y - v[i]) * (u[j] - u[i])) / (v[j] - v[i]));
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.ceil(xs[k] - 0.5));
      const c1 = Math.min(cols - 1, Math.ceil(xs[k + 1] - 0.5) - 1);
      for (let c = c0; c <= c1; c++) vals[row * cols + c] = value;
    }
  }
}

// [start, length, value] runs of the cells that differ from the snapshot.
function runsOf(base, vals) {
  const out = [];
  const n = base.length;
  for (let i = 0; i < n; ) {
    if (vals[i] === base[i]) {
      i++;
      continue;
    }
    const v = vals[i];
    let j = i + 1;
    while (j < n && vals[j] !== base[j] && vals[j] === v) j++;
    out.push([i, j - i, v]);
    i = j;
  }
  return out;
}

// The ground and biome cells as the shapes leave them, from the snapshot: cleared regions first, then the painted outlines.
function derived(land, edits) {
  const t = tableOf(land);
  if (t.derived.has(edits)) return t.derived.get(edits);
  const out = { ground: null, biome: null, runs: { ground: [], biome: [] } };
  const edited = Object.entries(edits.shapes || {}).map(([id, ed]) => ({ e: t.entries.get(id), ed }));
  const added = edits.addedShapes || [];
  for (const group of ["ground", "biome"]) {
    const base = t.base[group];
    if (!base) continue;
    const mine = edited.filter((x) => x.e && x.e.group === group);
    const more = added.filter((s) => groupOf(s.kind) === group);
    if (!mine.length && !more.length) continue;
    const vals = Uint8Array.from(base);
    for (const { e } of mine) {
      const f = fallbackOf(t, e);
      if (f !== null) for (const k of e.cells) vals[k] = f;
    }
    for (const { e, ed } of mine) if (!ed.deleted && ed.points) paint(vals, t, ed.points, e.value);
    for (const s of more) paint(vals, t, s.points, t.names[group].indexOf(s.class));
    out[group] = vals;
    out.runs[group] = runsOf(base, vals);
  }
  t.derived.set(edits, out);
  return out;
}

export const shapeCount = (edits) => Object.keys(edits?.shapes || {}).length + (edits?.addedShapes || []).length;

/** The ground class of each cell as the shapes leave it (the snapshot's own when no shape changed it). */
export function groundCells(land, edits) {
  return shapeCount(edits) ? derived(land, edits).ground ?? land.cells : land.cells;
}
/** The biome of each cell as the shapes leave it, or null when the land has no biomes. */
export function biomeCells(land, edits) {
  return shapeCount(edits) ? derived(land, edits).biome ?? land.biomes : land.biomes;
}

// ---- a shape as it is now ----------------------------------------------------------------------------

// The shape as it is now: { id, kind, cls, group, width?, points, closed, added, edited, entry }, or null when there is none.
function nowOf(land, edits, id) {
  const added = (edits?.addedShapes || []).find((s) => s.id === id);
  if (added) {
    return { id, kind: added.kind, cls: added.class, group: groupOf(added.kind), width: added.width, points: added.points, closed: added.kind !== "road", added: true, edited: true, entry: null };
  }
  const e = tableOf(land).entries.get(id);
  if (!e) return null;
  const ed = edits?.shapes?.[id];
  if (ed?.deleted) return null;
  const points = ed?.points ?? outlineOf(tableOf(land), e);
  return { id, kind: e.kind, cls: e.cls, group: e.group, width: e.kind === "road" ? ed?.width ?? e.width : undefined, points, closed: e.kind !== "road", added: false, edited: !!ed, entry: e };
}

// A shape id as the caller may give it: a road or field by its land id (road0) is road:road0.
function idOf(land, raw) {
  if (typeof raw !== "string" || !ID.test(raw)) throw new Error("A shape id is like water:3, road:road0, cover:cover0 or water:new1.");
  const t = tableOf(land);
  if (t.entries.has(raw)) return raw;
  for (const k of [`road:${raw}`, `cover:${raw}`]) if (t.entries.has(k)) return k;
  return raw;
}

function needShape(land, edits, raw) {
  const id = idOf(land, raw);
  const cur = nowOf(land, edits, id);
  if (!cur) throw new Error(`No shape ${word(id)} here. Ask for the list with action list.`);
  return cur;
}

// Only ground kinds that have edge circles in the land (woods, water, cliff, building) can have them made again.
const edgeable = (land, cur) => cur.group === "ground" && tableOf(land).edge.has(cur.cls);

function distToOutline(c, pts, closed) {
  let best = Infinity;
  const last = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < last; i++) best = Math.min(best, segDist(c, pts[i], pts[(i + 1) % pts.length]));
  return best;
}

// The edge circles of a shape: the snapshot's circles of its kind that lie along the outline, and any circle an edit made for it.
function edgeCircles(land, edits, cur, outline) {
  const out = [];
  if (!cur.added && edgeable(land, cur)) {
    for (const base of tableOf(land).edge.get(cur.cls)) {
      const c = colliderNow(land, edits, base.id);
      if (c && c.on && distToOutline(c, outline, cur.closed) <= LINK_M) out.push(c);
    }
  }
  for (const c of edits?.addedColliders || []) if (c.shape === cur.id) out.push(c);
  return out;
}

const median = (list) => {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

// The spacing the old circles have: the median distance from each circle to the nearest other one.
function spacingOf(list) {
  if (list.length < 2) return null;
  const near = list.map((c, i) => {
    let best = Infinity;
    list.forEach((o, j) => {
      if (j !== i) best = Math.min(best, Math.hypot(o.x - c.x, o.z - c.z));
    });
    return best;
  });
  return median(near);
}

// Points every `step` metres along a closed outline, starting at its first corner.
function walk(pts, step) {
  const out = [];
  let next = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    let pos = Math.max(0, next);
    while (pos < len - 1e-6) {
      out.push({ x: a.x + ((b.x - a.x) * pos) / len, z: a.z + ((b.z - a.z) * pos) / len });
      pos += step;
    }
    next = pos - len;
  }
  return out;
}

// The edge circles are made again: the old ones along the old outline go, new ones go along the outline as it is now.
function regenerate(land, edits, id, before, { spacing, radius } = {}) {
  const cur = nowOf(land, edits, id);
  if (!edgeable(land, cur)) throw new Error(`${word(id)} has no edge circles to make again. Only ${[...tableOf(land).edge.keys()].join(", ")} shapes have them.`);
  const old = edgeCircles(land, edits, cur, before);
  const step = spacing ?? spacingOf(old) ?? 2;
  const r = radius ?? median(old.map((c) => c.r)) ?? 1.5;
  const places = walk(cur.points, step);
  if (places.length > MAX_CIRCLES) throw new Error(`That would make ${places.length} circles; at most ${MAX_CIRCLES} per shape. Pass a larger spacing.`);
  for (const c of old) setCollider(land, edits, c.id, false);
  for (const p of places) {
    const cid = addCollider(land, edits, { x: r2(p.x), z: r2(p.z), r });
    const made = edits.addedColliders.find((c) => c.id === cid);
    made.kind = cur.cls;
    made.shape = id;
  }
  return { off: old.length, on: places.length, step: r2(step), r: r2(r) };
}

// ---- the kinds and the points a caller gives ---------------------------------------------------------

function kindOf(land, kind, cls) {
  const t = tableOf(land);
  if (kind === "road" || kind === "cover") {
    const c = cls ?? (kind === "road" ? "main" : "wheat");
    if (typeof c !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,30}$/.test(c)) throw new Error(`The ${kind} kind is a word like ${kind === "road" ? "main" : "wheat"}.`);
    return { group: kind, cls: c };
  }
  if (kind === "biome") {
    if (!t.names.biome.includes(cls)) throw new Error(`Biomes are: ${t.names.biome.join(", ") || "none on this land"}. Pass one as class.`);
    return { group: "biome", cls };
  }
  if (t.names.ground.includes(kind)) return { group: "ground", cls: kind };
  throw new Error(`Shapes are: ${t.names.ground.join(", ")}, biome, road or cover.`);
}

// Points as [[x, z], ...], each on the land: at least min and at most MAX_POINTS of them.
function pointList(land, raw, min) {
  if (!Array.isArray(raw) || raw.length < min || raw.length > MAX_POINTS) throw new Error(`A shape takes ${min} to ${MAX_POINTS} points as [[x, z], ...].`);
  return checkPoints(
    land,
    raw.map((p) => {
      if (!Array.isArray(p) || p.length !== 2 || !isNum(p[0]) || !isNum(p[1])) throw new Error("Each point is [x, z] in meters.");
      return { x: p[0], z: p[1] };
    }),
  );
}

function checkPoints(land, pts) {
  return pts.map((p) => {
    if (!inLand(land, p.x, p.z)) throw new Error(`The point ${fmt(p.x)}, ${fmt(p.z)} is not on the land.`);
    return { x: r2(p.x), z: r2(p.z) };
  });
}

const minOf = (cur) => (cur.closed ? 3 : 2);

// One line about a shape: points, size and where it is.
function describeShape(cur) {
  const area = cur.entry && !cur.edited && cur.entry.area !== undefined ? cur.entry.area : polyArea(cur.points);
  const size = cur.kind === "road" ? `${fmt(polyLength(cur.points, false))} m long, ${fmt(cur.width ?? 0)} m wide` : `${fmt(area)} m2`;
  return `${cur.kind}${cur.cls !== cur.kind ? ` ${cur.cls}` : ""}, ${cur.points.length} points, ${size}, ${fmtBounds(boundsOf(cur.points))}${cur.edited ? ", edited" : ""}`;
}

// ---- the actions --------------------------------------------------------------------------------------

function listText(land, edits, want) {
  const ids = [];
  const wanted = (x) => !want || x.kind === want;
  for (const e of tableOf(land).entries.values()) if (wanted(e) && !edits?.shapes?.[e.id]?.deleted) ids.push(e.id);
  for (const s of edits?.addedShapes || []) if (wanted(s)) ids.push(s.id);
  const lines = [`${ids.length} shape${ids.length === 1 ? "" : "s"}${want ? ` of kind ${want}` : ""}${ids.length > MAX_LIST ? `, the first ${MAX_LIST} here` : ""}.`];
  for (const id of ids.slice(0, MAX_LIST)) lines.push(`  ${id}: ${describeShape(nowOf(land, edits, id))}`);
  return lines.join("\n");
}

function getText(land, edits, raw) {
  const cur = needShape(land, edits, raw);
  const lines = [`${cur.id}: ${describeShape(cur)}.`, `Outline: [${cur.points.map((p) => `[${fmt(p.x)},${fmt(p.z)}]`).join(",")}]`];
  if (cur.group === "ground") {
    const circles = edgeCircles(land, edits, cur, cur.points);
    const ids = circles.slice(0, 30).map((c) => c.id);
    lines.push(`Edge collision circles along it: ${circles.length}${ids.length ? ` (${ids.join(", ")}${circles.length > 30 ? ", ..." : ""})` : ""}.`);
  }
  return lines.join("\n");
}

// Stores new points for a shape: a snapshot shape keeps its place in the patch (kind, class, bounds), a new one is changed in place.
function store(edits, cur, points) {
  if (cur.added) {
    edits.addedShapes.find((s) => s.id === cur.id).points = points;
    return;
  }
  if (!edits.shapes) edits.shapes = {};
  edits.shapes[cur.id] = { kind: cur.kind, class: cur.cls, bounds: cur.entry.bounds, ...(edits.shapes[cur.id] || {}), points };
}

function addShape(land, edits, { kind, class: cls, points, width }) {
  const k = kindOf(land, kind, cls);
  const pts = pointList(land, points, k.group === "road" ? 2 : 3);
  if (k.group === "road" && width !== undefined && !(isNum(width) && width >= 1 && width <= 60)) throw new Error('"width" is 1 to 60 meters.');
  if (k.group !== "road" && k.group !== "cover" && polyArea(pts) === 0) throw new Error("That outline encloses no area.");
  if (shapeCount(edits) >= MAX_SHAPES) throw new Error(`Edits can add at most ${MAX_SHAPES} shapes.`);
  const n = edits.nextShape ?? 1;
  edits.nextShape = n + 1;
  const idKind = k.group === "ground" ? k.cls : k.group;
  const s = { id: `${idKind}:new${n}`, kind: idKind, class: k.cls, points: pts };
  if (k.group === "road") s.width = width ?? 8;
  edits.addedShapes = [...(edits.addedShapes || []), s];
  return `Added ${s.id} with ${pts.length} points.`;
}

function deleteShape(land, edits, cur) {
  for (const c of edgeCircles(land, edits, cur, cur.points)) setCollider(land, edits, c.id, false);
  if (cur.added) {
    edits.addedShapes = edits.addedShapes.filter((s) => s.id !== cur.id);
  } else {
    if (!edits.shapes) edits.shapes = {};
    edits.shapes[cur.id] = { kind: cur.kind, class: cur.cls, bounds: cur.entry.bounds, deleted: true };
  }
  return `Deleted ${cur.id}.`;
}

function regenOptions(input) {
  const { spacing, radius } = input;
  if (spacing !== undefined && !(isNum(spacing) && spacing >= 0.5 && spacing <= 20)) throw new Error('"spacing" is 0.5 to 20 meters.');
  if (radius !== undefined && !(isNum(radius) && radius >= 0.05 && radius <= 10)) throw new Error('"radius" is 0.05 to 10 meters.');
  return { spacing, radius };
}

const regenText = (r) => `Collision circles: ${r.off} off, ${r.on} made along the edge (${r.r} m across, every ${r.step} m).`;

// Moves some or all points of a shape by an offset and/or scales them about their middle.
function movePoints(land, cur, input) {
  const sel = input.indexes ?? cur.points.map((_, i) => i);
  if (!Array.isArray(sel) || sel.some((i) => !Number.isInteger(i) || i < 0 || i >= cur.points.length)) throw new Error(`"indexes" are point numbers 0 to ${cur.points.length - 1}.`);
  if (!sel.length) throw new Error('"indexes" names no points.');
  if (input.offset === undefined && input.scale === undefined) throw new Error("Pass offset [dx, dz] or scale.");
  const pts = cur.points.map((p) => ({ ...p }));
  if (input.scale !== undefined) {
    if (!isNum(input.scale) || input.scale < 0.1 || input.scale > 10) throw new Error('"scale" is 0.1 to 10.');
    const mx = sel.reduce((s, i) => s + pts[i].x, 0) / sel.length;
    const mz = sel.reduce((s, i) => s + pts[i].z, 0) / sel.length;
    for (const i of sel) {
      pts[i].x = mx + (pts[i].x - mx) * input.scale;
      pts[i].z = mz + (pts[i].z - mz) * input.scale;
    }
  }
  if (input.offset !== undefined) {
    const o = input.offset;
    if (!Array.isArray(o) || o.length !== 2 || !isNum(o[0]) || !isNum(o[1])) throw new Error('"offset" is [dx, dz] in meters.');
    for (const i of sel) {
      pts[i].x += o[0];
      pts[i].z += o[1];
    }
  }
  return { points: checkPoints(land, pts), moved: sel.length };
}

/**
 * One 3d_shape action on the open land's edits, as text. The caller makes a write one named step (and a read needs none).
 */
export function shapeAction(land, edits, input) {
  const action = input?.action;
  if (!SHAPE_ACTIONS.includes(action)) throw new Error(`The actions are: ${SHAPE_ACTIONS.join(", ")}.`);
  if (action === "list") return listText(land, edits, input.kind === undefined ? null : word(input.kind, 20));
  if (action === "get") return getText(land, edits, input.shape);
  if (action === "add") return addShape(land, edits, input);
  const cur = needShape(land, edits, input.shape);
  const before = cur.points;
  const regen = input.regen === true;
  const after = (text) => (regen ? `${text} ${regenText(regenerate(land, edits, cur.id, before, regenOptions(input)))}` : text);
  if (action === "set_points") {
    store(edits, cur, pointList(land, input.points, minOf(cur)));
    return after(`Reshaped ${cur.id} to ${input.points.length} points.`);
  }
  if (action === "move_points") {
    const moved = movePoints(land, cur, input);
    store(edits, cur, moved.points);
    return after(`Moved ${moved.moved} of ${cur.id}'s ${cur.points.length} points.`);
  }
  if (action === "add_point") {
    const { index, point } = input;
    if (!Number.isInteger(index) || index < 0 || index > cur.points.length) throw new Error(`"index" is 0 to ${cur.points.length}: the new point becomes that number.`);
    const [p] = pointList(land, [point], 1);
    const pts = cur.points.map((q) => ({ ...q }));
    pts.splice(index, 0, p);
    if (pts.length > MAX_POINTS) throw new Error(`A shape takes at most ${MAX_POINTS} points.`);
    store(edits, cur, checkPoints(land, pts));
    return after(`Added point ${index} to ${cur.id}.`);
  }
  if (action === "delete_point") {
    const { index } = input;
    if (!Number.isInteger(index) || index < 0 || index >= cur.points.length) throw new Error(`"index" is 0 to ${cur.points.length - 1}.`);
    if (cur.points.length <= minOf(cur)) throw new Error(`${cur.id} needs at least ${minOf(cur)} points.`);
    store(edits, cur, cur.points.filter((_, i) => i !== index));
    return after(`Removed point ${index} of ${cur.id}.`);
  }
  if (action === "delete") return deleteShape(land, edits, cur);
  // regen_colliders: the same outline, its edge circles made again.
  return `${cur.id}: ${regenText(regenerate(land, edits, cur.id, cur.points, regenOptions(input)))}`;
}

/** The history step's name for one 3d_shape call. */
export function shapeLabel(input) {
  const id = word(input?.shape);
  switch (input?.action) {
    case "set_points":
      return `Reshape ${id}`;
    case "move_points":
      return `Move points of ${id}`;
    case "add_point":
      return `Add a point to ${id}`;
    case "delete_point":
      return `Remove a point of ${id}`;
    case "add":
      return `Add ${word(input.kind)} shape`;
    case "delete":
      return `Delete ${id}`;
    case "regen_colliders":
      return `Make collision circles of ${id} again`;
    default:
      return `Shape ${word(input?.action)}`;
  }
}

// ---- what the page, the pointer and the patch file read ----------------------------------------------

/** The road and cover shapes as they are now, with the land's own ids (what the page and the pointer use). */
export function vectorsNow(land, edits) {
  const out = { roads: [], cover: [] };
  const item = (id, now) => ({ id, kind: now.cls, ...(now.width !== undefined ? { width: now.width } : {}), points: now.points });
  for (const e of tableOf(land).vectors) {
    const now = nowOf(land, edits, e.id);
    if (now) out[e.kind === "road" ? "roads" : "cover"].push(item(e.base, now));
  }
  for (const s of edits?.addedShapes || []) {
    if (s.kind === "road" || s.kind === "cover") out[s.kind === "road" ? "roads" : "cover"].push(item(s.id, nowOf(land, edits, s.id)));
  }
  return out;
}

/** One road or cover as it is now, with road: true for a road, or null. */
export function vectorNow(land, edits, id) {
  const v = vectorsNow(land, edits);
  const road = v.roads.find((r) => r.id === id);
  if (road) return { ...road, road: true };
  const cover = v.cover.find((c) => c.id === id);
  return cover ? { ...cover, road: false } : null;
}

/** What the shapes change, as the page draws it, or null when none did. */
export function shapeChanges(land, edits) {
  if (!shapeCount(edits)) return null;
  const d = derived(land, edits);
  const out = {};
  if (d.runs.ground.length) out.ground = d.runs.ground;
  if (d.runs.biome.length) out.biome = d.runs.biome;
  const vector = Object.keys(edits.shapes || {}).some((id) => id.startsWith("road:") || id.startsWith("cover:")) || (edits.addedShapes || []).some((s) => s.kind === "road" || s.kind === "cover");
  if (vector) {
    const v = vectorsNow(land, edits);
    out.roads = v.roads;
    out.cover = v.cover;
  }
  return out;
}

/** The shape edits as patch operations, each naming its shape by id, kind, class and where it was. */
export function shapeOps(edits) {
  const ops = [];
  for (const [id, e] of Object.entries(edits?.shapes || {})) {
    const who = { target: "shape", id, kind: e.kind, class: e.class, bounds: e.bounds };
    if (e.deleted) ops.push({ op: "shape_delete", ...who });
    else ops.push({ op: "shape_set", ...who, points: e.points, ...(e.width !== undefined ? { width: e.width } : {}) });
  }
  for (const s of edits?.addedShapes || []) {
    ops.push({ op: "shape_add", target: "shape", id: s.id, kind: s.kind, class: s.class, points: s.points, ...(s.width !== undefined ? { width: s.width } : {}) });
  }
  return ops;
}

// Applies one shape operation from a patch file. False when it finds no place on this export.
function applyShapeOp(land, edits, op) {
  if (typeof op.id !== "string" || !ID.test(op.id) || typeof op.kind !== "string" || typeof op.class !== "string") return false;
  let k;
  try {
    k = kindOf(land, op.kind, op.class);
  } catch {
    return false;
  }
  const bounded = (pts) => Array.isArray(pts) && pts.length >= (k.group === "road" ? 2 : 3) && pts.length <= MAX_POINTS && pts.every((p) => isNum(p?.x) && isNum(p?.z) && inLand(land, p.x, p.z));
  if (op.op === "shape_add") {
    if (edits.addedShapes.some((s) => s.id === op.id) || edits.addedShapes.length >= MAX_SHAPES || !bounded(op.points)) return false;
    const s = { id: op.id, kind: k.group === "ground" ? k.cls : k.group, class: k.cls, points: op.points.map((p) => ({ x: p.x, z: p.z })) };
    if (k.group === "road") s.width = isNum(op.width) ? op.width : 8;
    edits.addedShapes.push(s);
    const n = /new(\d+)$/.exec(op.id);
    if (n) edits.nextShape = Math.max(edits.nextShape ?? 1, Number(n[1]) + 1);
    return true;
  }
  const e = tableOf(land).entries.get(op.id);
  if (!e || e.kind !== op.kind || e.cls !== op.class || !Array.isArray(op.bounds) || !e.bounds.every((v, i) => Math.abs(v - op.bounds[i]) < 1)) return false;
  if (op.op === "shape_delete") {
    edits.shapes[op.id] = { kind: e.kind, class: e.cls, bounds: e.bounds, deleted: true };
    return true;
  }
  if (op.op !== "shape_set" || !bounded(op.points)) return false;
  edits.shapes[op.id] = { kind: e.kind, class: e.cls, bounds: e.bounds, points: op.points.map((p) => ({ x: p.x, z: p.z })), ...(e.vector && isNum(op.width) ? { width: op.width } : {}) };
  return true;
}

/**
 * Reads one shape operation into the edits. Returns false when the operation is not a shape one. A shape one that finds
 * no shape on this export is kept aside (unmatched) and still counts as read.
 */
export function shapeFromOp(land, edits, op) {
  if (typeof op?.op !== "string" || !op.op.startsWith("shape_")) return false;
  if (!edits.shapes) edits.shapes = {};
  if (!edits.addedShapes) edits.addedShapes = [];
  if (!applyShapeOp(land, edits, op)) edits.unmatched.push(op);
  return true;
}
