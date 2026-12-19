// The PM's window check (3d_window_check): what the open Anvil window has for the land, read back from its page (heights, water
// textures, each terrain tile as drawn, the points asked about), set beside the server's own numbers for the same land, as text.
// bedClass mirrors the bed rule of the ground shader (BED_MAP and bedClass in app/renderer/studio-3d-land.js): keep the two in step.
import * as landmod from "./land.mjs";
import * as landwater from "./land-water.mjs";
import * as landshapes from "./land-shapes.mjs";

export const TILE_CELLS = 100; // a terrain tile's side, in height samples (studio-3d-land.js)
const BANK_M = 2; // how far the banks reach from the water, in metres (WATER.bank in studio-3d-land.js)
const POINTS = 40; // most points asked
const LINE = 60; // most samples along a line
const H_TOL = 0.05; // metres a height may differ before it is a MISMATCH
const MESH_TOL = 0.02; // metres a tile's drawn vertices may differ from its heights before it is flagged
const FAR = 1; // the far level of a tile (level 0 is near)
const isNum = (n) => typeof n === "number" && Number.isFinite(n);
const r2 = (n) => Math.round(n * 100) / 100;
const r3 = (n) => Math.round(n * 1000) / 1000;
const m2 = (n) => r2(n).toFixed(2);
const yn = (b) => (b ? "yes" : "no");

const smoothstep = (a, b, x) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** The bed class under a point, as the shader picks it: wet on a water cell, else grassy mud on a bank, else dry. */
export function bedClass(depth, wet, bank = 0) {
  if (wet) return depth < 0.4 ? "sand" : depth < 1.5 ? "silt" : "deepSilt";
  return bank * (1 - smoothstep(0, 1, -depth)) > 0.5 ? "mud" : "dry";
}

/**
 * The points to check: the points given, a point at x, z, a line from x, z to x2, z2 sampled every step metres, or by default the
 * land's centre and the interiors of its four corners. Refuses more than the caps.
 */
export function pointsOf(land, { points, x, z, x2, z2, step = 20 } = {}) {
  const line = x2 !== undefined || z2 !== undefined;
  if (points !== undefined && (line || x !== undefined || z !== undefined)) throw new Error("Pass points, or a line (x, z to x2, z2), not both.");
  if (points !== undefined) {
    if (!Array.isArray(points) || points.length > POINTS || !points.every((p) => Array.isArray(p) && p.length === 2 && p.every(isNum))) {
      throw new Error(`"points" is up to ${POINTS} [x, z] pairs, in meters.`);
    }
    return points.map(([px, pz]) => [px, pz]);
  }
  if (!line && (x !== undefined || z !== undefined)) {
    if (!(isNum(x) && isNum(z))) throw new Error('A point needs "x" and "z", in meters.');
    return [[x, z]];
  }
  if (line) {
    if (!(isNum(x) && isNum(z) && isNum(x2) && isNum(z2))) throw new Error('A line needs "x", "z", "x2" and "z2", in meters.');
    if (!(isNum(step) && step > 0)) throw new Error('"step" is more than 0 meters.');
    const len = Math.hypot(x2 - x, z2 - z);
    const n = Math.floor(len / step) + 1;
    if (n > LINE) throw new Error(`A line has at most ${LINE} samples (this one has ${n}): raise "step".`);
    return Array.from({ length: n }, (_, k) => {
      const t = len ? (k * step) / len : 0;
      return [r2(x + (x2 - x) * t), r2(z + (z2 - z) * t)];
    });
  }
  const { origin, sizeM } = land.d;
  const lo = origin.x + sizeM / 10;
  const hi = origin.x + (sizeM * 9) / 10;
  const low = origin.z + sizeM / 10;
  const high = origin.z + (sizeM * 9) / 10;
  const mid = [origin.x + sizeM / 2, origin.z + sizeM / 2];
  return [[lo, low], [hi, low], [lo, high], [hi, high], mid];
}

// Whether a land cell (not water) has a water cell within reach, as the water texture's green flag is set (waterTexture).
function nearWater(ground, water, cols, reach, row, col) {
  for (let r = Math.max(0, row - reach); r <= Math.min(cols - 1, row + reach); r++) {
    for (let c = Math.max(0, col - reach); c <= Math.min(cols - 1, col + reach); c++) {
      if (ground[r * cols + c] === water && (r - row) ** 2 + (c - col) ** 2 <= reach * reach) return true;
    }
  }
  return false;
}

/** The server's own numbers at each point: ground height, depth under the water, class, and the bed class by the window's rule. */
export function serverPoints(land, edits, points) {
  const water = landwater.waterInfo(land, edits);
  const ground = landshapes.groundCells(land, edits);
  const { cellM, cols, classes } = land.d.ground;
  const waterClass = classes.indexOf("water");
  const reach = Math.max(1, Math.round(BANK_M / cellM));
  return points.map(([x, z]) => {
    const h = landmod.heightAt(land, x, z);
    const col = Math.floor((x - land.d.origin.x) / cellM);
    const row = Math.floor((z - land.d.origin.z) / cellM);
    const off = col < 0 || row < 0 || col >= cols || row >= cols;
    const cls = off ? "outside" : classes[ground[row * cols + col]] ?? "unknown";
    const wet = water.on && cls === "water";
    const bank = water.on && !off && !wet && nearWater(ground, waterClass, cols, reach, row, col) ? 1 : 0;
    const depth = water.level - h;
    return { x, z, height: r3(h), depth: r3(depth), cls, wet, bank, bed: bedClass(depth, wet, bank) };
  });
}

/** The text for the PM: the window and its GPU, the land as drawn, a row per tile and per point beside the server's numbers, and a summary. */
export function checkText(land, edits, points, got, rebuild = false) {
  if (!got || !got.land) return "The open window shows no land: open one, enter 3D, and ask again.";
  const l = got.land;
  const w = got.window || {};
  const r = got.renderer || {};
  const tex = (t) => (t ? `${t.size} format ${t.format} type ${t.type}` : "none");
  const out = [];
  out.push(`Window check of ${l.name}${rebuild && got.rebuildMs !== null && got.rebuildMs !== undefined ? `, rebuilt first in ${got.rebuildMs} ms` : ""}.`);
  out.push(`Window: ${w.href} · ${w.hidden ? "hidden" : "visible"} · ${w.innerWidth}x${w.innerHeight} at ${w.devicePixelRatio}x · screen ${w.screen} · CPU drawing ${yn(w.slow)} · up ${Math.round((w.uptimeMs || 0) / 1000)} s · loaded ${w.loadedAt}`);
  out.push(`Browser: ${w.userAgent}`);
  const e = r.extensions || {};
  out.push(`Renderer: ${r.gpu} (${r.vendor}) · GL ${r.version} · max texture ${r.maxTexture}, renderbuffer ${r.maxRenderbuffer} · texture units ${r.maxTextureUnits}, vertex ${r.maxVertexTextureUnits} · EXT_color_buffer_float ${yn(e.EXT_color_buffer_float)} · OES_texture_float_linear ${yn(e.OES_texture_float_linear)}`);
  const t = l.textures || {};
  out.push(`Textures: heights ${tex(t.uHeights)} · water cells ${tex(t.uWaterCells)} · ground ${tex(t.ground)} · art ${tex(t.art)}`);
  out.push(`Land: ${l.n} x ${l.n} height points ${l.step} m apart from ${l.origin.x}, ${l.origin.z} · water ${m2(l.water.level)} m, ${l.water.on ? "on" : "off"} · layers on: ${l.layers.join(", ") || "none"}`);
  out.push(`Terrain: ${l.pairsApplied} pairs applied · groundKey ${l.groundKeyLength} chars · changes ${l.changesKeyLength} chars, ${l.shapeRuns} shape runs · built ${l.builtAt}, last terrain change ${l.terrainAt}`);
  out.push(`Cells: ${Object.entries(l.cells || {}).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`);

  // The tiles: each one's level and age, the edits in it, its heights and how far its drawn mesh is off them.
  const n = land.d.heights.n;
  const side = Math.ceil((n - 1) / TILE_CELLS);
  const expected = new Map();
  for (const [idx] of landwater.terrainPairs(edits)) {
    const row = Math.min(side - 1, Math.floor(Math.floor(idx / n) / TILE_CELLS));
    const col = Math.min(side - 1, Math.floor((idx % n) / TILE_CELLS));
    expected.set(`${row},${col}`, (expected.get(`${row},${col}`) || 0) + 1);
  }
  const tiles = got.tiles || [];
  let flagged = 0;
  if (tiles.length) out.push(`Tiles (${tiles.length}, server ${side * side}), ${TILE_CELLS} height points a side:`);
  for (const k of tiles) {
    const want = expected.get(`${k.row},${k.col}`) || 0;
    const flags = [];
    if (k.lod === FAR && k.dist < l.coarseAt) flags.push(`far level but ${m2(k.dist)} m from the camera`);
    if (k.builtAt && l.terrainAt && k.builtAt < l.terrainAt) flags.push("built before the last terrain change");
    if (k.meshHeightMismatch > MESH_TOL) flags.push(`drawn mesh ${m2(k.meshHeightMismatch)} m off its heights`);
    if (k.pairs !== want) flags.push(`pairs ${k.pairs}, server ${want}`);
    if (flags.length) flagged++;
    const lod = k.lod === null ? "-" : k.lod === FAR ? "far" : "near";
    out.push(`  r${k.row} c${k.col}  x ${k.x0}..${k.x1}  z ${k.z0}..${k.z1}  ${k.visible ? "shown" : "hidden"} ${lod}  pairs ${k.pairs}/${want}  h ${m2(k.min)}..${m2(k.max)} mean ${m2(k.mean)}  mesh off ${m2(k.meshHeightMismatch)} m  built ${k.builtAt}${flags.length ? `  FLAG: ${flags.join("; ")}` : ""}`);
  }

  // The points: the window's height and what the water shader reads, the depth, the class and the bed, beside the server's.
  const server = serverPoints(land, edits, points);
  const seen = got.samples || [];
  let mismatched = 0;
  if (seen.length) out.push(`Points (${seen.length}): server first, then window.`);
  for (let i = 0; i < seen.length; i++) {
    const s = server[i];
    const c = seen[i];
    const why = [];
    if (Math.abs(c.height - s.height) > H_TOL) why.push("height");
    if (Math.abs(c.textureHeight - s.height) > H_TOL) why.push("water texture height");
    if (c.cls !== s.cls) why.push("class");
    if (c.bed !== s.bed) why.push("bed");
    if (why.length) mismatched++;
    out.push(`  ${m2(s.x)}, ${m2(s.z)}: height ${m2(s.height)} / ${m2(c.height)} (texture ${m2(c.textureHeight)}) · depth ${m2(s.depth)} / ${m2(c.depth)} · class ${s.cls} / ${c.cls} · bed ${s.bed} / ${c.bed}${why.length ? `  MISMATCH: ${why.join(", ")}` : ""}`);
  }

  const serverPairs = landwater.terrainPairs(edits).length;
  const pairsOk = serverPairs === l.pairsApplied;
  out.push(`Summary: server has ${serverPairs} terrain pairs, the window applied ${l.pairsApplied}${pairsOk ? "" : " (MISMATCH)"}. Tiles: window ${tiles.length}, server ${side * side}; flagged ${flagged}. Points: ${mismatched} MISMATCH of ${seen.length}.`);
  return out.join("\n");
}
