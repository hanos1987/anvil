// Anvil: 3D mode's land, a still picture of one open land of a game (a "snapshot": a folder with land.json, its models and its
// painted map). Someone puts that folder at <home>/studio/lands/<name>; the server only reads files inside it and
// never runs game code. The snapshot is not changed. Edits to the land are kept in the workspace (undoable) as differences from
// it, and mirrored to edits.json beside it: a patch that names each thing by id, model name and original place, so it can be
// matched again after a new export and reviewed before anything reaches the game.
import fs from "node:fs";
import path from "node:path";
import { checkModel, numbers, MIN_SCALE, MAX_SCALE } from "./scene.mjs";
import { artFromOp, artOp } from "./land-art.mjs";
import { heightIn, liveLand, readWaterOp, waterOps } from "./land-water.mjs";
import { biomeCells, groundCells, shapeChanges, shapeCount, shapeFromOp, shapeOps, vectorNow, vectorsNow } from "./land-shapes.mjs";
import { GP_LAYERS, boundsOf, markerChanges, markerCount, markerDetail, markerFromOp, markerList, markerNow, markerOps, markersNear, readMarkers } from "./land-markers.mjs";

export const LAND_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MODEL_NAME = /^[A-Za-z0-9_-]{1,60}$/;
const ITEM_ID = /^[A-Za-z0-9_:.-]{1,80}$/;
// The layers the owner and the PM can turn on and off, and how a land first shows. The gp_ layers are the gameplay markers' categories.
export const LAYERS = ["terrain", "props", "colliders", "bare", "building", "bridges", "art", "roads", "minimap", "mismatch", "edges", "biomes", "graves", "camps", "cover", "signs", "water", ...GP_LAYERS];
const SHOWN = ["terrain", "props", "building", "bridges", ...GP_LAYERS];
export const defaultLayers = () => Object.fromEntries(LAYERS.map((l) => [l, SHOWN.includes(l)]));

const MAX_LAND_BYTES = 32 * 1024 * 1024;
const MAX_MODEL_BYTES = 50 * 1024 * 1024;
const MAX_ITEMS = 100000; // props, colliders
const MAX_ADDED = 2000; // props and colliders added by edits
const GRID_M = 20; // the side of a lookup cell

const r2 = (n) => Math.round(n * 100) / 100;
const r3 = (n) => Math.round(n * 1000) / 1000;
const isNum = (n) => typeof n === "number" && Number.isFinite(n);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// A short word from the file, safe inside a line of text and a bracket note.
const word = (v, max = 60) => String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029[\]]+/g, " ").trim().slice(0, max);

// ---- reading a snapshot ----------------------------------------------------------------------------

function bad(what) {
  throw new Error(`The land file is not usable: ${what}.`);
}

function grid(items) {
  const cells = new Map();
  for (const it of items) {
    const key = `${Math.floor(it.x / GRID_M)},${Math.floor(it.z / GRID_M)}`;
    const cell = cells.get(key);
    if (cell) cell.push(it);
    else cells.set(key, [it]);
  }
  return cells;
}

function inCells(cells, x, z, radius) {
  const out = [];
  for (let cx = Math.floor((x - radius) / GRID_M); cx <= Math.floor((x + radius) / GRID_M); cx++) {
    for (let cz = Math.floor((z - radius) / GRID_M); cz <= Math.floor((z + radius) / GRID_M); cz++) {
      for (const it of cells.get(`${cx},${cz}`) || []) out.push(it);
    }
  }
  return out;
}

function bytes(part, length, what) {
  const buf = Buffer.from(typeof part?.data === "string" ? part.data : "", "base64");
  if (buf.length !== length) bad(`${what} has the wrong size`);
  return buf;
}

// The parsed land.json, checked, with the lookups the queries need. d stays as it is for the page.
function index(d) {
  if (!d || d.format !== 1) bad("it is not format 1");
  if (!isNum(d.sizeM) || d.sizeM < 10 || d.sizeM > 20000 || !isNum(d.origin?.x) || !isNum(d.origin?.z)) bad("size or origin");
  const h = d.heights;
  if (!isNum(h?.step) || h.step <= 0 || !Number.isInteger(h.n) || h.n < 2 || h.n > 4001) bad("heights");
  const g = d.ground;
  if (!isNum(g?.cellM) || g.cellM <= 0 || !Number.isInteger(g.cols) || g.cols < 1 || g.cols > 4000 || !Array.isArray(g.classes)) bad("ground");
  for (const [key, list] of [["props", d.props], ["colliders", d.colliders]]) {
    if (!Array.isArray(list) || list.length > MAX_ITEMS) bad(key);
  }
  for (const p of d.props) {
    if (!/^p\d{1,7}$/.test(p?.id) || !MODEL_NAME.test(p.name) || ![p.x, p.y, p.z, p.yaw, p.scale].every(isNum) || !(p.scale > 0)) bad(`prop ${word(p?.id)}`);
  }
  for (const c of d.colliders) {
    if (!/^c\d{1,7}$/.test(c?.id) || ![c.x, c.z, c.r].every(isNum)) bad(`collider ${word(c?.id)}`);
  }
  // The other lists are all things with an id; a position is checked where it has one.
  for (const key of ["bridges", "graves", "camps", "pois", "cover", "signs"]) {
    const list = d[key] ?? [];
    if (!Array.isArray(list) || list.length > MAX_ITEMS) bad(key);
    for (const it of list) {
      if (!ITEM_ID.test(it?.id)) bad(`an id in ${key}`);
      if (key === "cover" ? !Array.isArray(it.points) || !it.points.every((p) => isNum(p?.x) && isNum(p?.z)) : !isNum(it.x) || !isNum(it.z)) bad(`${key} ${it.id}`);
    }
  }
  const roads = d.roads ?? [];
  if (!Array.isArray(roads) || roads.length > MAX_ITEMS) bad("roads");
  for (const road of roads) {
    if (!ITEM_ID.test(road?.id) || !isNum(road.width) || !Array.isArray(road.points) || !road.points.length || !road.points.every((p) => isNum(p?.x) && isNum(p?.z))) bad(`road ${word(road?.id)}`);
  }
  const art = d.mapArt;
  if (art && (!/^[A-Za-z0-9_-]{1,40}\.(jpg|jpeg|png)$/i.test(art.file) || ![art.x0, art.z0, art.width, art.height, art.metresPerPixel?.x, art.metresPerPixel?.z].every(isNum))) bad("mapArt");
  const heights = bytes(h, h.n * h.n * 2, "heights");
  const cells = bytes(g, g.cols * g.cols, "ground");
  const biomes = d.biomes && Array.isArray(d.biomes.names) && d.biomes.cols === g.cols ? bytes(d.biomes, g.cols * g.cols, "biomes") : null;
  const owned = new Map();
  for (const c of d.colliders) {
    if (!c.owner) continue;
    if (owned.has(c.owner)) owned.get(c.owner).push(c);
    else owned.set(c.owner, [c]);
  }
  const byId = (list) => new Map((list ?? []).map((it) => [it.id, it]));
  const models = Object.entries(d.models ?? {}).filter(([name, m]) => MODEL_NAME.test(name) && m && /^models\/[A-Za-z0-9_-]{1,60}\.glb$/.test(m.file));
  return {
    d,
    title: word(d.name || d.land),
    gameCommit: word(d.meta?.gameCommit, 64),
    heights,
    cells,
    biomes,
    models: new Map(models.map(([name, m]) => [name, m.file])),
    props: byId(d.props),
    colliders: byId(d.colliders),
    owned,
    propCells: grid(d.props),
    colliderCells: grid(d.colliders),
    bridges: byId(d.bridges),
    graves: byId(d.graves),
    camps: byId(d.camps),
    pois: byId(d.pois),
    cover: byId(d.cover),
    signs: byId(d.signs),
    roads: byId(roads),
    art: art || null,
    buildings: new Set((d.mismatch?.buildingNames ?? []).map(String)),
  };
}

/** The lands under dir (<home>/studio/lands), each in its own folder. */
export function createLands(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cache = new Map(); // name -> { key, land }
  const seen = new Map(); // name -> edits.json's signature (size:mtimeMs) as this process last read or wrote it
  const sigOf = (st) => `${st.size}:${st.mtimeMs}`;

  // The land's folder, only if it is a real folder right inside dir: a link that leads anywhere else is refused.
  function folder(name) {
    if (typeof name !== "string" || !LAND_NAME.test(name)) throw new Error("A land name is lower-case letters, numbers, - and _.");
    const full = path.join(dir, name);
    let real;
    try {
      real = fs.realpathSync(full);
    } catch {
      const have = names();
      throw new Error(`There is no land "${name}" here. ${have.length ? `Lands: ${have.join(", ")}.` : `Put a snapshot folder at ${full}.`}`);
    }
    if (real !== path.join(fs.realpathSync(dir), name)) throw new Error("That land folder is a link to somewhere else, which is not allowed.");
    return real;
  }

  // A file of a land, as { full, size, mtimeMs }: a plain file that is really inside the land's folder.
  function file(name, rel, max) {
    const root = folder(name);
    let full;
    let st;
    try {
      full = fs.realpathSync(path.join(root, rel));
      st = fs.statSync(full);
    } catch {
      throw new Error(`${name} has no ${rel}.`);
    }
    if (!full.startsWith(root + path.sep) || !st.isFile()) throw new Error(`${rel} is not a file inside the land's folder.`);
    if (st.size > max) throw new Error(`${rel} of ${name} is too big.`);
    return { full, size: st.size, mtimeMs: st.mtimeMs };
  }

  function names() {
    try {
      return fs.readdirSync(dir).filter((n) => LAND_NAME.test(n) && fs.existsSync(path.join(dir, n, "land.json"))).sort();
    } catch {
      return [];
    }
  }

  // gameplay.json beside the snapshot, or null when there is none (or it cannot be used: then the land has no markers).
  function gameplayFile(name) {
    try {
      return fs.existsSync(path.join(folder(name), "gameplay.json")) ? file(name, "gameplay.json", MAX_LAND_BYTES) : null;
    } catch {
      return null;
    }
  }

  /** The land, read again only when its file (or its gameplay.json) changes. */
  function get(name) {
    const f = file(name, "land.json", MAX_LAND_BYTES);
    const g = gameplayFile(name);
    const key = `${f.mtimeMs}:${f.size}${g ? `:${g.mtimeMs}:${g.size}` : ""}`;
    const had = cache.get(name);
    if (had && had.key === key) return had.land;
    let d;
    try {
      d = JSON.parse(fs.readFileSync(f.full, "utf8"));
    } catch {
      bad("it is not JSON");
    }
    const land = { ...index(d), name, version: key };
    // The markers, read leniently: a gameplay.json that is not JSON gives none.
    let raw = null;
    if (g) {
      try {
        raw = JSON.parse(fs.readFileSync(g.full, "utf8"));
      } catch {
        raw = null;
      }
    }
    const marks = readMarkers(raw?.markers, boundsOf(land), (x, z) => heightAt(land, x, z));
    land.markerList = marks.list;
    land.markers = new Map(marks.list.map((m) => [m.id, m]));
    land.gameplayDropped = marks.dropped;
    cache.set(name, { key, land });
    return land;
  }

  /** One of the land's prop models as a data: URL, checked to carry everything inside it. */
  function model(name, modelName) {
    const rel = get(name).models.get(String(modelName));
    if (!rel) throw new Error(`${name} has no model ${word(modelName)}.`);
    const buf = fs.readFileSync(file(name, rel, MAX_MODEL_BYTES).full);
    checkModel(buf);
    return { type: "model/gltf-binary", data: "data:model/gltf-binary;base64," + buf.toString("base64") };
  }

  /** The painted map as a data: URL: the one the land was traced from, or the picture file a 3d_land_art edit names. */
  function art(name, rel) {
    const want = rel || get(name).art?.file;
    if (!want) throw new Error(`${name} has no painted map.`);
    const type = /\.png$/i.test(want) ? "image/png" : "image/jpeg";
    return { type, data: `data:${type};base64,` + fs.readFileSync(file(name, want, MAX_MODEL_BYTES).full).toString("base64") };
  }

  // A studio-side copy of a picture beside the snapshot, under its own name. Never over a file that is there.
  function writeArt(name, rel, buf) {
    const full = path.join(folder(name), rel);
    if (fs.existsSync(full)) {
      if (!fs.readFileSync(full).equals(buf)) throw new Error(`${rel} is already in ${name} with other contents.`);
      return;
    }
    fs.writeFileSync(full, buf, { mode: 0o600, flag: "wx" });
  }

  // edits.json beside the snapshot: written whole to a new file (mode 0600), then moved into place.
  function writeEdits(name, text) {
    const root = folder(name);
    const tmp = path.join(root, "edits.json.tmp");
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, path.join(root, "edits.json"));
    seen.set(name, sigOf(fs.statSync(path.join(root, "edits.json"))));
  }

  // The patch on disk, or null when there is none. One that can't be read is refused, so it is never written over.
  function readEdits(name) {
    if (!fs.existsSync(path.join(folder(name), "edits.json"))) return null;
    let d = null;
    let f = null;
    try {
      f = file(name, "edits.json", MAX_LAND_BYTES);
      d = JSON.parse(fs.readFileSync(f.full, "utf8"));
    } catch {
      // said below
    }
    if (!d || d.format !== 1 || !Array.isArray(d.ops)) throw new Error(`${name}/edits.json is not a patch this version reads. Move it aside first.`);
    seen.set(name, sigOf(f));
    return d;
  }

  // Changed by someone else since this process last read or wrote it. A land this process has not read or written yet (a
  // restart with a workspace copy kept from before) counts as changed: the file wins, so a stale copy is never written over it.
  function editsChanged(name) {
    const p = path.join(folder(name), "edits.json");
    if (!fs.existsSync(p)) return false;
    const sig = sigOf(fs.statSync(p));
    return seen.get(name) !== sig;
  }

  return { dir, names, get, model, art, writeArt, writeEdits, readEdits, editsChanged };
}

// ---- the ground -------------------------------------------------------------------------------------

/** The ground height in metres at (x, z), clamped to the land. */
// land.heights is the snapshot's; a land with terrain edits is passed through liveLand first (land-water.mjs).
export function heightAt(land, x, z) {
  return heightIn(land, land.heights, x, z);
}

function cellOf(land, x, z) {
  const { cellM, cols } = land.d.ground;
  const col = Math.floor((x - land.d.origin.x) / cellM);
  const row = Math.floor((z - land.d.origin.z) / cellM);
  return col < 0 || row < 0 || col >= cols || row >= cols ? -1 : row * cols + col;
}

export const inLand = (land, x, z) => cellOf(land, x, z) >= 0;
// The ground and biome as the edits leave them (edits are optional: the snapshot's own when none).
export function classAt(land, x, z, edits) {
  const i = cellOf(land, x, z);
  return i < 0 ? "outside" : word(land.d.ground.classes[groundCells(land, edits)[i]] ?? "unknown");
}
export function biomeAt(land, x, z, edits) {
  const i = cellOf(land, x, z);
  const biomes = biomeCells(land, edits);
  return i < 0 || !biomes ? "" : word(land.d.biomes.names[biomes[i]] ?? "");
}

// ---- edits: the differences from the snapshot -------------------------------------------------------

export const emptyEdits = (land) => ({ gameCommit: land.gameCommit, props: {}, colliders: {}, addedProps: [], addedColliders: [], nextId: 1, unmatched: [], markers: {}, addedMarkers: [], nextMarker: 1 });

const editOf = (map, id) => (map && own(map, id) ? map[id] : null);

/** The prop as it is now (null when removed or unknown). */
export function propNow(land, edits, id) {
  const added = edits?.addedProps.find((p) => p.id === id);
  if (added) return { ...added, added: true };
  const base = land.props.get(id);
  if (!base) return null;
  const e = editOf(edits?.props, id);
  if (e?.removed) return null;
  const p = { id, name: e?.model || base.name, x: base.x, y: base.y, z: base.z, yaw: base.yaw, scale: base.scale };
  for (const k of ["x", "y", "z", "yaw", "scale"]) if (e && e[k] !== undefined) p[k] = e[k];
  return p;
}

/** The collider as it is now, with on: false when it stops nobody. A prop's own circles go where the prop goes. */
export function colliderNow(land, edits, id) {
  const added = edits?.addedColliders.find((c) => c.id === id);
  if (added) return { ...added, src: "added", owner: null, on: true, added: true };
  const base = land.colliders.get(id);
  if (!base) return null;
  const c = { id, x: base.x, z: base.z, r: base.r, src: word(base.src), kind: word(base.kind ?? ""), bare: !!base.bare, owner: base.owner || null, on: true };
  const pe = c.owner ? editOf(edits?.props, c.owner) : null;
  const p = c.owner ? land.props.get(c.owner) : null;
  if (pe && p) {
    if (pe.removed) c.on = false;
    else {
      // The offset from the prop turns and grows with it (three.js yaw about +y).
      const turn = (pe.yaw ?? p.yaw) - p.yaw;
      const grow = (pe.scale ?? p.scale) / p.scale;
      const dx = (base.x - p.x) * grow;
      const dz = (base.z - p.z) * grow;
      c.x = r3((pe.x ?? p.x) + dx * Math.cos(turn) + dz * Math.sin(turn));
      c.z = r3((pe.z ?? p.z) - dx * Math.sin(turn) + dz * Math.cos(turn));
      c.r = r3(base.r * grow);
    }
  }
  const e = editOf(edits?.colliders, id);
  if (e) {
    if (e.on !== undefined) c.on = e.on;
    for (const k of ["x", "z", "r"]) if (e[k] !== undefined) c[k] = e[k];
  }
  return c;
}

/**
 * What the edits change, as the page draws it: props and colliders by id (null for gone), and the added ones.
 */
export function changes(land, edits) {
  const props = {};
  const colliders = {};
  if (edits) {
    const touched = new Set(Object.keys(edits.colliders));
    for (const id of Object.keys(edits.props)) {
      const p = propNow(land, edits, id);
      props[id] = p && { name: p.name, x: p.x, y: p.y, z: p.z, yaw: p.yaw, scale: p.scale };
      for (const c of land.owned.get(id) || []) touched.add(c.id);
    }
    for (const id of touched) {
      const c = colliderNow(land, edits, id);
      if (c) colliders[id] = c.on ? { x: c.x, z: c.z, r: c.r } : null;
    }
  }
  const shapes = shapeChanges(land, edits);
  const markers = markerCount(edits) ? markerChanges(land, edits) : null;
  return { props, colliders, addedProps: edits?.addedProps ?? [], addedColliders: edits?.addedColliders ?? [], ...(shapes ? { shapes } : {}), ...(markers ? { markers } : {}) };
}

export const editCount = (edits) => (edits ? Object.keys(edits.props).length + Object.keys(edits.colliders).length + edits.addedProps.length + edits.addedColliders.length + (edits.art ? 1 : 0) + shapeCount(edits) + markerCount(edits) : 0);

/** Every prop as it is now (the removed ones left out). */
export function allProps(land, edits) {
  const ids = new Set([...land.props.keys(), ...Object.keys(edits?.props ?? {}), ...(edits?.addedProps ?? []).map((p) => p.id)]);
  return [...ids].map((id) => propNow(land, edits, id)).filter(Boolean);
}

// A bridge as it is now: moved as its first deck piece was, gone when all its pieces are.
function bridgeNow(land, edits, id) {
  const b = land.bridges.get(id);
  if (!b) return null;
  const pieces = (b.pieces || []).filter((p) => land.props.has(p));
  if (!pieces.length) return b;
  const first = pieces.find((p) => propNow(land, edits, p));
  if (!first) return null;
  const now = propNow(land, edits, first);
  const was = land.props.get(first);
  return { ...b, x: r3(b.x + now.x - was.x), z: r3(b.z + now.z - was.z), deckY: r3(b.deckY + now.y - was.y) };
}

// ---- what is where ------------------------------------------------------------------------------------

const away = (x, z) => (it) => Math.hypot(it.x - x, it.z - z);

/** Props and colliders within radius of (x, z) as they are now, nearest first. */
export function near(land, edits, x, z, radius) {
  const dist = away(x, z);
  const propIds = new Set(inCells(land.propCells, x, z, radius).map((p) => p.id));
  for (const id of Object.keys(edits?.props ?? {})) propIds.add(id);
  for (const p of edits?.addedProps ?? []) propIds.add(p.id);
  const props = [...propIds].map((id) => propNow(land, edits, id)).filter((p) => p && dist(p) <= radius);
  const colliderIds = new Set(inCells(land.colliderCells, x, z, radius).map((c) => c.id));
  for (const id of Object.keys(edits?.colliders ?? {})) colliderIds.add(id);
  for (const p of Object.keys(edits?.props ?? {})) for (const c of land.owned.get(p) || []) colliderIds.add(c.id);
  for (const c of edits?.addedColliders ?? []) colliderIds.add(c.id);
  const colliders = [...colliderIds].map((id) => colliderNow(land, edits, id)).filter((c) => c && dist(c) <= radius);
  const byDistance = (a, b) => dist(a) - dist(b);
  return { props: props.sort(byDistance), colliders: colliders.sort(byDistance), dist };
}

function inPolygon(points, x, z) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i];
    const b = points[j];
    if (a.z > z !== b.z > z && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) inside = !inside;
  }
  return inside;
}

const colliderWords = (c) => [c.src, c.kind, c.bare ? "bare" : "", c.on ? "" : "off"].filter(Boolean).join(" ");

/** What is within radius of (x, z), as text for the PM. */
export function landText(land, edits, x, z, radius) {
  land = liveLand(land, edits);
  const { props, colliders, dist } = near(land, edits, x, z, radius);
  const m = (n) => `${r2(n)}`;
  const biome = biomeAt(land, x, z, edits);
  const lines = [`At ${m(x)},${m(z)} on ${land.title}: ground ${classAt(land, x, z, edits)}, height ${m(heightAt(land, x, z))} m${biome ? `, ${biome}` : ""}.`];
  for (const c of vectorsNow(land, edits).cover) if (inPolygon(c.points, x, z)) lines.push(`Inside ${c.id}, ${word(c.kind)} cover.`);
  if (shapeCount(edits)) lines.push(`Changed shapes: ${shapeCount(edits)}.`);
  const counts = (list, key) => {
    const n = new Map();
    for (const it of list) n.set(key(it), (n.get(key(it)) || 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} ${k}`).join(", ") || "none";
  };
  lines.push(`Within ${m(radius)} m: ${props.length} props (${counts(props, (p) => p.name)}).`);
  for (const p of props.slice(0, 30)) lines.push(`  ${p.id} ${p.name} at ${m(p.x)},${m(p.y)},${m(p.z)} yaw ${Math.round((p.yaw * 180) / Math.PI)} scale ${m(p.scale)}, ${m(dist(p))} m away`);
  if (props.length > 30) lines.push(`  and ${props.length - 30} more (use a smaller radius).`);
  lines.push(`${colliders.length} collision circles (${counts(colliders, colliderWords)}).`);
  for (const c of colliders.slice(0, 40)) lines.push(`  ${c.id} at ${m(c.x)},${m(c.z)} r ${m(c.r)}, ${colliderWords(c)}${c.owner ? ` of ${c.owner} ${propNow(land, edits, c.owner)?.name ?? land.props.get(c.owner)?.name ?? ""}` : ""}`);
  if (colliders.length > 40) lines.push(`  and ${colliders.length - 40} more.`);
  const things = [];
  for (const id of land.bridges.keys()) {
    const b = bridgeNow(land, edits, id);
    if (b && dist(b) <= radius + b.length / 2) things.push(`  ${b.id} ${word(b.kind)} at ${m(b.x)},${m(b.z)}, ${m(b.length)} m long, ${(b.pieces || []).length} deck pieces`);
  }
  for (const [map, what] of [[land.pois, "place"], [land.camps, "camp"], [land.graves, "grave"], [land.signs, "sign"]]) {
    for (const it of map.values()) if (dist(it) <= radius) things.push(`  ${it.id} ${what} ${word(it.name || it.kind)} at ${m(it.x)},${m(it.z)}`);
  }
  for (const mk of markersNear(markerList(land, edits), x, z, radius)) things.push(`  m:${mk.id} ${mk.category} "${mk.label}" at ${m(mk.x)},${m(mk.z)}`);
  if (things.length) lines.push("Also there:", ...things.slice(0, 30));
  return lines.join("\n");
}

// Ground and building-cell pointers carry their own place: "ground:x,z", "cell:x,z".
const SPOT = /^(ground|cell):(-?\d{1,5}(?:\.\d{1,2})?),(-?\d{1,5}(?:\.\d{1,2})?)$/;

/** One thing of the land by id, as { id, name, type, pos, layer }, or null when there is no such thing now. */
export function describe(land, edits, id) {
  if (typeof id !== "string" || id.length > 80) return null;
  land = liveLand(land, edits);
  const at =(name, type, x, z, layer, y = heightAt(land, x, z)) => ({ id, name: word(name), type, pos: [r2(x), r2(y), r2(z)], layer });
  const spot = SPOT.exec(id);
  if (spot) {
    const x = Number(spot[2]);
    const z = Number(spot[3]);
    if (!inLand(land, x, z)) return null;
    if (spot[1] === "ground") return at(classAt(land, x, z, edits), "ground", x, z, "terrain");
    return classAt(land, x, z, edits) === "building" ? at("painted building cell", "building cell", x, z, "mismatch") : null;
  }
  if (id.startsWith("m:")) {
    const mk = markerNow(land, edits, id.slice(2));
    return mk && { id, name: mk.label, type: `marker ${mk.category}`, pos: [r2(mk.x), r2(mk.y), r2(mk.z)], layer: `gp_${mk.category}`, detail: markerDetail(mk) };
  }
  const p = propNow(land, edits, id);
  if (p) return at(p.name, "prop", p.x, p.z, "props", p.y);
  const c = colliderNow(land, edits, id);
  if (c) {
    const owner = c.owner ? land.props.get(c.owner) : null;
    const layer = c.bare ? (c.kind === "building" ? "building" : "bare") : "colliders";
    return at(owner ? owner.name : c.kind || c.src, `collider (${colliderWords(c)}, radius ${r2(c.r)})`, c.x, c.z, layer);
  }
  if (land.bridges.has(id)) {
    const b = bridgeNow(land, edits, id);
    return b && at(b.kind, "bridge", b.x, b.z, "bridges", b.deckY);
  }
  for (const [map, type, layer] of [[land.graves, "grave", "graves"], [land.camps, "camp", "camps"], [land.pois, "place", "camps"], [land.signs, "sign", "signs"]]) {
    const it = map.get(id);
    if (it) return at(it.name || it.kind, type, it.x, it.z, layer);
  }
  const vector = vectorNow(land, edits, id);
  if (vector?.road) {
    const q = vector.points[Math.floor(vector.points.length / 2)];
    return at(`${vector.kind} road`, `road (${r2(vector.width)} m wide)`, q.x, q.z, "roads");
  }
  if (vector) {
    const n = vector.points.length || 1;
    return at(vector.kind, "cover", vector.points.reduce((s, q) => s + q.x, 0) / n, vector.points.reduce((s, q) => s + q.z, 0) / n, "cover");
  }
  return null;
}

/** A described thing as one line: "p12 boulder_a, prop, -270 0.1 21, layer props". */
export const pointerText = (it) => `${it.id} ${it.name}, ${it.type}, ${it.pos.join(" ")}, layer ${it.layer}${it.detail ? `: ${it.detail}` : ""}`;

// ---- making edits -----------------------------------------------------------------------------------
// Each one checks everything first, then changes `edits`, so a refused edit leaves nothing behind.

function place(land, x, z) {
  if (!isNum(x) || !isNum(z) || !inLand(land, x, z)) throw new Error("That place is not on the land.");
}

// A position of [x, z] (on the ground) or [x, y, z]. lift is how far above the ground it stays when y is left out.
export function landPosition(land, position, lift = 0) {
  if (!Array.isArray(position) || position.length < 2 || position.length > 3 || !position.every(isNum)) throw new Error('"position" is [x, z] or [x, y, z] in meters.');
  const x = position[0];
  const z = position[position.length - 1];
  place(land, x, z);
  const y = position.length === 3 ? position[1] : heightAt(land, x, z) + lift;
  if (Math.abs(y) > 2000) throw new Error('"position" y is too far.');
  return [r3(x), r3(y), r3(z)];
}

// Land things turn about y only, and scale the same in every direction.
function yawOf(rotation) {
  const [x, y, z] = numbers(rotation, "rotation", -36000, 36000);
  if (x || z) throw new Error("A land prop only turns about y: pass [0, degrees, 0].");
  return Math.round(((y * Math.PI) / 180) * 1e6) / 1e6;
}
function sizeOf(scale) {
  const [x, y, z] = numbers(scale, "scale", MIN_SCALE, MAX_SCALE);
  if (x !== y || y !== z) throw new Error("A land prop scales evenly: pass [s, s, s].");
  return x;
}

function needModel(land, name) {
  if (!land.models.has(name)) throw new Error(`${land.title} has no model "${word(name)}". Models: ${[...land.models.keys()].join(", ")}.`);
  return name;
}

// The stored difference for one of the snapshot's props, made when first needed, with what names it in the patch.
function propEdit(land, edits, id) {
  const base = land.props.get(id);
  if (!own(edits.props, id)) edits.props[id] = { name: base.name, ox: base.x, oz: base.z };
  return edits.props[id];
}
function colliderEdit(land, edits, id) {
  const base = land.colliders.get(id);
  if (!own(edits.colliders, id)) {
    edits.colliders[id] = { ox: base.x, oz: base.z, or: base.r, src: base.src, owner: base.owner ? land.props.get(base.owner)?.name ?? null : null };
  }
  return edits.colliders[id];
}

function needProp(land, edits, id) {
  const p = propNow(land, edits, id);
  if (!p) throw new Error(`No prop ${word(id)} on the land.`);
  return p;
}

function addedRoom(list) {
  if (list.length >= MAX_ADDED) throw new Error(`Edits can add at most ${MAX_ADDED} of these.`);
}

export function addProp(land, edits, { model, position, rotation, scale }) {
  needModel(land, model);
  const [x, y, z] = landPosition(land, position);
  const yaw = rotation === undefined ? 0 : yawOf(rotation);
  const size = scale === undefined ? 1 : sizeOf(scale);
  addedRoom(edits.addedProps);
  const id = "n" + edits.nextId++;
  edits.addedProps.push({ id, name: model, x, y, z, yaw, scale: size });
  return id;
}

function moveProp(land, edits, id, { position, rotation, scale }) {
  const p = needProp(land, edits, id);
  const next = {};
  if (position !== undefined) [next.x, next.y, next.z] = landPosition(land, position, p.y - heightAt(land, p.x, p.z));
  if (rotation !== undefined) next.yaw = yawOf(rotation);
  if (scale !== undefined) next.scale = sizeOf(scale);
  Object.assign(p.added ? edits.addedProps.find((a) => a.id === id) : propEdit(land, edits, id), next);
}

function moveCollider(land, edits, id, { position, radius }) {
  const c = colliderNow(land, edits, id);
  const next = {};
  if (position !== undefined) [next.x, , next.z] = landPosition(land, position);
  if (radius !== undefined) {
    if (!isNum(radius) || radius < 0.05 || radius > 50) throw new Error('"radius" is between 0.05 and 50 meters.');
    next.r = r3(radius);
  }
  Object.assign(c.added ? edits.addedColliders.find((a) => a.id === id) : colliderEdit(land, edits, id), next);
}

/** Moves, turns or sizes a prop, a collider or a bridge. */
export function updateItem(land, edits, id, { position, rotation, scale, radius }) {
  if (propNow(land, edits, id)) {
    if (radius !== undefined) throw new Error('"radius" is for collision circles.');
    if (position === undefined && rotation === undefined && scale === undefined) throw new Error("Pass what to change: position, rotation or scale.");
    moveProp(land, edits, id, { position, rotation, scale });
  } else if (colliderNow(land, edits, id)) {
    if (rotation !== undefined || scale !== undefined || (position === undefined && radius === undefined)) throw new Error("A collision circle takes position and radius.");
    moveCollider(land, edits, id, { position, radius });
  } else if (land.bridges.has(id)) {
    const b = bridgeNow(land, edits, id);
    const pieces = (b?.pieces || []).filter((p) => propNow(land, edits, p));
    if (!b || !pieces.length) throw new Error(`${id} has no deck pieces to move.`);
    if (rotation !== undefined || scale !== undefined || radius !== undefined || position === undefined) throw new Error("A bridge takes position only; turn or size its deck pieces one by one.");
    const [x, , z] = landPosition(land, position);
    const dy = position.length === 3 ? position[1] - b.deckY : 0;
    const moves = pieces.map((p) => {
      const now = propNow(land, edits, p);
      return [p, [now.x + x - b.x, now.y + dy, now.z + z - b.z]];
    });
    for (const [, to] of moves) place(land, to[0], to[2]);
    for (const [p, to] of moves) moveProp(land, edits, p, { position: to });
  } else {
    throw new Error(`${word(id)} can't be changed: only props, collision circles and bridges can.`);
  }
}

/** Removes a prop (and so its own circles), turns a circle off, or takes a bridge's deck away. */
export function removeItem(land, edits, id) {
  if (propNow(land, edits, id)) {
    const at = edits.addedProps.findIndex((p) => p.id === id);
    if (at >= 0) edits.addedProps.splice(at, 1);
    else propEdit(land, edits, id).removed = true;
  } else if (colliderNow(land, edits, id)) {
    setCollider(land, edits, id, false);
  } else if (land.bridges.has(id)) {
    const pieces = (land.bridges.get(id).pieces || []).filter((p) => propNow(land, edits, p));
    if (!pieces.length) throw new Error(`${id} has no deck pieces to remove.`);
    for (const p of pieces) removeItem(land, edits, p);
  } else {
    throw new Error(`${word(id)} can't be removed: only props, collision circles and bridges can.`);
  }
}

export function duplicateProp(land, edits, id, offset) {
  const p = needProp(land, edits, id);
  const [dx, dy, dz] = numbers(offset || [1.5, 0, 0], "offset", -2000, 2000);
  const x = p.x + dx;
  const z = p.z + dz;
  place(land, x, z);
  addedRoom(edits.addedProps);
  const copy = { id: "n" + edits.nextId++, name: p.name, x: r3(x), y: r3(heightAt(land, x, z) + p.y - heightAt(land, p.x, p.z) + dy), z: r3(z), yaw: p.yaw, scale: p.scale };
  edits.addedProps.push(copy);
  return copy.id;
}

export function replaceProp(land, edits, id, model) {
  const p = needProp(land, edits, id);
  needModel(land, model);
  if (p.added) edits.addedProps.find((a) => a.id === id).name = model;
  else propEdit(land, edits, id).model = model;
}

/** Turns a circle (or all of a prop's circles) on or off; returns their ids. */
export function setCollider(land, edits, id, on) {
  const ids = colliderNow(land, edits, id) ? [id] : (land.owned.get(id) || []).map((c) => c.id);
  if (!ids.length) throw new Error(`${word(id)} has no collision circle.`);
  for (const cid of ids) {
    const at = edits.addedColliders.findIndex((c) => c.id === cid);
    if (at >= 0) {
      if (!on) edits.addedColliders.splice(at, 1);
    } else colliderEdit(land, edits, cid).on = !!on;
  }
  return ids;
}

export function addCollider(land, edits, { x, z, r }) {
  place(land, x, z);
  if (!isNum(r) || r < 0.05 || r > 50) throw new Error('"r" is between 0.05 and 50 meters.');
  addedRoom(edits.addedColliders);
  const id = "nc" + edits.nextId++;
  edits.addedColliders.push({ id, x: r3(x), z: r3(z), r: r3(r) });
  return id;
}

// ---- the patch file ---------------------------------------------------------------------------------

/** The edits as a list of operations, each naming its target by id, model name and original place. */
export function opsOf(edits) {
  const ops = [];
  for (const [id, e] of Object.entries(edits.props)) {
    const who = { target: "prop", id, model: e.name, x: e.ox, z: e.oz };
    if (e.removed) ops.push({ op: "remove", ...who });
    if (e.model !== undefined) ops.push({ op: "replace", ...who, with: e.model });
    const to = {};
    for (const k of ["x", "y", "z", "yaw", "scale"]) if (e[k] !== undefined) to[k] = e[k];
    if (Object.keys(to).length) ops.push({ op: "move", ...who, to });
  }
  for (const p of edits.addedProps) ops.push({ op: "add", target: "prop", id: p.id, model: p.name, x: p.x, y: p.y, z: p.z, yaw: p.yaw, scale: p.scale });
  for (const [id, e] of Object.entries(edits.colliders)) {
    const who = { target: "collider", id, model: e.owner, src: e.src, x: e.ox, z: e.oz, r: e.or };
    if (e.on !== undefined) ops.push({ op: e.on ? "collider_on" : "collider_off", ...who });
    const to = {};
    for (const k of ["x", "z", "r"]) if (e[k] !== undefined) to[k] = e[k];
    if (Object.keys(to).length) ops.push({ op: "collider_move", ...who, to });
  }
  for (const c of edits.addedColliders) ops.push({ op: "collider_add", target: "collider", id: c.id, x: c.x, z: c.z, r: c.r, ...(c.shape ? { kind: c.kind, shape: c.shape } : {}) });
  if (edits.art) ops.push(artOp(edits.art));
  return [...ops, ...shapeOps(edits), ...markerOps(edits), ...waterOps(edits), ...(edits.unmatched || [])];
}

/**
 * The edits an operation list describes, on this export of the land. A target is found by its id when the model name and
 * original place still agree, else by model name and place. An operation with no target is kept aside (still in the file).
 */
export function editsFromOps(land, ops) {
  const edits = emptyEdits(land);
  const same = (a, b) => Math.abs(a - b) < 0.05;
  const findProp = (op) => {
    const fits = (p) => p && p.name === op.model && same(p.x, op.x) && same(p.z, op.z);
    const p = land.props.get(op.id);
    return fits(p) ? p : inCells(land.propCells, op.x, op.z, 1).find(fits);
  };
  const findCollider = (op) => {
    const fits = (c) => c && same(c.x, op.x) && same(c.z, op.z) && same(c.r, op.r);
    const c = land.colliders.get(op.id);
    return fits(c) ? c : inCells(land.colliderCells, op.x, op.z, 1).find(fits);
  };
  const numbersIn = (o, keys) => Object.fromEntries(keys.filter((k) => isNum(o?.[k])).map((k) => [k, o[k]]));
  for (const op of ops.slice(0, 20000)) {
    if (op?.op === "art") {
      const a = artFromOp(land, op);
      if (a) edits.art = a;
      else edits.unmatched.push(op);
      continue;
    }
    if (readWaterOp(land, edits, op)) continue;
    if (shapeFromOp(land, edits, op)) continue;
    if (markerFromOp(land, edits, op, (x, z) => heightAt(land, x, z))) continue;
    if (!op || typeof op !== "object" || !ITEM_ID.test(op.id) || !isNum(op.x) || !isNum(op.z)) continue;
    if (op.op === "add" && land.models.has(op.model) && /^n\d{1,6}$/.test(op.id) && isNum(op.y) && isNum(op.yaw) && op.scale > 0) {
      edits.addedProps.push({ id: op.id, name: op.model, x: op.x, y: op.y, z: op.z, yaw: op.yaw, scale: op.scale });
    } else if (op.op === "collider_add" && /^nc\d{1,6}$/.test(op.id) && op.r > 0) {
      edits.addedColliders.push({ id: op.id, x: op.x, z: op.z, r: op.r, ...(typeof op.shape === "string" && ITEM_ID.test(op.shape) ? { kind: word(op.kind), shape: op.shape } : {}) });
    } else if (["remove", "replace", "move"].includes(op.op) && findProp(op)) {
      const e = propEdit(land, edits, findProp(op).id);
      if (op.op === "remove") e.removed = true;
      else if (op.op === "replace" && land.models.has(op.with)) e.model = op.with;
      else if (op.op === "move") Object.assign(e, numbersIn(op.to, ["x", "y", "z", "yaw", "scale"]));
    } else if (["collider_on", "collider_off", "collider_move"].includes(op.op) && findCollider(op)) {
      const e = colliderEdit(land, edits, findCollider(op).id);
      if (op.op === "collider_move") Object.assign(e, numbersIn(op.to, ["x", "z", "r"]));
      else e.on = op.op === "collider_on";
    } else {
      edits.unmatched.push(op);
    }
  }
  for (const it of [...edits.addedProps, ...edits.addedColliders]) edits.nextId = Math.max(edits.nextId, Number(it.id.replace(/^\D+/, "")) + 1);
  return edits;
}

/** edits.json's text for a land. */
export const editsFile = (name, edits) => JSON.stringify({ format: 1, land: name, gameCommit: edits.gameCommit, ops: opsOf(edits) }, null, 1) + "\n";
