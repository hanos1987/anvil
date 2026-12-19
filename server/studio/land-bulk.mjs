// Anvil: bulk changes to the open land (the 3d_bulk command): move, delete, resize or count many props or collision circles at
// once. Items are picked by id or by an area, then filtered by model, kind or src. Each one is changed by its id through
// updateItem or removeItem from land.mjs, so the patch holds the same kinds of op as the single-item tools. The registry runs
// this as one history step. Nothing is written here: apply() changes the edits it is given, so the caller passes a copy (editLand does).

import { propNow, colliderNow, near, updateItem, removeItem } from "./land.mjs";
import { cleanName } from "./scene.mjs";

export const MAX_BULK = 5000; // items per call: the ids sent, or the matches
const MAX_M = 2000; // meters: a coordinate, an area side or radius, an offset
const SHOWN = 20; // ids told back
const ACTIONS = ["move", "delete", "resize", "count"];
const TARGETS = ["prop", "collider"];
const FIELDS = ["action", "target", "ids", "area", "model", "kind", "src", "offset", "scale", "radius_factor", "to", "dry_run"];
const AREA_FIELDS = ["x", "z", "w", "h", "radius"];
const ID = /^[A-Za-z0-9_:.-]{1,80}$/;
const PAST = { move: "Moved", delete: "Deleted", resize: "Resized" };

const isNum = (n) => typeof n === "number" && Number.isFinite(n);
const given = (v) => v !== undefined && v !== null;
const word = (v) => String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, 80);
const tooMany = () => `More than ${MAX_BULK} match; narrow the area or send fewer ids.`;

// {x, z, radius} or {x, z, w, h}: meters on the land, x east and z south.
function checkArea(area) {
  if (!area || typeof area !== "object" || Array.isArray(area)) throw new Error('"area" is {x, z, w, h} or {x, z, radius}, in meters.');
  const extra = Object.keys(area).find((k) => !AREA_FIELDS.includes(k));
  if (extra !== undefined) throw new Error(`Unknown area field "${word(extra)}".`);
  if (!isNum(area.x) || !isNum(area.z) || Math.abs(area.x) > MAX_M || Math.abs(area.z) > MAX_M) throw new Error(`"area" x and z are meters on the land, within ${MAX_M} of 0.`);
  if (given(area.radius)) {
    if (given(area.w) || given(area.h)) throw new Error('"area" is a circle {x, z, radius} or a rectangle {x, z, w, h}, not both.');
    if (!isNum(area.radius) || area.radius <= 0 || area.radius > MAX_M) throw new Error(`"area" radius is above 0 and up to ${MAX_M} meters.`);
    return { x: area.x, z: area.z, radius: area.radius };
  }
  const side = (v) => isNum(v) && v > 0 && v <= MAX_M;
  if (!side(area.w) || !side(area.h)) throw new Error(`"area" is {x, z, w, h} with sides above 0 and up to ${MAX_M} meters, or {x, z, radius}.`);
  return { x: area.x, z: area.z, w: area.w, h: area.h };
}

// ids: "selection" (or ["selection"]) means the items the owner box-selected, passed in as selection.
const picksSelection = (ids) => ids === "selection" || (Array.isArray(ids) && ids.length === 1 && ids[0] === "selection");

/** The input checked and tidied, or the one sentence that says what is wrong with it. */
export function checkInput(input, selection = []) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Input must be an object.");
  const extra = Object.keys(input).find((k) => !FIELDS.includes(k));
  if (extra !== undefined) throw new Error(`Unknown field "${word(extra)}".`);
  const { action, target, ids: asked, area, model, kind, src, offset, scale, radius_factor: factor, to, dry_run: dry } = input;
  if (!ACTIONS.includes(action)) throw new Error('"action" is move, delete, resize or count.');
  if (!TARGETS.includes(target)) throw new Error('"target" is prop or collider.');
  if (given(asked) === given(area)) throw new Error("Give ids or area, exactly one, to pick the items.");
  if (given(dry) && typeof dry !== "boolean") throw new Error('"dry_run" is true or false.');
  const spec = { action, target, dry: dry === true || action === "count" };
  if (given(asked)) {
    const ids = picksSelection(asked) ? selection : asked;
    if (picksSelection(asked) && !ids.length) throw new Error("Nothing is box-selected: box-select items in 3D first, or give ids.");
    if (!Array.isArray(ids) || !ids.length) throw new Error('"ids" is a list of one or more ids.');
    if (ids.length > MAX_BULK) throw new Error(tooMany());
    const bad = ids.find((id) => typeof id !== "string" || !ID.test(id));
    if (bad !== undefined) throw new Error(`"${word(bad)}" is not an id: letters, numbers, and _ : . - only, up to 80.`);
    spec.ids = [...new Set(ids)];
  } else {
    spec.area = checkArea(area);
  }
  if (given(model)) {
    if (target === "collider") throw new Error('"model" is for props.');
    const names = Array.isArray(model) ? model : [model];
    if (!names.length || names.length > 50 || names.some((m) => typeof m !== "string" || !m || m.length > 60)) throw new Error('"model" is one model name, or a list of up to 50.');
    spec.names = names;
  }
  if (given(kind)) {
    if (target === "prop") throw new Error('"kind" is for collision circles.');
    if (typeof kind !== "string" || !kind) throw new Error('"kind" is a name, like woods or water.');
    spec.kind = kind;
  }
  if (given(src)) {
    if (target === "prop") throw new Error('"src" is for collision circles.');
    if (typeof src !== "string" || !src) throw new Error('"src" is a name, like edge or prop.');
    spec.src = src;
  }
  const sized = [["scale", scale], ["radius_factor", factor], ["to", to]].filter(([, v]) => given(v));
  if (action !== "move" && given(offset)) throw new Error('"offset" is for move.');
  if (action !== "resize" && sized.length) throw new Error(`"${sized[0][0]}" is for resize.`);
  if (action === "move") {
    if (!given(offset)) throw new Error('Move needs "offset": [dx, dz] in meters, or [dx, dy, dz] for props.');
    if (!Array.isArray(offset) || (offset.length !== 2 && offset.length !== 3) || !offset.every((v) => isNum(v) && Math.abs(v) <= MAX_M)) {
      throw new Error(`"offset" is [dx, dz] (or [dx, dy, dz] for props) in meters, each up to ${MAX_M}.`);
    }
    if (offset.length === 3 && target === "collider") throw new Error("A collision circle moves in x and z only: pass [dx, dz].");
    spec.offset = offset;
  }
  if (action === "resize") {
    if (sized.length !== 1) throw new Error('Resize takes one of "scale" (props), "radius_factor" (circles) or "to".');
    const [key, value] = sized[0];
    if (!isNum(value) || value <= 0) throw new Error(`"${key}" is a number above 0.`);
    if (key === "scale" && target === "collider") throw new Error('Collision circles resize by "radius_factor" or "to" (meters), not "scale".');
    if (key === "radius_factor" && target === "prop") throw new Error('Props resize by "scale" or "to", not "radius_factor".');
    spec.size = { key, value };
  }
  return spec;
}

// The items the spec picks, as they are now. Gone or already-off items are skipped; items a filter leaves out are counted apart.
function select(land, edits, spec) {
  const prop = spec.target === "prop";
  const live = (it) => !!it && (prop || it.on !== false);
  const fits = (it) => (!spec.names || spec.names.includes(it.name)) && (spec.kind === undefined || it.kind === spec.kind) && (spec.src === undefined || it.src === spec.src);
  const items = [];
  let skipped = 0;
  let filtered = 0;
  const take = (it) => {
    if (fits(it)) items.push(it);
    else filtered++;
  };
  if (spec.ids) {
    for (const id of spec.ids) {
      const it = prop ? propNow(land, edits, id) : colliderNow(land, edits, id);
      if (live(it)) take(it);
      else skipped++;
    }
  } else {
    const { x, z, w, h, radius } = spec.area;
    const found = near(land, edits, x, z, radius ?? Math.hypot(w, h) / 2);
    const inside = (it) => radius !== undefined || (Math.abs(it.x - x) <= w / 2 && Math.abs(it.z - z) <= h / 2);
    for (const it of prop ? found.props : found.colliders) if (live(it) && inside(it)) take(it);
  }
  if (items.length > MAX_BULK) throw new Error(tooMany());
  return { items, skipped, filtered };
}

/** What the input picks now, and the name of its history step. Changes nothing. */
export function plan(land, edits, input, selection = []) {
  const spec = checkInput(input, selection);
  const { items, skipped, filtered } = select(land, edits, spec);
  const n = items.length;
  const models = [...new Set(items.map((it) => it.name))];
  let noun = n === 1 ? "collision circle" : "collision circles";
  if (spec.target === "prop") noun = models.length === 1 ? cleanName(models[0]) : n === 1 ? "prop" : "props";
  const what = `${n} ${noun}`;
  const verb = { move: "Move", delete: "Delete", resize: "Resize", count: "Count" }[spec.action];
  return { spec, items, skipped, filtered, what, label: `${verb} ${what}` };
}

/** The one or two sentences for the PM. done: the change was made; otherwise it was a count or a dry run. */
export function report(p, done) {
  const { spec, items, skipped, filtered, what } = p;
  const notes = [skipped && `${skipped} skipped (not found, removed or already off).`, filtered && `${filtered} left out by model, kind or src.`].filter(Boolean).join(" ");
  if (done) {
    const by = spec.offset ? ` by [${spec.offset.join(", ")}]` : "";
    const how = spec.size ? (spec.size.key === "to" ? ` to ${spec.size.value}` : ` by a factor of ${spec.size.value}`) : "";
    return [`${PAST[spec.action]} ${what}${by}${how}.`, notes].filter(Boolean).join(" ");
  }
  if (!items.length) return ["0 match. Nothing changed.", notes].filter(Boolean).join(" ");
  const ids = items.slice(0, SHOWN).map((it) => it.id).join(", ");
  const list = `(${items.length > SHOWN ? `first ${SHOWN}: ` : ""}${ids})`;
  const head = spec.action === "count" ? `${what} ${items.length === 1 ? "matches" : "match"} ${list}. Nothing changed.` : `Would ${spec.action} ${what} ${list}. Nothing changed.`;
  return [head, notes].filter(Boolean).join(" ");
}

/**
 * Makes the change to the edits given, one item at a time by id, and returns what to tell the PM. Counts and dry runs
 * change nothing. Pass a copy: a change that is refused part way would otherwise leave some of its items moved.
 */
export function apply(land, edits, input, selection = []) {
  const p = plan(land, edits, input, selection);
  const { spec, items } = p;
  if (spec.dry || !items.length) return report(p, false);
  for (const it of items) {
    if (spec.action === "delete") {
      removeItem(land, edits, it.id);
    } else if (spec.action === "move") {
      const dx = spec.offset[0];
      const dz = spec.offset[spec.offset.length - 1];
      const dy = spec.offset.length === 3 ? spec.offset[1] : null;
      updateItem(land, edits, it.id, { position: dy === null ? [it.x + dx, it.z + dz] : [it.x + dx, it.y + dy, it.z + dz] });
    } else if (spec.target === "prop") {
      const scale = spec.size.key === "to" ? spec.size.value : it.scale * spec.size.value;
      updateItem(land, edits, it.id, { scale: [scale, scale, scale] });
    } else {
      updateItem(land, edits, it.id, { radius: spec.size.key === "to" ? spec.size.value : it.r * spec.size.value });
    }
  }
  return report(p, true);
}
