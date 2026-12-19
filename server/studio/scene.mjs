// Ported from Anvil Studio v0.17.0 (server/scene.js, MIT, see LICENSE here). Kept as close to Studio's file as possible, so a
// later Studio version is easy to pull in. What Anvil changed: a measured size counts only for the model it was measured on, and
// at the end there are checks Studio does not have, on what comes in (finite, bounded numbers, hex colors, a cap on the number
// of objects) and on model files (nothing that points at another file).
// 3D mode scene model. The scene lives on the server as plain data, so the PM
// can read sizes and positions as numbers. The browser draws it with three.js.
// Units are meters; rotations are degrees (XYZ order); y is up.

export const KINDS = ["box", "sphere", "cylinder", "cone", "plane", "torus", "capsule", "model"];

// Size of each primitive at scale 1, as [width, height, depth].
const UNIT = {
  box: [1, 1, 1],
  sphere: [1, 1, 1],
  cylinder: [1, 1, 1],
  cone: [1, 1, 1],
  plane: [1, 0, 1],
  torus: [1, 0.3, 1],
  capsule: [0.6, 1.6, 0.6],
};

export function freshScene() {
  return { objects: [], nextId: 1, background: "#1b1d22" };
}

const r3 = (v) => v.map((n) => Math.round(n * 1000) / 1000);

function rotate([x, y, z], [rxd, ryd, rzd]) {
  const [rx, ry, rz] = [rxd, ryd, rzd].map((d) => (d * Math.PI) / 180);
  // three.js "XYZ" Euler: R = Rx * Ry * Rz, applied to a column vector.
  let p = [x * Math.cos(rz) - y * Math.sin(rz), x * Math.sin(rz) + y * Math.cos(rz), z];
  p = [p[0] * Math.cos(ry) + p[2] * Math.sin(ry), p[1], -p[0] * Math.sin(ry) + p[2] * Math.cos(ry)];
  p = [p[0], p[1] * Math.cos(rx) - p[2] * Math.sin(rx), p[1] * Math.sin(rx) + p[2] * Math.cos(rx)];
  return p;
}

// World-space box around an object. Models use the size the browser measured.
export function bounds(obj, measured) {
  let size = UNIT[obj.kind];
  let center = [0, 0, 0];
  if (obj.kind === "model") {
    const m = measured?.[obj.id];
    // Anvil: after an undo an id can be used again, for another model.
    if (!m || (m.asset_id && m.asset_id !== obj.asset_id)) return null;
    size = m.size;
    center = m.center;
  }
  const half = size.map((s) => s / 2);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const sx of [-1, 1])
    for (const sy of [-1, 1])
      for (const sz of [-1, 1]) {
        const local = [(center[0] + sx * half[0]) * obj.scale[0], (center[1] + sy * half[1]) * obj.scale[1], (center[2] + sz * half[2]) * obj.scale[2]];
        const w = rotate(local, obj.rotation).map((v, i) => v + obj.position[i]);
        for (let i = 0; i < 3; i++) {
          min[i] = Math.min(min[i], w[i]);
          max[i] = Math.max(max[i], w[i]);
        }
      }
  return { min: r3(min), max: r3(max), size: r3(max.map((v, i) => v - min[i])) };
}

export function describeObject(obj, measured) {
  const b = bounds(obj, measured);
  const src = obj.kind === "model" ? ` from asset ${obj.asset_id}` : "";
  return `[${obj.id}] ${obj.kind}${src} "${obj.name}" pos ${r3(obj.position).join(",")} rot ${r3(obj.rotation).join(",")} scale ${r3(obj.scale).join(",")} color ${obj.color}` +
    (b ? ` | bounds min ${b.min.join(",")} max ${b.max.join(",")} size ${b.size.join("x")}` : " | bounds not measured yet");
}

export function sceneText(scene, measured, selected) {
  if (!scene.objects.length) return "Scene is empty. A ground grid sits at y=0.";
  return [`${scene.objects.length} objects (y is up, meters, degrees). Selected: ${selected || "nothing"}`, ...scene.objects.map((o) => describeObject(o, measured))].join("\n");
}

// A new object resting on the ground unless a position is given.
export function makeObject(scene, { kind, name, position, rotation, scale, color, asset_id }) {
  const id = "o" + scene.nextId++;
  const s = scale || [1, 1, 1];
  const unitH = UNIT[kind]?.[1] ?? 1;
  return {
    id,
    kind,
    name: name || `${kind} ${id}`,
    asset_id,
    position: position || [0, kind === "model" ? 0 : (unitH * s[1]) / 2, 0],
    rotation: rotation || [0, 0, 0],
    scale: s,
    color: color || (kind === "model" ? "#ffffff" : "#9aa3b2"),
  };
}

// ---- Anvil: checks on what comes in ----

export const MAX_OBJECTS = 500;
export const MAX_POSITION = 10000; // meters from the origin, each axis
export const MAX_ROTATION = 36000; // degrees
export const MIN_SCALE = 0.001;
export const MAX_SCALE = 1000;
export const MAX_NAME = 80;
export const MODEL_EXT = /\.(glb|gltf)$/i;

export function numbers(value, name, lo, hi) {
  if (!Array.isArray(value) || value.length !== 3 || !value.every((n) => typeof n === "number" && Number.isFinite(n))) throw new Error(`"${name}" must be three numbers.`);
  if (!value.every((n) => n >= lo && n <= hi)) throw new Error(`"${name}" must be between ${lo} and ${hi}.`);
  return value.slice();
}

export function cleanColor(value) {
  if (typeof value !== "string" || !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) throw new Error("A color is a hex value like #8a8f99.");
  return value.toLowerCase();
}

/** A name as one line of at most MAX_NAME characters (it goes into history labels and the PM's text). */
export const cleanName = (value) => String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, MAX_NAME).trim();

/** The object fields that were given, each one checked. A field that was not given is left out. */
export function cleanFields({ name, position, rotation, scale, color } = {}) {
  const out = {};
  if (name !== undefined && name !== null && cleanName(name)) out.name = cleanName(name);
  if (position !== undefined && position !== null) out.position = numbers(position, "position", -MAX_POSITION, MAX_POSITION);
  if (rotation !== undefined && rotation !== null) out.rotation = numbers(rotation, "rotation", -MAX_ROTATION, MAX_ROTATION);
  if (scale !== undefined && scale !== null) out.scale = numbers(scale, "scale", MIN_SCALE, MAX_SCALE);
  if (color !== undefined && color !== null) out.color = cleanColor(color);
  return out;
}

export function needRoom(scene) {
  if (scene.objects.length >= MAX_OBJECTS) throw new Error(`A scene holds at most ${MAX_OBJECTS} objects. Remove some first.`);
}

// Every JSON part of a model file: the JSON chunks of a .glb, or the whole of a .gltf.
function modelJson(buf) {
  if (buf.length < 12 || buf.toString("latin1", 0, 4) !== "glTF") return [JSON.parse(buf.toString("utf8").replace(/^\ufeff/, ""))];
  const parts = [];
  for (let at = 12; at + 8 <= buf.length; ) {
    const length = buf.readUInt32LE(at);
    if (at + 8 + length > buf.length) throw new Error("cut short");
    if (buf.toString("latin1", at + 4, at + 8) === "JSON") parts.push(JSON.parse(buf.toString("utf8", at + 8, at + 8 + length)));
    at += 8 + length;
  }
  return parts;
}

/**
 * Checks a model file: a glTF (.glb or .gltf) that carries everything inside it. A buffer or picture with an address that is
 * not a data: URL is refused, so showing a model never makes a page ask another server or read another file.
 */
export function checkModel(buf) {
  let parts;
  try {
    parts = modelJson(buf);
    if (!parts.length || !parts.every((j) => j && typeof j === "object" && j.asset)) throw new Error("no asset");
  } catch {
    throw new Error("That file isn't a glTF model (.glb or .gltf).");
  }
  const list = (v) => (Array.isArray(v) ? v : []);
  for (const json of parts) {
    for (const part of [...list(json.buffers), ...list(json.images)]) {
      if (part && part.uri !== undefined && !(typeof part.uri === "string" && part.uri.startsWith("data:"))) {
        throw new Error("This model points at other files (external addresses). Only a self-contained .glb, or a .gltf with everything inside it, can be used.");
      }
    }
  }
}
