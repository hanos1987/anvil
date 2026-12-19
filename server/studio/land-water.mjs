// Anvil: 3D mode's water on the open land, and the ground it sits on (Studio only; the game is not changed). The water layer is one
// flat plane at one level for the whole land, so it only shows where the ground dips below it. The level is the plains' median
// height less 0.3 m, unless the owner or the PM sets one. "sink" lowers the ground of the water cells to well under the level, with a
// short slope up the banks, so the lake and the river read as holes. Terrain edits (3d_terrain) are height changes by hand.
// Both are sparse height changes in edits.terrain, in whole centimetres per height point: sink is worked out from the snapshot
// again whenever the water changes; edit is kept as it was made. liveLand() gives the land with them applied, and every
// height read on the land goes through it.
import fs from "node:fs";
import path from "node:path";

const DEFAULT_DEPTH = 1.75;
const DEPTH = [1.5, 2];
const LEVEL = [-200, 500];
const BLEND_M = 6; // the bank slope, from the water's edge up to the ground it was
const MAX_POINTS = 250000; // height points one terrain edit may touch
const MAX_PAIRS = 1000000; // entries of one edits.terrain list read from the patch
const MAX_STEP_CM = 5000; // one terrain edit moves a point by at most 50 m
const MAX_CELLS = 250000; // cells of a depth or height map
const MAX_FILE = 8 * 1024 * 1024; // a values_file
const OFF_PLAINS = ["water", "cliff", "building"];

const isNum = (n) => typeof n === "number" && Number.isFinite(n);
const r2 = (n) => Math.round(n * 100) / 100;
const count = (o) => Object.keys(o || {}).length;
const clampCm = (v) => Math.max(-32768, Math.min(32767, v));
// The snapshot's heights (liveLand keeps them as baseHeights once it has applied edits).
const base = (land) => land.baseHeights ?? land.heights;

/** The height in metres at (x, z) from a heights buffer of the land (bilinear, clamped to the land). */
export function heightIn(land, buf, x, z) {
  const { step, n } = land.d.heights;
  const fx = Math.max(0, Math.min(n - 1, (x - land.d.origin.x) / step));
  const fz = Math.max(0, Math.min(n - 1, (z - land.d.origin.z) / step));
  const ix = Math.min(n - 2, Math.floor(fx));
  const iz = Math.min(n - 2, Math.floor(fz));
  const at = (i, j) => buf.readInt16LE((j * n + i) * 2) / 100;
  const u = fx - ix;
  const v = fz - iz;
  return (at(ix, iz) * (1 - u) + at(ix + 1, iz) * u) * (1 - v) + (at(ix, iz + 1) * (1 - u) + at(ix + 1, iz + 1) * u) * v;
}

/** The index of the height point nearest (x, z), as j * n + i. */
export function sampleIndex(land, x, z) {
  const { step, n } = land.d.heights;
  const i = Math.max(0, Math.min(n - 1, Math.round((x - land.d.origin.x) / step)));
  const j = Math.max(0, Math.min(n - 1, Math.round((z - land.d.origin.z) / step)));
  return j * n + i;
}

// The ground cell (of the ground raster) under each height point: the cell whose corner it is.
const cellOfSample = (land, i) => Math.min(land.d.ground.cols - 1, Math.floor((i * land.d.heights.step) / land.d.ground.cellM));

const plains = new WeakMap(); // per snapshot: { median, level }

/** The plains' median height (metres) over the ground cells that are not water, cliff or building, and the level under it. */
export function measuredLevel(land) {
  const key = land.d;
  if (!plains.has(key)) {
    const { cols, cellM, classes } = land.d.ground;
    const h = base(land);
    const heights = [];
    for (let row = 0; row < cols; row++) {
      for (let col = 0; col < cols; col++) {
        if (OFF_PLAINS.includes(classes[land.cells[row * cols + col]])) continue;
        heights.push(heightIn(land, h, land.d.origin.x + (col + 0.5) * cellM, land.d.origin.z + (row + 0.5) * cellM));
      }
    }
    heights.sort((a, b) => a - b);
    const mid = heights.length >> 1;
    const median = heights.length ? (heights.length % 2 ? heights[mid] : (heights[mid - 1] + heights[mid]) / 2) : 0;
    plains.set(key, { median: Math.round(median * 1000) / 1000, level: Math.round(((median - 0.3) / 0.05) * 0.05 * 100) / 100 });
  }
  return plains.get(key);
}

/**
 * The height changes that sink the water: every point on a water cell goes to level - depth, and points on the bank within
 * BLEND_M of the water slope up from there to the ground they were. Returns { [index]: centimetres to add }.
 */
export function sinkCells(land, level, depth) {
  const { n, step } = land.d.heights;
  const { cols, cellM, classes } = land.d.ground;
  const h = base(land);
  const water = new Uint8Array(cols * cols);
  for (let k = 0; k < cols * cols; k++) water[k] = classes[land.cells[k]] === "water" ? 1 : 0;
  // Distance to the nearest water cell, in chamfer units (3 across a cell, 4 on a diagonal).
  const far = 1e9;
  const dist = new Float64Array(cols * cols).fill(far);
  for (let k = 0; k < cols * cols; k++) if (water[k]) dist[k] = 0;
  for (let row = 0; row < cols; row++) {
    for (let col = 0; col < cols; col++) {
      const k = row * cols + col;
      let d = dist[k];
      if (col > 0) d = Math.min(d, dist[k - 1] + 3);
      if (row > 0) {
        d = Math.min(d, dist[k - cols] + 3);
        if (col > 0) d = Math.min(d, dist[k - cols - 1] + 4);
        if (col < cols - 1) d = Math.min(d, dist[k - cols + 1] + 4);
      }
      dist[k] = d;
    }
  }
  for (let row = cols - 1; row >= 0; row--) {
    for (let col = cols - 1; col >= 0; col--) {
      const k = row * cols + col;
      let d = dist[k];
      if (col < cols - 1) d = Math.min(d, dist[k + 1] + 3);
      if (row < cols - 1) {
        d = Math.min(d, dist[k + cols] + 3);
        if (col < cols - 1) d = Math.min(d, dist[k + cols + 1] + 4);
        if (col > 0) d = Math.min(d, dist[k + cols - 1] + 4);
      }
      dist[k] = d;
    }
  }
  const bottom = Math.round((level - depth) * 100);
  const out = {};
  for (let j = 0; j < n; j++) {
    const row = cellOfSample(land, j);
    for (let i = 0; i < n; i++) {
      const k = row * cols + cellOfSample(land, i);
      const m = (dist[k] / 3) * cellM;
      if (m > BLEND_M) continue;
      const idx = j * n + i;
      const hc = h.readInt16LE(idx * 2);
      const target = water[k] ? bottom : Math.round(bottom + (hc - bottom) * (m / BLEND_M));
      const next = Math.min(hc, target);
      if (next !== hc) out[idx] = next - hc;
    }
  }
  return out;
}

/** The water as the patch has it: level (set or measured), on, sink and depth. */
function waterOf(land, edits) {
  const w = edits?.water || {};
  const m = measuredLevel(land);
  return { ...w, level: isNum(w.level) ? w.level : m.level, set: isNum(w.level), measured: m.level, median: m.median, depth: isNum(w.depth) ? w.depth : DEFAULT_DEPTH };
}

/** Works the sink out again from the snapshot, for the water as it now is in edits. Drops the terrain when nothing is changed. */
export function applySink(land, edits) {
  const w = waterOf(land, edits);
  const sink = w.sink ? sinkCells(land, w.level, w.depth) : {};
  const edit = edits.terrain?.edit || {};
  if (!count(sink) && !count(edit)) delete edits.terrain;
  else edits.terrain = { sink, edit };
}

const lived = new WeakMap(); // terrain object -> { from, base, land }

/**
 * The land with the terrain edits applied to its heights (and the snapshot's kept as baseHeights). Built from the snapshot each
 * time, so it is right whatever land it is given.
 */
export function liveLand(land, edits) {
  const b = base(land);
  const t = edits?.terrain;
  if (!t || !(count(t.sink) || count(t.edit))) return b === land.heights ? land : { ...land, heights: b, baseHeights: undefined };
  const had = lived.get(t);
  if (had && had.from === land.d && had.base === b) return had.land;
  const heights = Buffer.from(b);
  for (const map of [t.sink, t.edit]) {
    for (const [idx, d] of Object.entries(map || {})) heights.writeInt16LE(clampCm(heights.readInt16LE(Number(idx) * 2) + d), Number(idx) * 2);
  }
  const out = { ...land, heights, baseHeights: b };
  lived.set(t, { from: land.d, base: b, land: out });
  return out;
}

/** The terrain changes as [index, centimetres] pairs, both kinds together, for the page. */
export function terrainPairs(edits) {
  const t = edits?.terrain;
  if (!t) return [];
  const sum = new Map();
  for (const map of [t.sink, t.edit]) for (const [idx, d] of Object.entries(map || {})) sum.set(Number(idx), (sum.get(Number(idx)) || 0) + d);
  return [...sum].filter(([, d]) => d !== 0).sort((a, b) => a[0] - b[0]);
}

/** The ground at (x, z) as the snapshot has it, before any terrain edit. */
export function groundBase(land, x, z) {
  return heightIn(land, base(land), x, z);
}

/** Whether the height point at index was lowered by the sink. */
export function isSunk(edits, idx) {
  return !!edits?.terrain?.sink?.[idx];
}

/** The water as the PM and the page read it. */
export function waterInfo(land, edits) {
  const w = waterOf(land, edits);
  return {
    level: w.level, set: w.set, measured: w.measured, median: w.median, on: !!w.on,
    sink: !!w.sink, depth: w.depth, sunk: count(edits?.terrain?.sink), edited: count(edits?.terrain?.edit),
  };
}

/** Water cells in the ground raster (the ones the sink lowers). */
export function waterCells(land) {
  const { classes } = land.d.ground;
  let n = 0;
  for (const c of land.cells) if (classes[c] === "water") n++;
  return n;
}

// ---- the patch ----

/** Water and terrain as patch operations (one each, when there is something to say). */
export function waterOps(edits) {
  const ops = [];
  if (edits.water) ops.push({ op: "water", ...edits.water });
  const t = edits.terrain;
  if (t && (count(t.sink) || count(t.edit))) ops.push({ op: "terrain", sink: packPairs(entries(t.sink)), edit: packPairs(entries(t.edit)) });
  return ops;
}

/** Reads a water or terrain operation into edits. True when op was one of them. */
export function readWaterOp(land, edits, op) {
  if (op?.op === "water") {
    const w = {};
    if (isNum(op.level) && op.level >= LEVEL[0] && op.level <= LEVEL[1]) w.level = r2(op.level);
    if (typeof op.on === "boolean") w.on = op.on;
    if (typeof op.sink === "boolean") w.sink = op.sink;
    if (isNum(op.depth) && op.depth >= DEPTH[0] && op.depth <= DEPTH[1]) w.depth = r2(op.depth);
    edits.water = w;
    return true;
  }
  if (op?.op === "terrain") {
    const max = land.d.heights.n * land.d.heights.n;
    const pairs = (list) => {
      const out = {};
      const got = typeof list === "string" ? unpackPairs(list) : Array.isArray(list) ? list.slice(0, MAX_PAIRS) : [];
      for (const p of got) {
        if (Array.isArray(p) && Number.isInteger(p[0]) && p[0] >= 0 && p[0] < max && Number.isInteger(p[1]) && Math.abs(p[1]) <= MAX_STEP_CM * 4) out[p[0]] = p[1];
      }
      return out;
    };
    const sink = pairs(op.sink);
    const edit = pairs(op.edit);
    if (count(sink) || count(edit)) edits.terrain = { sink, edit };
    return true;
  }
  return false;
}

// ---- the 3d_water and 3d_terrain edits ----

/** The water's level, sink and depth, as the command sets them (the caller checked the numbers). */
export function setWater(land, edits, { level, on, reset, sink, depth }) {
  const w = { ...(edits.water || {}) };
  if (reset) delete w.level;
  if (level !== undefined) w.level = r2(level);
  if (on !== undefined) w.on = !!on;
  if (sink !== undefined) w.sink = !!sink;
  if (depth !== undefined) w.depth = r2(depth);
  edits.water = w;
  applySink(land, edits);
}

/** Props standing on sunk ground, by id (the nearest height point is sunk). */
export function sunkPropIds(land, edits, props) {
  return props.filter((p) => isSunk(edits, sampleIndex(land, p.x, p.z))).map((p) => p.id);
}

const shape = (area) => {
  if (!area || typeof area !== "object") throw new Error('"area" is {x, z, w, h} or {x, z, radius} in meters.');
  const { x, z, w, h, radius } = area;
  if (!isNum(x) || !isNum(z)) throw new Error('"area" needs x and z in meters.');
  if (radius !== undefined) {
    if (!isNum(radius) || radius <= 0 || radius > 500) throw new Error('"area" radius is between 0 and 500 meters.');
    return { x0: x - radius, z0: z - radius, x1: x + radius, z1: z + radius, out: (px, pz) => Math.max(0, Math.hypot(px - x, pz - z) - radius) };
  }
  if (!isNum(w) || !isNum(h) || w <= 0 || h <= 0 || w > 1000 || h > 1000) throw new Error('"area" w and h are between 0 and 1000 meters.');
  return { x0: x, z0: z, x1: x + w, z1: z + h, out: (px, pz) => Math.hypot(Math.max(x - px, 0, px - (x + w)), Math.max(z - pz, 0, pz - (z + h))) };
};

/** Raises, lowers, sets or smooths the ground in an area, as one step's changes. Returns a line for the PM. */
export function editTerrain(land, edits, { action, amount, area, falloff }) {
  if (!["raise", "lower", "set", "smooth"].includes(action)) throw new Error('"action" is raise, lower, set or smooth.');
  if (!isNum(amount)) throw new Error('"amount" is a number: meters for raise, lower and set, 0 to 1 for smooth.');
  if (action === "smooth" ? amount <= 0 || amount > 1 : action === "set" ? amount < -200 || amount > 300 : amount <= 0 || amount > 50) {
    throw new Error(action === "smooth" ? '"amount" for smooth is 0 to 1 (how far to the average).' : action === "set" ? '"amount" for set is -200 to 300 meters above sea level.' : '"amount" for raise or lower is 0 to 50 meters.');
  }
  const fall = falloff === undefined ? 6 : falloff;
  if (!isNum(fall) || fall < 0 || fall > 200) throw new Error('"falloff" is between 0 and 200 meters.');
  const s = shape(area);
  const { n, step } = land.d.heights;
  const { x0, z0, x1, z1 } = s;
  const i0 = Math.max(0, Math.floor((x0 - fall - land.d.origin.x) / step));
  const i1 = Math.min(n - 1, Math.ceil((x1 + fall - land.d.origin.x) / step));
  const j0 = Math.max(0, Math.floor((z0 - fall - land.d.origin.z) / step));
  const j1 = Math.min(n - 1, Math.ceil((z1 + fall - land.d.origin.z) / step));
  if (i1 < i0 || j1 < j0) throw new Error("That area is not on the land.");
  if ((i1 - i0 + 1) * (j1 - j0 + 1) > MAX_POINTS) throw new Error(`That area has more than ${MAX_POINTS} height points; make it smaller.`);
  const h = land.heights;
  const at = (i, j) => h.readInt16LE((j * n + i) * 2);
  const changes = [];
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const x = land.d.origin.x + i * step;
      const z = land.d.origin.z + j * step;
      const out = s.out(x, z);
      const w = out <= 0 ? 1 : fall > 0 && out < fall ? 1 - out / fall : 0;
      if (w <= 0) continue;
      const hc = at(i, j);
      let delta;
      if (action === "raise") delta = amount * 100 * w;
      else if (action === "lower") delta = -amount * 100 * w;
      else if (action === "set") delta = (amount * 100 - hc) * w;
      else {
        let sum = 0;
        let c = 0;
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
          const ii = Math.max(0, Math.min(n - 1, i + di));
          const jj = Math.max(0, Math.min(n - 1, j + dj));
          sum += at(ii, jj);
          c++;
        }
        delta = (sum / c - hc) * amount * w;
      }
      delta = Math.max(-MAX_STEP_CM, Math.min(MAX_STEP_CM, Math.round(delta)));
      const next = clampCm(hc + delta) - hc;
      if (next) changes.push([j * n + i, next, hc]);
    }
  }
  return commitTerrain(edits, changes, "Props standing there were not moved.");
}

/** The water as one line or two for the PM. */
export function waterText(land, edits, props) {
  const w = waterInfo(land, edits);
  const level = `Water level ${w.level} m (${w.set ? "set" : "measured"}; the plains' median is ${w.median} m, so measured is ${w.measured} m). Water cells in the ground: ${waterCells(land)}.`;
  const edited = w.edited ? ` Ground changed by hand at ${w.edited} height points.` : "";
  if (!w.sink) return `${level} Sink off, so the water cells keep their ground.${edited}`;
  const under = sunkPropIds(land, edits, props).length;
  return `${level} Sink on: depth ${w.depth} m, ${w.sunk} height points lowered; ${under} props stand on sunk ground.${edited}`;
}

// ---- compact patch storage and the cell map (Part 5c) ----

/** [index, centimetres] pairs, sorted by index, as base64 of a varint index gap and an int16 each: compact in edits.json. */
export function packPairs(pairs) {
  const out = [];
  let prev = 0;
  for (const [idx, d] of pairs) {
    let gap = idx - prev;
    prev = idx;
    while (gap >= 128) {
      out.push((gap & 127) | 128);
      gap >>>= 7;
    }
    out.push(gap);
    const b = Buffer.alloc(2);
    b.writeInt16LE(d);
    out.push(b[0], b[1]);
  }
  return Buffer.from(out).toString("base64");
}

/** The pairs packPairs wrote. Anything not understood is dropped. */
export function unpackPairs(text) {
  const b = Buffer.from(typeof text === "string" ? text : "", "base64");
  const out = [];
  let at = 0;
  let idx = 0;
  while (at < b.length) {
    let gap = 0;
    let shift = 0;
    let byte;
    do {
      if (at >= b.length || shift > 28) return out;
      byte = b[at++];
      gap += (byte & 127) * 2 ** shift;
      shift += 7;
    } while (byte & 128);
    if (at + 2 > b.length) break;
    idx += gap;
    out.push([idx, b.readInt16LE(at)]);
    at += 2;
  }
  return out;
}

const entries = (map) => Object.entries(map || {}).map(([i, d]) => [Number(i), d]).sort((a, b) => a[0] - b[0]);

/** The water level in metres now (set, or measured). */
export function levelOf(land, edits) {
  return waterOf(land, edits).level;
}

/** Writes the changes [index, delta, height] into edit, drops what is zero, and says what was done. */
function commitTerrain(edits, changes, tail) {
  edits.terrain = edits.terrain || { sink: {}, edit: {} };
  let low = Infinity;
  let high = -Infinity;
  for (const [idx, d, hc] of changes) {
    const total = (edits.terrain.edit[idx] || 0) + d;
    if (total) edits.terrain.edit[idx] = total;
    else delete edits.terrain.edit[idx];
    low = Math.min(low, hc + d);
    high = Math.max(high, hc + d);
  }
  if (!count(edits.terrain.sink) && !count(edits.terrain.edit)) delete edits.terrain;
  if (!changes.length) return "No height point changed in that area.";
  return `${changes.length} height points changed, now ${r2(low / 100)} to ${r2(high / 100)} m. ${tail}`;
}

/** A cells file the PM named, read only from inside the land's folder (folder: the land's own folder). */
export function readCellsFile(folder, file) {
  if (typeof file !== "string" || !file || file.length > 300) throw new Error('"values_file" is a file name inside the land\'s folder.');
  const root = fs.realpathSync(folder);
  let full;
  try {
    full = fs.realpathSync(path.resolve(root, file));
  } catch {
    throw new Error(`There is no ${file} in the land's folder.`);
  }
  const st = fs.statSync(full);
  if (!full.startsWith(root + path.sep) || !st.isFile()) throw new Error("values_file must be a file inside the land's folder.");
  if (st.size > MAX_FILE) throw new Error("values_file is too big (8 MB at most).");
  try {
    return JSON.parse(fs.readFileSync(full, "utf8"));
  } catch {
    throw new Error("values_file is not JSON.");
  }
}

/**
 * The ground from a cell map: cells of cellM over (x0, z0), cols by rows, each a depth (metres below the water level; 0 or
 * less is at or above it) or a height (metres). Null cells are skipped. Each height point takes the bilinear value of the cells
 * around it, and the change fades out over falloff meters past the map's edge.
 */
export function editCells(land, edits, { x0, z0, cols, rows, cellM, mode, values, falloff }) {
  const { n, step } = land.d.heights;
  const cm = cellM === undefined ? step : cellM;
  if (!isNum(x0) || !isNum(z0)) throw new Error('"cells" needs x0 and z0 in meters.');
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols * rows > MAX_CELLS) throw new Error(`"cells" has cols and rows, and at most ${MAX_CELLS} cells.`);
  if (!isNum(cm) || cm <= 0 || cm > 100) throw new Error('"cellM" is between 0 and 100 meters.');
  if (mode !== "depth" && mode !== "height") throw new Error('"cells" mode is depth or height.');
  const flat = Array.isArray(values) && values.length && Array.isArray(values[0]) ? values.flat() : values;
  if (!Array.isArray(flat) || flat.length !== cols * rows) throw new Error(`"values" has ${cols * rows} entries (${cols} by ${rows}), row by row.`);
  if (!flat.every((v) => v === null || (isNum(v) && Math.abs(v) <= 2000))) throw new Error('"values" are numbers in meters (or null to skip a cell).');
  const fall = falloff === undefined ? 6 : falloff;
  if (!isNum(fall) || fall < 0 || fall > 200) throw new Error('"falloff" is between 0 and 200 meters.');
  const level = levelOf(land, edits);
  const X1 = x0 + cols * cm;
  const Z1 = z0 + rows * cm;
  const i0 = Math.max(0, Math.floor((x0 - fall - land.d.origin.x) / step));
  const i1 = Math.min(n - 1, Math.ceil((X1 + fall - land.d.origin.x) / step));
  const j0 = Math.max(0, Math.floor((z0 - fall - land.d.origin.z) / step));
  const j1 = Math.min(n - 1, Math.ceil((Z1 + fall - land.d.origin.z) / step));
  if (i1 < i0 || j1 < j0) throw new Error("That area is not on the land.");
  if ((i1 - i0 + 1) * (j1 - j0 + 1) > MAX_POINTS) throw new Error(`That area has more than ${MAX_POINTS} height points; make the cells cover less.`);
  // The value at (x, z) inside the map: the valid cells around it, weighted bilinearly.
  const sample = (x, z) => {
    const fx = (x - x0) / cm - 0.5;
    const fz = (z - z0) / cm - 0.5;
    const c0 = Math.floor(fx);
    const r0 = Math.floor(fz);
    const u = fx - c0;
    const v = fz - r0;
    let sw = 0;
    let s = 0;
    for (let dr = 0; dr <= 1; dr++) {
      for (let dc = 0; dc <= 1; dc++) {
        const c = Math.max(0, Math.min(cols - 1, c0 + dc));
        const r = Math.max(0, Math.min(rows - 1, r0 + dr));
        const val = flat[r * cols + c];
        if (val === null) continue;
        const w = (dc ? u : 1 - u) * (dr ? v : 1 - v);
        sw += w;
        s += w * val;
      }
    }
    return sw > 0 ? s / sw : null;
  };
  const h = land.heights;
  const changes = [];
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const x = land.d.origin.x + i * step;
      const z = land.d.origin.z + j * step;
      const cx = Math.max(x0, Math.min(X1, x));
      const cz = Math.max(z0, Math.min(Z1, z));
      const out = Math.hypot(cx - x, cz - z);
      const w = out <= 0 ? 1 : fall > 0 && out < fall ? 1 - out / fall : 0;
      if (w <= 0) continue;
      const val = sample(cx, cz);
      if (val === null) continue;
      const hc = h.readInt16LE((j * n + i) * 2);
      const target = mode === "depth" ? level - val : val;
      const d = Math.round(w * (target * 100 - hc));
      const next = clampCm(hc + d) - hc;
      if (next) changes.push([j * n + i, next, hc]);
    }
  }
  return commitTerrain(edits, changes, "Props standing there were not moved.");
}
