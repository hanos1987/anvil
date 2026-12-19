// Box select in 3D mode: the props and collision circles that a box (or a polygon, or a list of ids) picks on the open land.
// The picked list is part of the workspace view, not a history step (like selected3d): ws.state.selectedMany3d holds the ids.
// These are plain functions over land.mjs; registry.mjs and the viewport (studio-3d.js) use them.
import * as landmod from "./land.mjs";

export const MAX_SELECTED = 5000; // the most ids one selection holds
const MAX_CORNERS = 16; // the most corners a polygon takes
const LISTED = 50; // the ids the PM is shown (the rest are counted)
const MODES = ["replace", "add", "remove", "clear"];
const r2 = (n) => Math.round(n * 100) / 100;
const isNum = (n) => typeof n === "number" && Number.isFinite(n);
// Only these are picked: props (p, and n for added ones) and collision circles (c, and nc for added ones).
const PICKABLE = /^(p|n|c|nc)\d+$/;

/** Whether a collision circle is drawn with these layers on, as the viewport decides it (pick() in studio-3d-land.js). */
const circleShown = (layers, c) => c.on && (layers.colliders || (layers.bare && c.bare) || (layers.building && c.bare && c.kind === "building"));

/**
 * The part of the ground a pick covers: { x, z, radius, inside(x, z) }, where x, z, radius hold a circle that surely holds it all.
 * area is a rectangle {x, z, w, h} (x, z the corner with the smaller numbers; w east, h south) or a circle {x, z, radius};
 * polygon is 3 to 16 ground corners [[x, z], ...] (what a box dragged on the screen covers, on the ground).
 */
export function regionOf({ area, polygon }) {
  if (polygon !== undefined) {
    if (!Array.isArray(polygon) || polygon.length < 3 || polygon.length > MAX_CORNERS) throw new Error(`"polygon" takes 3 to ${MAX_CORNERS} corners.`);
    const pts = polygon.map((c) => {
      if (!Array.isArray(c) || c.length !== 2 || !c.every(isNum)) throw new Error('Each polygon corner is [x, z] in meters.');
      return { x: c[0], z: c[1] };
    });
    const xs = pts.map((p) => p.x);
    const zs = pts.map((p) => p.z);
    const [x0, x1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)];
    return {
      x: (x0 + x1) / 2,
      z: (z0 + z1) / 2,
      radius: Math.hypot(x1 - x0, z1 - z0) / 2 + 0.01,
      inside(x, z) {
        // Even-odd crossing test: a point is inside when a ray from it crosses the edges an odd number of times.
        let inside = false;
        for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
          const a = pts[i];
          const b = pts[j];
          if (a.z > z !== b.z > z && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) inside = !inside;
        }
        return inside;
      },
    };
  }
  if (!area || typeof area !== "object") throw new Error('Give "area" (a rectangle {x, z, w, h} or a circle {x, z, radius}).');
  if (area.radius !== undefined) {
    if (!isNum(area.x) || !isNum(area.z) || !isNum(area.radius) || area.radius <= 0 || area.radius > 500) throw new Error('A circle area is {x, z, radius} in meters, radius 0-500.');
    const r = area.radius;
    return { x: area.x, z: area.z, radius: r, inside: (x, z) => Math.hypot(x - area.x, z - area.z) <= r };
  }
  if (!isNum(area.x) || !isNum(area.z) || !isNum(area.w) || !isNum(area.h) || area.w <= 0 || area.h <= 0 || area.w > 1000 || area.h > 1000) {
    throw new Error('A rectangle area is {x, z, w, h} in meters, w and h 0-1000.');
  }
  const [x0, z0, x1, z1] = [area.x, area.z, area.x + area.w, area.z + area.h];
  return {
    x: (x0 + x1) / 2,
    z: (z0 + z1) / 2,
    radius: Math.hypot(area.w, area.h) / 2 + 0.01,
    inside: (x, z) => x >= x0 && x <= x1 && z >= z0 && z <= z1,
  };
}

/** The ids of the props and collision circles inside a region, as they are now (layers that are off pick nothing). */
export function pickArea(land, edits, layers, spec) {
  const reg = regionOf(spec);
  const { props, colliders } = landmod.near(land, edits, reg.x, reg.z, reg.radius);
  const picked = [];
  if (layers.props) for (const p of props) if (reg.inside(p.x, p.z)) picked.push(p.id);
  for (const c of colliders) if (circleShown(layers, c) && reg.inside(c.x, c.z)) picked.push(c.id);
  return picked;
}

/** The ids given, checked: each must be a prop or a collision circle on the open land now. */
export function pickIds(land, edits, ids) {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_SELECTED) throw new Error(`"ids" takes 1 to ${MAX_SELECTED} ids.`);
  for (const id of ids) {
    if (typeof id !== "string" || !PICKABLE.test(id)) throw new Error(`${String(id).slice(0, 40)} is not a prop or a collision circle id (like p12 or c45).`);
    const it = landmod.describe(land, edits, id);
    if (!it || !/^(prop|collider)\b/.test(it.type)) throw new Error(`No prop or collision circle has the id ${id} on the land now.`);
  }
  return [...new Set(ids)];
}

/** The picked list after a mode: replace, add, remove or clear. Refuses a list over MAX_SELECTED. */
export function combine(current, picked, mode) {
  if (!MODES.includes(mode)) throw new Error(`"mode" is one of: ${MODES.join(", ")}.`);
  let next;
  if (mode === "clear") next = [];
  else if (mode === "replace") next = [...new Set(picked)];
  else if (mode === "add") next = [...new Set([...current, ...picked])];
  else {
    const drop = new Set(picked);
    next = current.filter((id) => !drop.has(id));
  }
  if (next.length > MAX_SELECTED) throw new Error(`A selection holds at most ${MAX_SELECTED} things.`);
  return next;
}

/** The selection in a few lines: the count, the kinds, and the first ids. Gone ids (removed from the land) are counted apart. */
export function selectionText(ids, land, edits) {
  if (!ids.length) return "Box selection: nothing selected.";
  const kinds = new Map();
  for (const id of ids) {
    const it = land ? landmod.describe(land, edits, id) : null;
    const kind = land ? (it ? it.type.split(" ")[0] : "gone") : "not counted (no land open)";
    kinds.set(kind, (kinds.get(kind) || 0) + 1);
  }
  const by = [...kinds].map(([kind, n]) => `${n} ${kind}`).join(", ");
  const shown = ids.slice(0, LISTED).join(", ");
  const more = ids.length > LISTED ? `, and ${ids.length - LISTED} more` : "";
  return `Box selection: ${ids.length} things (${by}). Ids: ${shown}${more}.`;
}

/** Where each picked thing is now, as [x, y, z] in meters, for the viewport to highlight. Gone ids are skipped. */
export function marks(land, edits, ids) {
  const out = [];
  for (const id of ids) {
    const it = landmod.describe(land, edits, id);
    if (it && /^(prop|collider)\b/.test(it.type)) out.push(it.pos.map(r2));
  }
  return out;
}
