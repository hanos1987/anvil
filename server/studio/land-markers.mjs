// Gameplay markers of a land: the map lead's gameplay.json, the things that make the game run (where people are, what can be
// interacted with, where mobs spawn, triggers, events, pickups, quests, shops, bosses). Each is a point, or a zone (corners
// [[x, z], ...]) with or without a radius. The file is read leniently here. Studio's edits (edits.markers for the file's markers,
// edits.addedMarkers for new ones) go to edits.json as marker_* operations, the same way the props' do. Nothing here changes the game.
import { createHash } from "node:crypto";

export const GP_CATEGORIES = ["npc", "interact", "spawn", "trigger", "event", "pickup", "spawnpoint", "boss", "quest", "shop", "other"];
export const GP_LAYERS = GP_CATEGORIES.map((c) => `gp_${c}`);
export const MARKER_ACTIONS = ["move", "set", "add", "delete", "restore"];
const MAX_MARKERS = 20000; // in the file
const MAX_ADDED = 2000; // added by edits
const MAX_INFO = 4096; // bytes of JSON in one marker's info
const MAX_CORNERS = 500; // corners of one zone
const MAX_RADIUS = 2000; // metres
const MAX_HEIGHT = 2000; // metres either way
const MARGIN = 50; // metres past the land's edge a marker may sit
const MARKER_ID = /^(?!__proto__$|constructor$|prototype$)[A-Za-z0-9_:.-]{1,80}$/;
const NEW_ID = /^m_new(\d{1,6})$/;
const SET_KEYS = ["x", "y", "z", "radius", "shape", "facing", "label", "kind", "category"];

const isNum = (n) => typeof n === "number" && Number.isFinite(n);
const r2 = (n) => Math.round(n * 100) / 100;
const r3 = (n) => Math.round(n * 1000) / 1000;
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const plain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const word = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029[\]]+/g, " ").trim().slice(0, max);
const fail = (text) => {
  throw new Error(text);
};
const sizeOf = (info) => Buffer.byteLength(JSON.stringify(info));

// The box a marker may sit in: the land and a margin past its edge.
export function boundsOf(land) {
  const { origin, sizeM } = land.d;
  return { x0: origin.x - MARGIN, z0: origin.z - MARGIN, x1: origin.x + sizeM + MARGIN, z1: origin.z + sizeM + MARGIN };
}
const within = (b, x, z) => x >= b.x0 && x <= b.x1 && z >= b.z0 && z <= b.z1;

// Zone corners on the land: at least 3 and at most MAX_CORNERS. Null when they are not.
function cornersOf(b, raw) {
  if (!Array.isArray(raw) || raw.length < 3 || raw.length > MAX_CORNERS) return null;
  const out = [];
  for (const p of raw) {
    if (!Array.isArray(p) || p.length !== 2 || !isNum(p[0]) || !isNum(p[1]) || !within(b, p[0], p[1])) return null;
    out.push([r3(p[0]), r3(p[1])]);
  }
  return out;
}

// Whether (x, z) is inside the zone's corners (ray casting).
function inZone(corners, x, z) {
  let inside = false;
  for (let i = 0, j = corners.length - 1; i < corners.length; j = i++) {
    const [ax, az] = corners[i];
    const [bx, bz] = corners[j];
    if (az > z !== bz > z && x < ((bx - ax) * (z - az)) / (bz - az) + ax) inside = !inside;
  }
  return inside;
}

const areaOf = (corners) => {
  let s = 0;
  for (let i = 0; i < corners.length; i++) {
    const [ax, az] = corners[i];
    const [bx, bz] = corners[(i + 1) % corners.length];
    s += ax * bz - bx * az;
  }
  return Math.abs(s) / 2;
};

// One marker from a row (of the file, or a marker_add), tidied; null when it cannot be used. ground gives the height when y is not a number.
function markerOf(row, b, ground) {
  if (!plain(row) || typeof row.id !== "string" || !MARKER_ID.test(row.id)) return null;
  if (!isNum(row.x) || !isNum(row.z) || !within(b, row.x, row.z)) return null;
  const info = row.info === undefined || row.info === null ? {} : row.info;
  if (!plain(info) || sizeOf(info) > MAX_INFO) return null;
  return {
    id: row.id,
    category: GP_CATEGORIES.includes(row.category) ? row.category : "other",
    kind: word(row.kind, 60),
    label: word(row.label, 120),
    x: r3(row.x),
    y: r3(isNum(row.y) ? row.y : ground(row.x, row.z)),
    z: r3(row.z),
    radius: isNum(row.radius) && row.radius > 0 && row.radius <= MAX_RADIUS ? r3(row.radius) : null,
    shape: row.shape === null || row.shape === undefined ? null : cornersOf(b, row.shape),
    facing: isNum(row.facing) ? r3(row.facing) : null,
    source: word(row.source, 60),
    info,
  };
}

/** The markers of a gameplay.json's list, read leniently: a row that cannot be used is dropped and counted. */
export function readMarkers(rows, b, ground) {
  const list = [];
  const seen = new Set();
  let dropped = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const m = list.length < MAX_MARKERS ? markerOf(row, b, ground) : null;
    if (!m || seen.has(m.id)) dropped++;
    else {
      seen.add(m.id);
      list.push(m);
    }
  }
  return { list, dropped };
}

// The info with a delta applied: a null value in the delta removes its key. A new object.
function infoWith(info, delta) {
  const out = { ...info };
  for (const [k, v] of Object.entries(delta)) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

const checkInfo = (info) => {
  if (sizeOf(info) > MAX_INFO) fail(`A marker's info is at most ${MAX_INFO / 1024} KB of JSON.`);
  return info;
};

// A file marker with its edit applied (e is the edit, or null).
function applied(base, e) {
  if (!e) return { ...base, edited: false };
  const m = { ...base, info: { ...base.info }, edited: true };
  for (const k of SET_KEYS) if (e[k] !== undefined) m[k] = e[k];
  if (e.info) m.info = infoWith(m.info, e.info);
  return m;
}

const editOf = (edits, id) => (edits?.markers && own(edits.markers, id) ? edits.markers[id] : null);

/** One marker as it is now (edits applied), or null when there is none. */
export function markerNow(land, edits, id) {
  const added = (edits?.addedMarkers ?? []).find((a) => a.id === id);
  if (added) return { ...added, info: { ...added.info }, edited: true };
  const base = land.markers.get(id);
  if (!base) return null;
  const e = editOf(edits, id);
  return e?.removed ? null : applied(base, e);
}

function listNow(land, edits) {
  const out = [];
  for (const base of land.markerList) {
    const e = editOf(edits, base.id);
    if (!e?.removed) out.push(applied(base, e));
  }
  for (const a of edits?.addedMarkers ?? []) out.push({ ...a, info: { ...a.info }, edited: true });
  return out;
}

// The effective list is kept per land and per edits object (a change makes a new edits object), so the pages' copy is cheap.
const cache = new WeakMap();
function listFor(land, edits) {
  const had = cache.get(land);
  if (had && had.edits === edits) return had;
  const list = listNow(land, edits);
  const key = list.length ? createHash("sha1").update(JSON.stringify(list)).digest("hex").slice(0, 12) : "";
  const out = { edits, list, key };
  cache.set(land, out);
  return out;
}

/** Every marker as it is now (the file's with the edits, then the added ones), each with edited. */
export const markerList = (land, edits) => listFor(land, edits).list;

/** The pages' copy: null when the land has no markers, else the key (changes with any edit), the categories and the list. */
export function markersPage(land, edits) {
  const { list, key } = listFor(land, edits);
  return list.length ? { key, categories: GP_CATEGORIES, list } : null;
}

/** The markers the edits change, by id (null for a removed one), as the page draws changes. */
export function markerChanges(land, edits) {
  const out = {};
  for (const id of Object.keys(edits?.markers ?? {})) {
    const m = markerNow(land, edits, id);
    out[id] = m && { category: m.category, kind: m.kind, label: m.label, x: m.x, y: m.y, z: m.z, radius: m.radius, shape: m.shape, facing: m.facing, info: m.info };
  }
  for (const a of edits?.addedMarkers ?? []) out[a.id] = { category: a.category, kind: a.kind, label: a.label, x: a.x, y: a.y, z: a.z, radius: a.radius, shape: a.shape, facing: a.facing, info: a.info };
  return out;
}

/** How many marker edits there are (removals, changes and added markers). */
export const markerCount = (edits) => Object.keys(edits?.markers ?? {}).length + (edits?.addedMarkers ?? []).length;

const countText = (list) => {
  const n = {};
  for (const m of list) n[m.category] = (n[m.category] || 0) + 1;
  return GP_CATEGORIES.filter((c) => n[c]).map((c) => `${c} ${n[c]}`).join(", ");
};

/** The markers in one line for the land summary; "" when the land has none. */
export function markersSummary(land, edits) {
  const list = markerList(land, edits);
  const dropped = land.gameplayDropped ?? 0;
  if (!list.length && !dropped) return "";
  return `Gameplay markers: ${list.length}${list.length ? ` (${countText(list)})` : ""}${dropped ? `. Left out of gameplay.json: ${dropped}` : ""}.`;
}

/** The markers a point reaches: a zone when the point is inside it, a radius marker within its radius, a point marker within reach metres. */
export function markersNear(list, x, z, reach = 3) {
  return list.filter((m) => (m.shape ? inZone(m.shape, x, z) : Math.hypot(m.x - x, m.z - z) <= (m.radius ?? reach)));
}

/** The markers whose place is within r metres of (x, z). */
export const markersAround = (list, x, z, r) => list.filter((m) => Math.hypot(m.x - x, m.z - z) <= r);

// The marker as the pointer text and the popup read it: kind, radius or zone, facing, source and the info.
export function markerDetail(m) {
  const bits = [];
  if (m.kind) bits.push(m.kind);
  if (m.radius !== null) bits.push(`radius ${r2(m.radius)} m`);
  if (m.shape) bits.push(`zone of ${m.shape.length} corners, ${r2(areaOf(m.shape))} m2`);
  if (m.facing !== null) bits.push(`facing ${r2(m.facing)} deg`);
  bits.push(`source ${m.source || "none"}`);
  const info = Object.entries(m.info).map(([k, v]) => `${k} ${typeof v === "string" ? v : JSON.stringify(v)}`);
  bits.push(info.length ? `info ${info.join("; ")}` : "no info");
  if (m.edited) bits.push("edited");
  return bits.join(", ");
}

const head = (m) => [`m:${m.id}`, m.category, m.kind, m.label ? `"${m.label}"` : ""].filter(Boolean).join(" ");
const at = (m) => `${r2(m.x)}, ${r2(m.y)}, ${r2(m.z)}`;

// One marker in one line for 3d_markers: id, category, kind, label, place, then radius or zone, facing and edits.
function lineOf(m) {
  const more = [];
  if (m.radius !== null) more.push(`radius ${r2(m.radius)} m`);
  if (m.shape) more.push(`zone of ${m.shape.length} corners, ${r2(areaOf(m.shape))} m2`);
  if (m.facing !== null) more.push(`facing ${r2(m.facing)} deg`);
  if (m.edited) more.push("edited");
  return `${head(m)} at ${at(m)}${more.length ? `, ${more.join(", ")}` : ""}`;
}

// Which markers an area filter takes: a rectangle {x, z, w, h} (x, z the corner with the smaller numbers) or a circle {x, z, radius}.
function areaFilter(area) {
  if (area === undefined) return null;
  if (!plain(area)) fail(`"area" is a rectangle {x, z, w, h} or a circle {x, z, radius}, in meters.`);
  if (area.radius !== undefined) {
    if (!isNum(area.x) || !isNum(area.z) || !(area.radius > 0)) fail(`A circle area takes x, z and a radius above 0.`);
    return (m) => Math.hypot(m.x - area.x, m.z - area.z) <= area.radius;
  }
  if (!isNum(area.x) || !isNum(area.z) || !(area.w > 0) || !(area.h > 0)) fail(`A rectangle area takes x, z (the corner with the smaller numbers) and w, h above 0.`);
  return (m) => m.x >= area.x && m.x <= area.x + area.w && m.z >= area.z && m.z <= area.z + area.h;
}

/** 3d_markers: the markers that match the filters, one line each with a count per category; id gives one marker in full. */
export function markersText(list, input = {}) {
  if (input.id !== undefined) {
    const id = String(input.id).replace(/^m:/, "");
    const m = list.find((x) => x.id === id);
    if (!m) fail(`No marker m:${id} on the land. List them with 3d_markers.`);
    const lines = [`${lineOf(m)}.`, `Source ${m.source || "none"}. Info ${JSON.stringify(m.info)}.`];
    if (m.shape) lines.push(`Zone corners ${JSON.stringify(m.shape)}.`);
    return lines.join("\n");
  }
  if (input.category !== undefined && !GP_CATEGORIES.includes(input.category)) fail(`The categories are: ${GP_CATEGORIES.join(", ")}.`);
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) fail(`"limit" is 1 to 500.`);
  if (!list.length) return "This land has no gameplay markers (no gameplay.json, or no usable marker in it).";
  const inArea = areaFilter(input.area);
  const text = input.text === undefined ? null : String(input.text).toLowerCase();
  const hits = list.filter(
    (m) =>
      (input.category === undefined || m.category === input.category) &&
      (!inArea || inArea(m)) &&
      (text === null || [m.id, m.label, m.kind, JSON.stringify(m.info)].join(" ").toLowerCase().includes(text)),
  );
  const lines = [`${hits.length} of ${list.length} markers match. By category: ${countText(hits) || "none"}.`];
  for (const m of hits.slice(0, limit)) lines.push(`  ${lineOf(m)}`);
  if (hits.length > limit) lines.push(`  and ${hits.length - limit} more (raise limit, up to 500, or narrow the filter).`);
  return lines.join("\n");
}

// ---- making edits -------------------------------------------------------------------------------------

function ensure(edits) {
  edits.markers ??= {};
  edits.addedMarkers ??= [];
  edits.nextMarker ??= 1;
}

// The fields of a set, checked: only those given come back. A null clears radius, shape or facing; info is a delta where
// a null value removes its key. x, y and z (a place) are in the patch's sets; 3d_marker_edit takes them through move.
function setOf(b, set) {
  const out = {};
  if (set.x !== undefined || set.z !== undefined) {
    if (!isNum(set.x) || !isNum(set.z) || !within(b, set.x, set.z)) fail(`"x" and "z" are meters on the land.`);
    out.x = r3(set.x);
    out.z = r3(set.z);
  }
  if (set.y !== undefined) {
    if (!isNum(set.y) || Math.abs(set.y) > MAX_HEIGHT) fail(`"y" is meters, up to ${MAX_HEIGHT} either way.`);
    out.y = r3(set.y);
  }
  if (set.radius !== undefined) {
    if (set.radius !== null && !(isNum(set.radius) && set.radius > 0 && set.radius <= MAX_RADIUS)) fail(`"radius" is a size in meters, up to ${MAX_RADIUS}, or null for none.`);
    out.radius = set.radius === null ? null : r3(set.radius);
  }
  if (set.shape !== undefined) {
    out.shape = set.shape === null ? null : cornersOf(b, set.shape);
    if (set.shape !== null && !out.shape) fail(`"shape" is 3 to ${MAX_CORNERS} corners [[x, z], ...] on the land, or null for a point.`);
  }
  if (set.facing !== undefined) {
    if (set.facing !== null && !isNum(set.facing)) fail(`"facing" is degrees, or null for none.`);
    out.facing = set.facing === null ? null : r3(set.facing);
  }
  for (const k of ["label", "kind"]) {
    if (set[k] === undefined) continue;
    if (typeof set[k] !== "string") fail(`"${k}" is text.`);
    out[k] = word(set[k], k === "label" ? 120 : 60);
  }
  if (set.category !== undefined) {
    if (!GP_CATEGORIES.includes(set.category)) fail(`"category" is one of: ${GP_CATEGORIES.join(", ")}.`);
    out.category = set.category;
  }
  if (set.info !== undefined) {
    if (!plain(set.info)) fail(`"info" is an object of keys and values.`);
    for (const k of Object.keys(set.info)) if (!MARKER_ID.test(k) || k.length > 60) fail(`An info key is 1 to 60 letters, numbers or _ - . : (${word(k, 20)}).`);
    // An empty text is how a key is removed from the tool (a null is the same, in the patch file).
    out.info = Object.fromEntries(Object.entries(set.info).map(([k, v]) => [k, v === "" ? null : v]));
  }
  return out;
}

// Stores checked fields on a marker: a new one changes in place, a file marker gets its edit (made when first needed).
function storeFields(land, edits, id, fields) {
  const { info, ...rest } = fields;
  const added = edits.addedMarkers.find((a) => a.id === id);
  if (added) {
    Object.assign(added, rest);
    if (info) added.info = infoWith(added.info, info);
    checkInfo(added.info);
    return;
  }
  const e = own(edits.markers, id) ? edits.markers[id] : (edits.markers[id] = {});
  Object.assign(e, rest);
  if (info) e.info = { ...(e.info ?? {}), ...info };
  checkInfo(applied(land.markers.get(id), e).info);
}

function nextId(land, edits) {
  let n = edits.nextMarker;
  while (land.markers.has(`m_new${n}`) || edits.addedMarkers.some((a) => a.id === `m_new${n}`)) n++;
  edits.nextMarker = n + 1;
  return `m_new${n}`;
}

function addMarker(land, edits, input, ground, b) {
  if (!GP_CATEGORIES.includes(input.category)) fail(`"category" is one of: ${GP_CATEGORIES.join(", ")}.`);
  if (typeof input.kind !== "string" || typeof input.label !== "string") fail(`"kind" and "label" are text.`);
  if (!isNum(input.x) || !isNum(input.z) || !within(b, input.x, input.z)) fail(`"x" and "z" are meters on the land.`);
  if (edits.addedMarkers.length >= MAX_ADDED) fail(`Edits can add at most ${MAX_ADDED} markers.`);
  const set = setOf(b, input);
  const id = nextId(land, edits);
  const m = {
    id,
    category: input.category,
    kind: word(input.kind, 60),
    label: word(input.label, 120),
    x: r3(input.x),
    y: r3(ground(input.x, input.z)),
    z: r3(input.z),
    radius: set.radius ?? null,
    shape: set.shape ?? null,
    facing: set.facing ?? null,
    source: "studio",
    info: checkInfo(infoWith({}, set.info ?? {})),
  };
  edits.addedMarkers.push(m);
  return `Added marker ${id} (m:${id}), ${m.category} "${m.label}" at ${at(m)}.`;
}

function moveMarker(land, edits, cur, input, b, ground) {
  if (!isNum(input.x) || !isNum(input.z) || !within(b, input.x, input.z)) fail(`"x" and "z" are meters on the land.`);
  if (input.y !== undefined && !(isNum(input.y) && Math.abs(input.y) <= MAX_HEIGHT)) fail(`"y" is meters, up to ${MAX_HEIGHT} either way.`);
  const fields = { x: r3(input.x), y: r3(input.y ?? ground(input.x, input.z)), z: r3(input.z) };
  if (cur.shape) {
    const dx = input.x - cur.x;
    const dz = input.z - cur.z;
    fields.shape = cornersOf(b, cur.shape.map(([px, pz]) => [px + dx, pz + dz]));
    if (!fields.shape) fail("The zone would reach past the land's edge: move the marker less far.");
  }
  storeFields(land, edits, cur.id, fields);
  return `Moved m:${cur.id} to ${at(fields)}${cur.shape ? ", zone with it" : ""}.`;
}

function setMarker(land, edits, cur, input, b) {
  if (input.x !== undefined || input.y !== undefined || input.z !== undefined) fail(`To change a place use move.`);
  const fields = setOf(b, input);
  if (!Object.keys(fields).length) fail("Pass what to change: radius, shape, facing, label, kind, category or info.");
  storeFields(land, edits, cur.id, fields);
  return `Changed m:${cur.id}: ${Object.keys(fields).join(", ")}.`;
}

function deleteMarker(land, edits, id) {
  if (edits.addedMarkers.some((a) => a.id === id)) {
    edits.addedMarkers = edits.addedMarkers.filter((a) => a.id !== id);
    return `Deleted m:${id}.`;
  }
  edits.markers[id] = { removed: true };
  return `Deleted m:${id}. Restore brings it back.`;
}

function restoreMarker(land, edits, id) {
  if (edits.addedMarkers.some((a) => a.id === id)) fail(`${id} is a new marker: delete it instead.`);
  if (!land.markers.has(id)) fail(`No marker m:${id} in the land's file.`);
  if (!own(edits.markers, id)) fail(`m:${id} has no edits to drop.`);
  delete edits.markers[id];
  return `Restored m:${id} to the file.`;
}

/**
 * One 3d_marker_edit action on the open land's edits, as text. ground(x, z) is the height there (y defaults to it).
 * The caller makes it one named step; a refused action throws and leaves edits as they were (the caller works on a copy).
 */
export function markerEdit(land, edits, input, ground) {
  ensure(edits);
  const action = input?.action;
  if (!MARKER_ACTIONS.includes(action)) fail(`The actions are: ${MARKER_ACTIONS.join(", ")}.`);
  const b = boundsOf(land);
  if (action === "add") return addMarker(land, edits, input, ground, b);
  const id = typeof input.id === "string" ? input.id.replace(/^m:/, "") : "";
  if (!MARKER_ID.test(id)) fail(`A marker id is like npc_mara or m:npc_mara.`);
  if (action === "restore") return restoreMarker(land, edits, id);
  const cur = markerNow(land, edits, id);
  if (!cur) fail(`No marker m:${id} on the land. List them with 3d_markers.`);
  if (action === "delete") return deleteMarker(land, edits, id);
  if (action === "move") return moveMarker(land, edits, cur, input, b, ground);
  return setMarker(land, edits, cur, input, b);
}

/** The history step's name for one 3d_marker_edit call. */
export function markerLabel(input) {
  const id = word(input?.id, 80).replace(/^m:/, "");
  switch (input?.action) {
    case "move":
      return `Move marker ${id}`;
    case "set":
      return `Edit marker ${id}`;
    case "add":
      return `Add marker "${word(input.label, 40)}"`;
    case "delete":
      return `Delete marker ${id}`;
    case "restore":
      return `Restore marker ${id}`;
    default:
      return `Marker ${word(input?.action, 20)}`;
  }
}

// ---- the patch file ------------------------------------------------------------------------------------

/** The marker edits as patch operations: a removal, a change of a file marker, or an added marker in full. */
export function markerOps(edits) {
  const ops = [];
  for (const [id, e] of Object.entries(edits?.markers ?? {})) {
    if (e.removed) {
      ops.push({ op: "marker_remove", id });
      continue;
    }
    const set = {};
    for (const k of [...SET_KEYS, "info"]) if (e[k] !== undefined) set[k] = e[k];
    if (Object.keys(set).length) ops.push({ op: "marker_set", id, set });
  }
  for (const m of edits?.addedMarkers ?? []) ops.push({ op: "marker_add", marker: m });
  return ops;
}

/**
 * Reads one marker operation from a patch file into the edits. Returns false when the operation is not a marker one. A marker one
 * that finds no marker on this export is kept aside (unmatched) and still counts as read.
 */
export function markerFromOp(land, edits, op, ground) {
  if (typeof op?.op !== "string" || !op.op.startsWith("marker_")) return false;
  ensure(edits);
  if (!applyMarkerOp(land, edits, op, ground)) edits.unmatched.push(op);
  return true;
}

function applyMarkerOp(land, edits, op, ground) {
  const b = boundsOf(land);
  if (op.op === "marker_add") {
    const m = markerOf(op.marker, b, ground);
    if (!m || edits.addedMarkers.length >= MAX_ADDED || land.markers.has(m.id) || edits.addedMarkers.some((a) => a.id === m.id)) return false;
    edits.addedMarkers.push(m);
    const n = NEW_ID.exec(m.id);
    if (n) edits.nextMarker = Math.max(edits.nextMarker, Number(n[1]) + 1);
    return true;
  }
  if (typeof op.id !== "string" || !MARKER_ID.test(op.id)) return false;
  const added = edits.addedMarkers.some((a) => a.id === op.id);
  if (op.op === "marker_remove") {
    if (added) edits.addedMarkers = edits.addedMarkers.filter((a) => a.id !== op.id);
    else if (land.markers.has(op.id)) edits.markers[op.id] = { removed: true };
    else return false;
    return true;
  }
  if (op.op !== "marker_set") return false;
  let fields;
  try {
    fields = setOf(b, op.set ?? {});
    if (!added && (!land.markers.has(op.id) || editOf(edits, op.id)?.removed)) return false;
    storeFields(land, edits, op.id, fields);
  } catch {
    return false;
  }
  return true;
}
