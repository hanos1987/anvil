// Ported from Anvil Studio v0.17.0 (server/imagedoc.js, MIT, see LICENSE here). Kept as close to Studio's file as possible, so
// a later Studio version is easy to pull in. What Anvil changed:
// - It is made per Studio (createImages), not once per process, so the tests and the mock backend can each have their own.
// - The pending questions go out as a studio.image_op message on Anvil's websocket (the page that is open does the pixel work),
//   and the error when no page is open names Anvil's window, not Studio's tab.
// - savePng takes only a real PNG (its signature and header are read) of a sane size, and resolveDoc refuses more layers than
//   the limit instead of dropping the rest.
// - The files are written 0600 in a 0700 folder.
// Image mode: a layered picture, like a small Photoshop document.
//
// The document lives in the workspace state as plain data (size, layers,
// selection), so undo, redo and the history panel work as everywhere else.
// Each layer's pixels are an immutable PNG under <home>/studio/images, named by
// its hash; an edit writes new files and points the layer at them, so undo is
// only a pointer change. Pixel work runs in an open Anvil page (canvas):
// the PM's commands are sent there, done, and the new layer files come back.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const BLENDS = ["normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity"];
export const MAX_SIDE = 8192;
export const MAX_LAYERS = 64;
// The most one layer's PNG may be (the page sends a few of them in one body, which is capped at 64 MB).
export const MAX_PNG_BYTES = 48 * 1024 * 1024;
// A picture a page sends for a look or an export, decoded: at most this many bytes.
export const MAX_LOOK_BYTES = 1536 * 1024;
const NAME_RE = /^[a-f0-9]{24}\.png$/;

const int = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Math.round(Number(v)))) : d);
const numIn = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Number(v))) : d);

/** The text for a document, for the PM (get_state and image_get). */
export function summary(img) {
  if (!img) return "No image open. image_new makes a blank one; image_open opens a picture from the media pane.";
  const sel = img.selection;
  const selText = !sel ? "none" : sel.kind === "rect" || sel.kind === "ellipse" ? `${sel.kind} x${sel.x} y${sel.y} ${sel.w}×${sel.h}` : sel.kind === "lasso" ? `lasso of ${sel.points.length} points` : `mask${sel.bbox ? ` around x${sel.bbox.x} y${sel.bbox.y} ${sel.bbox.w}×${sel.bbox.h}` : ""}`;
  return [
    `Image "${img.title}", ${img.width}×${img.height} px. Active layer ${img.active || "none"}. Selection: ${selText}${sel?.invert ? " (inverted)" : ""}.`,
    `Layers, bottom to top:`,
    ...img.layers.map((l) => `- ${l.id} "${l.name}"${l.visible ? "" : " (hidden)"}${l.locked ? " (locked)" : ""}: ${l.file ? `${l.w}×${l.h} at ${l.x},${l.y}` : "empty"}, opacity ${Math.round(l.opacity * 100)}%, ${l.blend}`),
  ].join("\n");
}

/** A composite picture a page sent (a data: URL of a PNG, JPEG or WebP), decoded: { mime, buf }. */
export function decodeImage(data) {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/s.exec(String(data || ""));
  if (!m) throw new Error("Bad picture from the page.");
  const buf = Buffer.from(m[2], "base64");
  if (!buf.length) throw new Error("Bad picture from the page.");
  return { mime: m[1], buf };
}

/**
 * The image side of one Studio.
 *   dir        where the layer PNGs go (made 0700)
 *   broadcast  (payload) => sends { id, op, args } to every open Anvil page (as studio.image_op)
 *   clients    () => how many Anvil pages are open
 */
export function createImages({ dir, broadcast, clients = () => 0 }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const pending = new Map();

  /** The path of a stored layer file, or null for a name that is not one (the name is checked: 24 hex digits and .png). */
  function filePath(name) {
    if (!NAME_RE.test(String(name || ""))) return null;
    const f = path.join(dir, name);
    return fs.existsSync(f) ? f : null;
  }

  // Saves a PNG (base64 or data: URL) and returns its file name.
  function savePng(data) {
    const b64 = String(data || "").replace(/^data:image\/png;base64,/, "");
    const buf = Buffer.from(b64, "base64");
    // The 8-byte signature, then the IHDR chunk: its width and height are read, so a layer can't claim a size past the limits.
    if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a || buf.toString("latin1", 12, 16) !== "IHDR") throw new Error("Layer pixels must be PNG.");
    if (buf.length > MAX_PNG_BYTES) throw new Error("A layer's PNG is over 48 MB.");
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    if (!w || !h || w > MAX_SIDE * 2 || h > MAX_SIDE * 2) throw new Error(`A layer's pixels must be 1 to ${MAX_SIDE * 2} px on each side.`);
    const name = crypto.createHash("sha1").update(buf).digest("hex").slice(0, 24) + ".png";
    const f = path.join(dir, name);
    if (!fs.existsSync(f)) fs.writeFileSync(f, buf, { mode: 0o600 });
    return name;
  }

  function resolveFile(ref, files) {
    if (ref == null || ref === "") return null;
    const s = String(ref);
    if (s.startsWith("new:")) {
      const data = files?.[s.slice(4)];
      if (!data) throw new Error(`Missing pixels for ${s}.`);
      return savePng(data);
    }
    if (!filePath(s)) throw new Error(`Unknown layer file ${s}.`);
    return s;
  }

  function cleanSelection(sel, files) {
    if (!sel || typeof sel !== "object") return null;
    const k = sel.kind;
    const base = { kind: k, invert: !!sel.invert };
    if (k === "rect" || k === "ellipse") return { ...base, x: int(sel.x, -MAX_SIDE, MAX_SIDE, 0), y: int(sel.y, -MAX_SIDE, MAX_SIDE, 0), w: int(sel.w, 1, MAX_SIDE * 2, 1), h: int(sel.h, 1, MAX_SIDE * 2, 1) };
    if (k === "lasso" && Array.isArray(sel.points)) return { ...base, points: sel.points.slice(0, 4000).map((p) => [int(p?.[0], -MAX_SIDE, MAX_SIDE * 2, 0), int(p?.[1], -MAX_SIDE, MAX_SIDE * 2, 0)]) };
    if (k === "mask") {
      const file = resolveFile(sel.file, files);
      return file ? { ...base, file, bbox: sel.bbox && typeof sel.bbox === "object" ? { x: int(sel.bbox.x, 0, MAX_SIDE, 0), y: int(sel.bbox.y, 0, MAX_SIDE, 0), w: int(sel.bbox.w, 0, MAX_SIDE, 0), h: int(sel.bbox.h, 0, MAX_SIDE, 0) } : null } : null;
    }
    return null;
  }

  // Checks a document from a page and saves any new pixels. Returns clean data.
  function resolveDoc(doc, files = {}) {
    if (doc === null) return null;
    if (!doc || typeof doc !== "object") throw new Error("No image document.");
    const width = int(doc.width, 1, MAX_SIDE, 0);
    const height = int(doc.height, 1, MAX_SIDE, 0);
    if (!width || !height) throw new Error("The image needs a width and height.");
    if (Array.isArray(doc.layers) && doc.layers.length > MAX_LAYERS) throw new Error(`An image has at most ${MAX_LAYERS} layers. Merge some first.`);
    const layers = (Array.isArray(doc.layers) ? doc.layers : []).map((l, i) => ({
      id: /^L\d+$/.test(l?.id) ? l.id : `L${i + 1}`,
      name: String(l?.name || `Layer ${i + 1}`).slice(0, 80),
      file: resolveFile(l?.file, files),
      x: int(l?.x, -MAX_SIDE * 2, MAX_SIDE * 2, 0),
      y: int(l?.y, -MAX_SIDE * 2, MAX_SIDE * 2, 0),
      w: int(l?.w, 0, MAX_SIDE * 2, 0),
      h: int(l?.h, 0, MAX_SIDE * 2, 0),
      opacity: numIn(l?.opacity, 0, 1, 1),
      blend: BLENDS.includes(l?.blend) ? l.blend : "normal",
      visible: l?.visible !== false,
      locked: !!l?.locked,
    }));
    const ids = new Set();
    for (const l of layers) {
      if (ids.has(l.id)) throw new Error(`Two layers are called ${l.id}.`);
      ids.add(l.id);
    }
    return {
      title: String(doc.title || "Untitled").slice(0, 120),
      width,
      height,
      layers,
      active: ids.has(doc.active) ? doc.active : layers[layers.length - 1]?.id || null,
      selection: cleanSelection(doc.selection, files),
      color: /^#[0-9a-f]{6}$/i.test(doc.color) ? doc.color : "#000000",
      color2: /^#[0-9a-f]{6}$/i.test(doc.color2) ? doc.color2 : "#ffffff",
      nextId: Math.max(int(doc.nextId, 1, 100000, 1), ...layers.map((l) => Number(l.id.slice(1)) + 1)),
      source: doc.source ? String(doc.source).slice(0, 300) : null,
    };
  }

  // Ask an open page to do pixel work. Resolves with { doc, files, info, images }. 3D mode's look asks the same way
  // (op "3d_look"), with its own words for no page and for no answer in time.
  function ask(op, args = {}, timeoutMs = 90000, words = {}) {
    if (!clients()) return Promise.reject(new Error(words.none || "Image editing runs in an open Anvil window (desktop app or browser); none is open."));
    const id = `img${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(words.late || "No Anvil window finished the image edit in time. It may be in the background; try again."));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      broadcast({ id, op, args });
    });
  }

  // A page's answer to ask(). The first answer wins; a later one (or one for an id nobody asked) is ignored and gives false.
  function answer(body) {
    const p = typeof body?.id === "string" ? pending.get(body.id) : null;
    if (!p) return false;
    pending.delete(body.id);
    clearTimeout(p.timer);
    if (body.error) p.reject(new Error(String(body.error).slice(0, 500)));
    else p.resolve(body);
    return true;
  }

  /** Drops every question still waiting (the server is closing). */
  function close() {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(new Error("Anvil is stopping."));
    }
  }

  return { dir, filePath, savePng, resolveDoc, ask, answer, tabsOpen: clients, close, pendingCount: () => pending.size };
}
