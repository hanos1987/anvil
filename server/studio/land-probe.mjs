// What the PM reads of the open land without a browser: 3d_probe (a point, a line or a small area, as text) and the data
// pictures of 3d_look (height, depth, classes). The pictures are drawn here, top-down with north up, as PNGs, so they show the
// ground under opaque water (a carved sandbar or channel) whatever the viewport draws. Both read the land with its live edits
// (land-water.mjs liveLand), the same as the other PM tools; the water plane and the painted art are not drawn.
import zlib from "node:zlib";
import * as landmod from "./land.mjs";
import * as landwater from "./land-water.mjs";
import * as landshapes from "./land-shapes.mjs";
import * as landmarkers from "./land-markers.mjs";

export const LOOK_MODES = ["normal", "height", "depth", "classes"];
const DATA_MODES = LOOK_MODES.slice(1);
const PROBE_LINE = 200; // most samples along a line
const PROBE_GRID = 25; // cells across an area's grid
const PROBE_RADIUS = 40; // most metres an area reaches from its centre
const NEAR = 2; // metres around a point for props and collision circles
const LIST = 20; // most props or circles named in one answer
const CONTOUR = 0.5; // metres between contour lines; every COARSE of them is drawn thicker (2.5 m)
const COARSE = 5;
const PICTURE = [256, 1024]; // the picture's side in pixels, least and most
const PROFILE = " .:-=+*#"; // a line's profile, low to high
const BLACK = [0, 0, 0];
const WHITE = [255, 255, 255];
const INK = [30, 30, 30];
const MAGENTA = [255, 0, 255];
const OFF = [24, 24, 24]; // off the land
const GREY = [236, 236, 236];

const isNum = (n) => typeof n === "number" && Number.isFinite(n);
const r2 = (n) => Math.round(n * 100) / 100;
const m2 = (n) => r2(n).toFixed(2);
const coord = (x, z) => `${r2(x)}, ${r2(z)}`;

// The ground cell (of the ground raster) holding (x, z), or -1 off the land.
function cellOf(land, x, z) {
  const { cellM, cols } = land.d.ground;
  const col = Math.floor((x - land.d.origin.x) / cellM);
  const row = Math.floor((z - land.d.origin.z) / cellM);
  return col < 0 || row < 0 || col >= cols || row >= cols ? -1 : row * cols + col;
}

// The ground class name of a cell, as the shapes leave it.
const classOf = (land, ground, ci) => land.d.ground.classes[ground[ci]] ?? "unknown";

// Metres under the water level for a ground height (minus is above it).
const depthOf = (water, h) => water.level - h;

const depthWords = (dep) => (dep > 0 ? `${m2(dep)} m under the water` : `${m2(-dep)} m above the water`);

// Distance from (x, z) to the segment a-b.
function segDist(x, z, a, b) {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len = dx * dx + dz * dz;
  const t = len ? Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / len)) : 0;
  return Math.hypot(x - (a.x + dx * t), z - (a.z + dz * t));
}

// Whether (x, z) is inside the closed outline (ray casting).
function inside(points, x, z) {
  let hit = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i];
    const b = points[j];
    if (a.z > z !== b.z > z && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) hit = !hit;
  }
  return hit;
}

// The roads and cover shapes over (x, z), by their land ids: a road covers half its width either side of its line.
function vectorsAt(land, edits, x, z) {
  const v = landshapes.vectorsNow(land, edits);
  const out = [];
  for (const r of v.roads) {
    let d = Infinity;
    for (let i = 0; i + 1 < r.points.length; i++) d = Math.min(d, segDist(x, z, r.points[i], r.points[i + 1]));
    if (d <= (r.width ?? 0) / 2) out.push(`${r.id} (road, ${r.kind})`);
  }
  for (const c of v.cover) if (c.points.length > 2 && inside(c.points, x, z)) out.push(`${c.id} (cover, ${c.kind})`);
  return out;
}

// A letter per class: its first letter if free, else the next free letter of its name, else any free letter.
function letterMap(names) {
  const used = new Set();
  const out = {};
  for (const name of names) {
    const letters = [...name].map((c) => c.toUpperCase()).filter((c) => /[A-Z]/.test(c));
    const pick = letters.find((c) => !used.has(c)) ?? [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].find((c) => !used.has(c)) ?? "?";
    used.add(pick);
    out[name] = pick;
  }
  return out;
}

// Up to LIST items as text, with a count of the rest.
function listed(items, show) {
  if (!items.length) return "none";
  const head = items.slice(0, LIST).map(show).join("; ");
  return items.length > LIST ? `${head}; and ${items.length - LIST} more` : head;
}

const circleWords = (c) => `${c.id} ${c.src}${c.kind ? ` ${c.kind}` : ""} r ${m2(c.r)}${c.on === false ? " (off)" : ""}`;

function pointText(land, edits, water, x, z) {
  const ci = cellOf(land, x, z);
  if (ci < 0) return `Point ${coord(x, z)} is off the land.`;
  const ground = landshapes.groundCells(land, edits);
  const h = landmod.heightAt(land, x, z);
  const biome = landmod.biomeAt(land, x, z, edits);
  const lines = [
    `Point ${coord(x, z)}: ground ${m2(h)} m, water level ${m2(water.level)} m (${water.set ? "set" : "measured"}), ${depthWords(depthOf(water, h))}.`,
    `Ground: ${classOf(land, ground, ci)}${biome ? `, biome ${biome}` : ""}.`,
  ];
  const over = vectorsAt(land, edits, x, z);
  lines.push(`Roads and cover over it: ${over.length ? over.join(", ") : "none"}. Ground regions (water:3, woods:0 and the like) are in 3d_shape list.`);
  const near = landmod.near(land, edits, x, z, NEAR);
  lines.push(`Props within ${NEAR} m: ${listed(near.props, (p) => `${p.id} ${p.name} at ${coord(p.x, p.z)}`)}.`);
  lines.push(`Collision circles within ${NEAR} m: ${listed(near.colliders, circleWords)}.`);
  const marks = landmarkers.markerList(land, edits);
  if (marks.length) lines.push(`Gameplay markers here (within 3 m, or inside their zone or radius): ${listed(landmarkers.markersNear(marks, x, z, 3), (m) => `m:${m.id} ${m.category} "${m.label}"`)}.`);
  return lines.join("\n");
}

function lineText(land, edits, water, a, b, step) {
  const ground = landshapes.groundCells(land, edits);
  const len = Math.hypot(b.x - a.x, b.z - a.z);
  const n = Math.max(2, Math.min(PROBE_LINE, Math.floor(len / step) + 1));
  const eff = len / (n - 1);
  const samples = [];
  const rows = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const x = a.x + (b.x - a.x) * t;
    const z = a.z + (b.z - a.z) * t;
    const where = `${(t * len).toFixed(1).padStart(7)} m  ${String(r2(x)).padStart(9)} ${String(r2(z)).padStart(9)}`;
    const ci = cellOf(land, x, z);
    if (ci < 0) {
      samples.push(null);
      rows.push(`${where}  off the land`);
      continue;
    }
    const h = landmod.heightAt(land, x, z);
    const dep = depthOf(water, h);
    samples.push({ h, dep });
    rows.push(`${where}  ${m2(h).padStart(7)}  ${m2(dep).padStart(6)}  ${classOf(land, ground, ci)}`);
  }
  const on = samples.filter(Boolean);
  const lo = on.length ? Math.min(...on.map((s) => s.h)) : 0;
  const hi = on.length ? Math.max(...on.map((s) => s.h)) : 0;
  const width = Math.min(n, 80);
  let profile = "";
  for (let k = 0; k < width; k++) {
    const s = samples[Math.round((k * (n - 1)) / (width - 1))];
    profile += !s ? "?" : s.dep > 0.4 ? "~" : s.dep > 0 ? "," : PROFILE[Math.round(((s.h - lo) / (hi - lo || 1)) * (PROFILE.length - 1))];
  }
  const note = eff > step + 1e-9 ? ` (the step is ${r2(eff)} m to keep ${PROBE_LINE} samples)` : "";
  return [
    `Line from ${coord(a.x, a.z)} to ${coord(b.x, b.z)}, ${len.toFixed(1)} m: ${n} samples, ${r2(eff)} m apart${note}.`,
    "   dist          x         z    height   depth  class   (depth is metres under the water level; minus is above it)",
    ...rows,
    `Profile, low to high (${m2(lo)} to ${m2(hi)} m): ${profile}`,
    "Key: the ramp is the height, ',' = under the water up to 0.4 m, '~' = deeper, '?' = off the land.",
  ].join("\n");
}

function areaText(land, edits, water, c, radius, step) {
  const ground = landshapes.groundCells(land, edits);
  const side = Math.max(2, Math.min(PROBE_GRID, Math.floor((2 * radius) / step) + 1));
  const sp = (2 * radius) / (side - 1);
  const cells = [];
  for (let j = 0; j < side; j++) {
    const row = [];
    for (let i = 0; i < side; i++) {
      const x = c.x - radius + i * sp;
      const z = c.z - radius + j * sp;
      const ci = cellOf(land, x, z);
      if (ci < 0) row.push(null);
      else {
        const h = landmod.heightAt(land, x, z);
        row.push({ h, dep: depthOf(water, h), cls: classOf(land, ground, ci) });
      }
    }
    cells.push(row);
  }
  const names = [...new Set(cells.flat().filter(Boolean).map((s) => s.cls))];
  const letter = letterMap(names);
  const grid = (token) => cells.map((row, j) => `z ${String(r2(c.z - radius + j * sp)).padStart(8)}  ${row.map((s) => (s ? token(s) : "   off")).join(" ")}`);
  return [
    `Area centred on ${coord(c.x, c.z)}, radius ${r2(radius)} m: ${side} x ${side} samples, ${r2(sp)} m apart. Columns run east (x ${r2(c.x - radius)} to ${r2(c.x + radius)}), rows south, north is up.`,
    "Heights in decimetres above sea level, then the ground letter:",
    ...grid((s) => `${String(Math.round(s.h * 10)).padStart(5)}${letter[s.cls]}`),
    "Depth under the water level in centimetres (0 = on or above it):",
    ...grid((s) => String(Math.max(0, Math.round(s.dep * 100))).padStart(6)),
    `Letters: ${names.map((n) => `${letter[n]} ${n}`).join(", ") || "none"}.`,
  ].join("\n");
}

/**
 * 3d_probe: the text for a point (x, z), a line (x, z to x2, z2) or a square around x, z (radius). The land's edits are on.
 * Bounded: a line has at most 200 samples, an area at most 25 by 25, and an area reaches 40 m at most.
 */
export function probeText(land, edits, input = {}) {
  const { x, z, x2, z2, radius, step = 2 } = input;
  if (!isNum(x) || !isNum(z)) throw new Error('"x" and "z" are meters on the open land.');
  const line = x2 !== undefined || z2 !== undefined;
  if (line && !(isNum(x2) && isNum(z2))) throw new Error('A line needs "x2" and "z2", in meters.');
  if (line && radius !== undefined) throw new Error("Pass a line (x2, z2) or a radius, not both.");
  if (!(isNum(step) && step >= 0.5 && step <= 100)) throw new Error('"step" is 0.5 to 100 meters.');
  if (radius !== undefined && !(isNum(radius) && radius > 0)) throw new Error('"radius" is more than 0 meters.');
  const water = landwater.waterInfo(land, edits);
  if (line) return lineText(land, edits, water, { x, z }, { x: x2, z: z2 }, step);
  if (radius !== undefined) {
    const note = radius > PROBE_RADIUS ? `The radius is capped at ${PROBE_RADIUS} m.\n` : "";
    return note + areaText(land, edits, water, { x, z }, Math.min(PROBE_RADIUS, radius), step);
  }
  return pointText(land, edits, water, x, z);
}

// ---- the data pictures ------------------------------------------------------------------------------------------------

// Height ramp, low to high: green-blue low ground, green, sand, brown, white high ground.
const HEIGHT_RAMP = [
  [0, [40, 96, 86]],
  [0.25, [118, 164, 96]],
  [0.5, [222, 208, 120]],
  [0.75, [166, 110, 62]],
  [1, [244, 240, 232]],
];
// Depth bands by metres under the water: land above it grey, then shallow sand, light blue, blue, and dark for the deep.
const DEPTH_BANDS = [
  [0, [176, 176, 172], "ABOVE WATER"],
  [0.4, [232, 206, 142], "0-0.4 M"],
  [1.5, [118, 184, 232], "0.4-1.5 M"],
  [3, [34, 104, 176], "1.5-3 M"],
  [Infinity, [12, 34, 74], "OVER 3 M"],
];
// Ground classes by name (lower case). Any other name gets a colour from its letters.
const CLASS_RGB = {
  water: [40, 110, 190],
  field: [214, 196, 110],
  woods: [40, 104, 52],
  cliff: [122, 112, 100],
  building: [176, 70, 58],
  mainroad: [120, 88, 58],
  sidepath: [196, 168, 120],
  road: [120, 88, 58],
  grass: [156, 196, 106],
  meadow: [156, 196, 106],
  marsh: [104, 140, 112],
  sand: [232, 206, 142],
};

// HSL to RGB bytes, each of h, s, l in 0 to 1.
function hslRgb(h, s, l) {
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue = (t) => {
    const u = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    if (u < 1 / 6) return p + (q - p) * 6 * u;
    if (u < 1 / 2) return q;
    if (u < 2 / 3) return p + (q - p) * (2 / 3 - u) * 6;
    return p;
  };
  return [hue(h + 1 / 3), hue(h), hue(h - 1 / 3)].map((c) => Math.round(c * 255));
}

const classRgb = (name) => {
  if (CLASS_RGB[name.toLowerCase()]) return CLASS_RGB[name.toLowerCase()];
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return hslRgb((h % 360) / 360, 0.45, 0.58);
};

function rampAt(stops, t) {
  const v = Math.max(0, Math.min(1, t));
  let i = 0;
  while (i < stops.length - 2 && v > stops[i + 1][0]) i++;
  const [t0, a] = stops[i];
  const [t1, b] = stops[i + 1];
  const u = t1 === t0 ? 0 : (v - t0) / (t1 - t0);
  return a.map((c, j) => Math.round(c + (b[j] - c) * u));
}

// The pixels on a boundary: left of or above a change of label, both on the land.
function boundaries(n, label, on) {
  const out = new Uint8Array(n * n);
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      const k = row * n + col;
      if (!on[k]) continue;
      if (col + 1 < n && on[k + 1] && label[k + 1] !== label[k]) out[k] = 1;
      if (row + 1 < n && on[k + n] && label[k + n] !== label[k]) out[k] = 1;
    }
  }
  return out;
}

// A small bitmap font: 3 by 5 pixels a character, upper case only.
const FONT = {
  0: ["###", "#.#", "#.#", "#.#", "###"], 1: [".#.", "##.", ".#.", ".#.", "###"], 2: ["###", "..#", "###", "#..", "###"],
  3: ["###", "..#", "###", "..#", "###"], 4: ["#.#", "#.#", "###", "..#", "..#"], 5: ["###", "#..", "###", "..#", "###"],
  6: ["###", "#..", "###", "#.#", "###"], 7: ["###", "..#", "..#", "..#", "..#"], 8: ["###", "#.#", "###", "#.#", "###"],
  9: ["###", "#.#", "###", "..#", "###"],
  A: [".#.", "#.#", "###", "#.#", "#.#"], B: ["##.", "#.#", "##.", "#.#", "##."], C: [".##", "#..", "#..", "#..", ".##"],
  D: ["##.", "#.#", "#.#", "#.#", "##."], E: ["###", "#..", "##.", "#..", "###"], F: ["###", "#..", "##.", "#..", "#.."],
  G: [".##", "#..", "#.#", "#.#", ".##"], H: ["#.#", "#.#", "###", "#.#", "#.#"], I: ["###", ".#.", ".#.", ".#.", "###"],
  J: ["..#", "..#", "..#", "#.#", ".#."], K: ["#.#", "#.#", "##.", "#.#", "#.#"], L: ["#..", "#..", "#..", "#..", "###"],
  M: ["#.#", "###", "###", "#.#", "#.#"], N: ["##.", "#.#", "#.#", "#.#", "#.#"], O: ["###", "#.#", "#.#", "#.#", "###"],
  P: ["###", "#.#", "###", "#..", "#.."], Q: ["###", "#.#", "#.#", "###", "..#"], R: ["##.", "#.#", "##.", "#.#", "#.#"],
  S: [".##", "#..", ".#.", "..#", "##."], T: ["###", ".#.", ".#.", ".#.", ".#."], U: ["#.#", "#.#", "#.#", "#.#", "###"],
  V: ["#.#", "#.#", "#.#", "#.#", ".#."], W: ["#.#", "#.#", "###", "###", "#.#"], X: ["#.#", "#.#", ".#.", "#.#", "#.#"],
  Y: ["#.#", "#.#", ".#.", ".#.", ".#."], Z: ["###", "..#", ".#.", "#..", "###"],
  ".": ["...", "...", "...", "...", ".#."], "-": ["...", "...", "###", "...", "..."], "+": ["...", ".#.", "###", ".#.", "..."],
  ":": ["...", ".#.", "...", ".#.", "..."], "/": ["..#", "..#", ".#.", "#..", "#.."], "%": ["#.#", "..#", ".#.", "#..", "#.#"],
  " ": ["...", "...", "...", "...", "..."],
};
const SCALE = 2; // a legend character is 6 by 10 pixels
const ADVANCE = SCALE * 4;
const textWidth = (s) => Math.max(0, s.length * ADVANCE - SCALE);

// img is RGB, w pixels wide and h high, rows top to bottom. Each helper clips to the picture.
function paint(img, w, h, x, y, pw, ph, c) {
  for (let yy = Math.max(0, y); yy < Math.min(h, y + ph); yy++) {
    for (let xx = Math.max(0, x); xx < Math.min(w, x + pw); xx++) img.set(c, (yy * w + xx) * 3);
  }
}

function drawText(img, w, h, x, y, s, c) {
  let cx = x;
  for (const ch of String(s).toUpperCase().slice(0, 22)) {
    (FONT[ch] ?? FONT[" "]).forEach((row, ry) => {
      for (let rx = 0; rx < 3; rx++) if (row[rx] === "#") paint(img, w, h, cx + rx * SCALE, y + ry * SCALE, SCALE, SCALE, c);
    });
    cx += ADVANCE;
  }
}

// Darkens or lightens one pixel of img by a factor.
function shade(img, k, f) {
  for (let c = 0; c < 3; c++) img[k * 3 + c] = Math.round(img[k * 3 + c] * f);
}

// The legend below the map: swatches with labels, in as many columns as fit. A line item is drawn as a line.
function legendLayout(items, w) {
  const colW = Math.max(0, ...items.map((it) => 14 + 6 + textWidth(it.label))) + 12;
  const cols = Math.max(1, Math.floor((w - 8) / colW));
  const rows = Math.ceil(items.length / cols);
  return { colW, cols, height: 8 + rows * 16 };
}

function drawLegend(img, w, h, top, items, lay) {
  items.forEach((it, i) => {
    const x = 8 + (i % lay.cols) * lay.colW;
    const y = top + 8 + Math.floor(i / lay.cols) * 16;
    if (it.line) {
      paint(img, w, h, x, y, 14, 10, GREY);
      paint(img, w, h, x, y + 4, 14, it.line === "thin" ? 1 : 2, it.line === "water" ? MAGENTA : INK);
    } else paint(img, w, h, x, y, 14, 10, it.rgb);
    drawText(img, w, h, x + 20, y + 1, it.label, INK);
  });
}

function encodePng(w, h, rgb) {
  const stride = w * 3;
  const raw = Buffer.alloc(h * (stride + 1)); // filter byte 0 on every row
  for (let y = 0; y < h; y++) rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), 8 + data.length);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8); // 8 bits a channel, RGB, no interlace
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// A round length in metres for the scale bar: the largest that is at most a quarter of the picture's width.
function scaleLength(widthM) {
  const steps = [5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
  return steps.filter((s) => s <= widthM / 4).pop() ?? steps[0];
}

/**
 * 3d_look's data pictures: mode height, depth or classes, over x, z and radius (the whole land by default), as a PNG with a
 * legend under it, north up. Returns { text, png, label }. No page is asked.
 */
export function lookData(land, edits, { mode, x, z, radius, size = 512 }) {
  if (!DATA_MODES.includes(mode)) throw new Error(`The modes are: ${LOOK_MODES.join(", ")}.`);
  const water = landwater.waterInfo(land, edits);
  const d = land.d;
  const half = isNum(radius) && radius > 0 ? radius : d.sizeM / 2;
  const cx = isNum(x) ? x : d.origin.x + d.sizeM / 2;
  const cz = isNum(z) ? z : d.origin.z + d.sizeM / 2;
  const n = Math.max(PICTURE[0], Math.min(PICTURE[1], Math.round(size)));
  const mpp = (2 * half) / n;
  const ground = landshapes.groundCells(land, edits);
  // One sample per pixel: the height, the ground cell (-1 off the land) and whether the pixel is on the land.
  const H = new Float32Array(n * n);
  const C = new Int32Array(n * n).fill(-1);
  const on = new Uint8Array(n * n);
  let lo = Infinity;
  let hi = -Infinity;
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      const k = row * n + col;
      const px = cx - half + (col + 0.5) * mpp;
      const pz = cz - half + (row + 0.5) * mpp;
      const ci = cellOf(land, px, pz);
      if (ci < 0) continue;
      H[k] = landmod.heightAt(land, px, pz);
      C[k] = ci;
      on[k] = 1;
      lo = Math.min(lo, H[k]);
      hi = Math.max(hi, H[k]);
    }
  }
  if (lo > hi) lo = hi = 0; // nothing of the land in view
  const span = Math.max(1, hi - lo);
  const offLand = on.includes(0);
  const legend = [];
  let colourAt;
  let text;
  if (mode === "height") {
    colourAt = (k) => rampAt(HEIGHT_RAMP, (H[k] - lo) / span);
    for (let i = 0; i <= 4; i++) legend.push({ rgb: rampAt(HEIGHT_RAMP, i / 4), label: `${m2(lo + (span * i) / 4)} M` });
    legend.push({ line: "thin", label: `${CONTOUR} M CONTOUR` }, { line: "thick", label: `${CONTOUR * COARSE} M CONTOUR` }, { line: "water", label: `WATER ${m2(water.level)} M` });
    text = `Height view: the ground from ${m2(lo)} to ${m2(hi)} m, contours every ${CONTOUR} m and thicker every ${CONTOUR * COARSE} m, the water level (${water.set ? "set" : "measured"}, ${m2(water.level)} m) in magenta.`;
  } else if (mode === "depth") {
    const bandOf = (k) => DEPTH_BANDS.findIndex(([max]) => depthOf(water, H[k]) <= max);
    colourAt = (k) => DEPTH_BANDS[bandOf(k)][1];
    DEPTH_BANDS.forEach(([, rgb, name]) => legend.push({ rgb, label: name }));
    text = `Depth view: metres under the water level ${m2(water.level)} m (${water.set ? "set" : "measured"}). The deepest ground in view is ${m2(Math.max(0, water.level - lo))} m under it. Shades: grey above the water, sand 0-0.4 m, light blue 0.4-1.5 m, blue 1.5-3 m, dark over 3 m.`;
  } else {
    const names = land.d.ground.classes;
    const seen = new Set();
    for (let k = 0; k < n * n; k++) if (on[k]) seen.add(ground[C[k]]);
    const present = [...seen].sort((a, b) => a - b).map((i) => names[i] ?? "unknown");
    const palette = names.map((name) => classRgb(name));
    colourAt = (k) => palette[ground[C[k]]] ?? OFF;
    for (const name of present) legend.push({ rgb: classRgb(name), label: name });
    text = `Classes view: the ground class of each cell, here ${present.join(", ") || "none"}.`;
  }
  if (offLand) legend.push({ rgb: OFF, label: "OFF LAND" });
  const lay = legendLayout(legend, n);
  const total = n + lay.height;
  const img = Buffer.alloc(n * total * 3, 255);
  for (let k = 0; k < n * n; k++) img.set(on[k] ? colourAt(k) : OFF, k * 3);
  if (mode === "height") {
    const label = (f) => {
      const a = new Int32Array(n * n);
      for (let k = 0; k < n * n; k++) if (on[k]) a[k] = f(k);
      return a;
    };
    const thin = boundaries(n, label((k) => Math.floor(H[k] / CONTOUR)), on);
    const coarse = boundaries(n, label((k) => Math.floor(H[k] / (CONTOUR * COARSE))), on);
    const waterEdge = boundaries(n, label((k) => (H[k] >= water.level ? 1 : 0)), on);
    for (let k = 0; k < n * n; k++) {
      if (coarse[k]) {
        shade(img, k, 0.5);
        if (k % n + 1 < n) shade(img, k + 1, 0.5);
      } else if (thin[k]) shade(img, k, 0.75);
    }
    for (let k = 0; k < n * n; k++) {
      if (!waterEdge[k]) continue;
      for (const j of [k, k % n + 1 < n ? k + 1 : k, k + n]) if (j < n * n) img.set(MAGENTA, j * 3);
    }
  }
  // North marker top right: an arrow over an N. Scale bar bottom left, on a white box.
  const ax = n - 14;
  paint(img, n, total, n - 24, 4, 20, 30, WHITE);
  for (let r = 0; r < 9; r++) paint(img, n, total, ax - Math.floor(r / 2), 8 + r, 2 * Math.floor(r / 2) + 1, 1, BLACK);
  drawText(img, n, total, ax - 3, 19, "N", BLACK);
  const L = scaleLength(2 * half);
  const bar = Math.max(1, Math.round(L / mpp));
  paint(img, n, total, 4, n - 34, Math.max(bar, textWidth(`${L} M`)) + 8, 30, WHITE);
  paint(img, n, total, 8, n - 14, bar, 4, BLACK);
  drawText(img, n, total, 8, n - 28, `${L} M`, BLACK);
  drawLegend(img, n, total, n, legend, lay);
  const scope = `centre ${coord(cx, cz)}, ${r2(2 * half)} m across, ${n} px (${r2(mpp)} m a pixel), north up`;
  return {
    text: `${text} Framed ${scope}. Water plane and painted art are not drawn; the land's edits are on.`,
    png: encodePng(n, total, img),
    label: `${mode} view, ${scope}`,
  };
}
