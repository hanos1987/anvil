// Anvil: 3D mode's painted map for the open land (the "art" layer, a picture laid under the land). A jpg or png from the media
// pane or from a file on this computer is copied into the land's folder beside the snapshot, under its own name (art.<sha8>
// .jpg|png), and laid over the same ground as the game's own map. The edit is one patch op ("art") so it comes back after a
// restart, and undo puts the one before back. The snapshot itself, and the game, are not changed.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const MAX_ART_BYTES = 50 * 1024 * 1024; // the same cap as a model
const MAX_SIDE = 16384; // pixels along one side
const MAX_PIXELS = 64e6; // a picture the page can decode without running out of memory
const ART_FILE = /^art\.[0-9a-f]{8}\.(jpg|png)$/;
const isNum = (n) => typeof n === "number" && Number.isFinite(n);

// The size from the first frame header of a jpg, or 0 by 0 when there is none.
function jpegSize(buf) {
  let i = 2;
  while (i + 4 <= buf.length && buf[i] === 0xff) {
    const marker = buf[i + 1];
    if (marker === 0xff) {
      i += 1; // a fill byte
    } else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (i + 9 > buf.length) break;
      return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
    } else if (marker === 0xd9) {
      break;
    } else if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2; // a marker with no length
    } else {
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return { width: 0, height: 0 };
}

/** The kind (jpg or png) and the size of a picture, read from its header; a refusal for anything else. */
export function pictureInfo(buf) {
  let kind = null;
  let size = { width: 0, height: 0 };
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a && buf.toString("ascii", 12, 16) === "IHDR") {
    kind = "png";
    size = { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  } else if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    kind = "jpg";
    size = jpegSize(buf);
  }
  if (!kind) throw new Error("Only a jpg or a png can be the land's painted map.");
  const { width, height } = size;
  if (!(width > 0 && height > 0) || width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) {
    throw new Error(`That picture is ${width}x${height} pixels; the most is ${MAX_PIXELS / 1e6} million pixels, ${MAX_SIDE} along a side.`);
  }
  return { kind, width, height };
}

/**
 * A picture file, read and checked: { buf, kind, width, height }. The path must be full. root (when given) is the folder the
 * file must really be inside, so a link out of it is refused.
 */
export function readPicture(file, root = null) {
  if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error("Give the picture's full path, like /home/you/map.jpg.");
  let real;
  try {
    real = fs.realpathSync(file);
  } catch {
    throw new Error("No picture is there at that path.");
  }
  if (root && !real.startsWith(fs.realpathSync(root) + path.sep)) throw new Error("That picture is not in the media pane.");
  const st = fs.statSync(real);
  if (!st.isFile()) throw new Error("That path is not a picture file.");
  if (st.size > MAX_ART_BYTES) throw new Error("That picture is too big: the most is 50 MB.");
  const buf = fs.readFileSync(real);
  return { buf, ...pictureInfo(buf) };
}

// Where the painted map lies on the ground: the game's own map, or the land's square when it has none.
function ground(land) {
  const a = land.art;
  if (!a) return { x0: land.d.origin.x, z0: land.d.origin.z, spanX: land.d.sizeM, spanZ: land.d.sizeM };
  return { x0: a.x0, z0: a.z0, spanX: a.width * a.metresPerPixel.x, spanZ: a.height * a.metresPerPixel.z };
}

/** The painted map as it is now, in the shape the page draws (file, place, pixel size, opacity), or null when there is none. */
export function artNow(land, edits) {
  const a = edits?.art;
  if (a) return { file: a.file, x0: a.x0, z0: a.z0, width: a.widthPx, height: a.heightPx, metresPerPixel: { x: a.spanX / a.widthPx, z: a.spanZ / a.heightPx }, opacity: a.opacity ?? null };
  return land.art ? { ...land.art, opacity: null } : null;
}

/** One line for the summaries: which painted map is on. */
export function artText(land, edits) {
  const a = artNow(land, edits);
  if (!a) return "Painted map: none.";
  const from = edits?.art ? `your picture ${a.file} (${a.width}x${a.height} px)` : `the game's ${a.file}`;
  const span = `${Math.round(a.width * a.metresPerPixel.x)} m by ${Math.round(a.height * a.metresPerPixel.z)} m`;
  return `Painted map: ${from}, ${span}${a.opacity === null ? "" : `, opacity ${a.opacity}`}.`;
}

/** The refusal for a call that says too little or too much. */
export function checkArtInput({ path: file, asset_id: id, opacity, clear }) {
  const picks = [file, id].filter((v) => v !== undefined).length;
  if (clear) {
    if (picks || opacity !== undefined) throw new Error("clear works alone: it puts the game's own painted map back.");
    return;
  }
  if (picks > 1) throw new Error("Pass path or asset_id, one of the two.");
  if (!picks && opacity === undefined) throw new Error("Pass path or asset_id (a jpg or png), opacity, or clear: true.");
  if (opacity !== undefined && !(isNum(opacity) && opacity >= 0 && opacity <= 1)) throw new Error("opacity is a number from 0 to 1.");
}

/**
 * Sets the painted map on edits (a copy, so a refusal leaves nothing behind): a new picture, which store(file, buf) copies into
 * the land's folder; or only its opacity; or clear, back to the game's own. A new picture keeps the opacity the last one had.
 */
export function setArt(land, edits, { picture = null, opacity, clear = false, store }) {
  if (clear) {
    edits.art = null;
    return "The painted map is the game's own again.";
  }
  const prev = edits.art ?? null;
  let next;
  if (picture) {
    const sha = crypto.createHash("sha256").update(picture.buf).digest("hex").slice(0, 8);
    const file = `art.${sha}.${picture.kind}`;
    store(file, picture.buf);
    next = { file, sha, widthPx: picture.width, heightPx: picture.height, ...ground(land) };
  } else {
    if (!prev && !land.art) throw new Error(`${land.name} has no painted map to set the opacity of. Give a picture too.`);
    next = prev ? { ...prev } : { file: land.art.file, widthPx: land.art.width, heightPx: land.art.height, ...ground(land) };
  }
  if (opacity !== undefined) next.opacity = opacity;
  else if (prev?.opacity !== undefined) next.opacity = prev.opacity;
  edits.art = next;
  return artText(land, edits).replace("Painted map:", "The painted map is now");
}

/** The art edit as its patch operation (the shape editsFromOps reads back). */
export function artOp(a) {
  return { op: "art", file: a.file, sha: a.sha, opacity: a.opacity, x0: a.x0, z0: a.z0, spanX: a.spanX, spanZ: a.spanZ, widthPx: a.widthPx, heightPx: a.heightPx };
}

/** The art edit an operation describes, checked against the land; null when it is not one this version reads. */
export function artFromOp(land, op) {
  const ok =
    typeof op.file === "string" &&
    (op.file === land.art?.file || ART_FILE.test(op.file)) &&
    [op.x0, op.z0, op.spanX, op.spanZ].every(isNum) &&
    op.spanX > 0 &&
    op.spanZ > 0 &&
    Number.isInteger(op.widthPx) &&
    Number.isInteger(op.heightPx) &&
    op.widthPx > 0 &&
    op.heightPx > 0 &&
    (op.opacity === undefined || (isNum(op.opacity) && op.opacity >= 0 && op.opacity <= 1));
  if (!ok) return null;
  const a = { file: op.file, x0: op.x0, z0: op.z0, spanX: op.spanX, spanZ: op.spanZ, widthPx: op.widthPx, heightPx: op.heightPx };
  if (typeof op.sha === "string") a.sha = op.sha.slice(0, 16);
  if (op.opacity !== undefined) a.opacity = op.opacity;
  return a;
}
