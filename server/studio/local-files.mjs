// Files on this computer that Studio may copy into the media pane (asset_add_file, and 3d_add_model with a path). They come from
// the same folders as the Iteration Viewer (config.iterationRoots, read through server/iterations.js). A file is only read,
// never changed. It must be a regular file whose real path is inside one of those folders, with a glTF, picture, sound or
// video extension (the given path, its real path and any name must agree on the kind), start like that kind of file, and be
// at most 200 MB. The bytes are read from one open file with a cap, so a file that grows is refused, and a pipe or a device
// is refused before anything is read from it, so nothing hangs.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import iterations from "../iterations.js";
import { cleanName } from "./scene.mjs";

const { inside, sniffHead } = iterations;

// The most one file from this computer may be: 200 MB. An upload is still capped at 50 MB when it is saved (routes.mjs).
export const LOCAL_MAX_BYTES = 200 * 1024 * 1024;
const READ_CHUNK = 1024 * 1024;
const PATH_MAX = 1000;

// The kinds a file from this computer may be, by extension: Studio's upload kinds (routes.mjs assetType) without .svg (a script
// can be in one, and its start can't be checked) and without the models the scene can't show (.fbx, .obj and the rest).
const KIND_OF = {
  ".glb": "model",
  ".gltf": "model",
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".gif": "image",
  ".webp": "image",
  ".mp4": "video",
  ".webm": "video",
  ".mov": "video",
  ".mp3": "audio",
  ".wav": "audio",
  ".ogg": "audio",
  ".m4a": "audio",
};
const PICTURE_TYPE = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

/** The kind a file name's extension gives (model, image, video or audio), or null when Studio does not take that file. */
export function kindOfName(name) {
  return KIND_OF[path.extname(String(name)).toLowerCase()] || null;
}

/** Whether the first bytes of a file are the start of a file of its extension (a glTF, a picture, a sound or a video). */
export function startsAs(buf, ext) {
  const head = buf.subarray(0, 12);
  if (ext === ".glb") return head.toString("latin1", 0, 4) === "glTF";
  if (ext === ".gltf") return /^\s*\{/.test(buf.subarray(0, 1024).toString("utf8").replace(/^﻿/, ""));
  if (PICTURE_TYPE[ext]) return sniffHead(head) === PICTURE_TYPE[ext];
  if (head.length < 12) return false;
  if (ext === ".mp3") return head.toString("latin1", 0, 3) === "ID3" || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
  if (ext === ".wav") return head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WAVE";
  if (ext === ".ogg") return head.toString("latin1", 0, 4) === "OggS";
  if (ext === ".webm") return head.readUInt32BE(0) === 0x1a45dfa3;
  // .mp4, .m4a and .mov: the first box is followed by one of these at byte 4 (ftyp, or an old QuickTime box).
  return ["ftyp", "moov", "mdat", "wide", "free"].includes(head.toString("latin1", 4, 8));
}

/** The bytes of an open file, read at most LOCAL_MAX_BYTES. Throws when it is not a regular file, is too big or is empty. */
function readCapped(real) {
  // O_NONBLOCK: a pipe opens at once (and is refused below) instead of waiting for a writer. O_NOFOLLOW: the last part is not a link.
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(real, flags);
  } catch {
    throw new Error("That file can't be opened.");
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error("That path is not a regular file (a folder, a pipe or a device).");
    if (st.size > LOCAL_MAX_BYTES) throw new Error("That file is over 200 MB.");
    const parts = [];
    let total = 0;
    // Read no further than the cap plus one byte, so a file that grows while it is read is refused and never read to the end.
    while (total <= LOCAL_MAX_BYTES) {
      const part = Buffer.alloc(Math.min(READ_CHUNK, LOCAL_MAX_BYTES + 1 - total));
      const n = fs.readSync(fd, part, 0, part.length, null);
      if (n === 0) break;
      parts.push(part.subarray(0, n));
      total += n;
    }
    if (total > LOCAL_MAX_BYTES) throw new Error("That file is over 200 MB.");
    if (total === 0) throw new Error("The file is empty.");
    return Buffer.concat(parts, total);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Checks one file on this computer and reads it for the media pane. roots are the real paths of the allowed folders; type
 * (optional) must be the file's kind; name (optional) is the display name, whose extension (if it has one) must be the same
 * kind. Throws with the reason in words. Returns { buf, kind, ext, stem, label }: the bytes, the kind, the extension of the
 * real file (lower case), the file's own name without its extension, and the display name.
 */
export function readLocalFile(given, { roots, type, name } = {}) {
  if (typeof given !== "string" || !path.isAbsolute(given) || given.includes("\0") || given.length > PATH_MAX) {
    throw new Error("Give the file's full path, like /opt/project/public/models/hero.glb.");
  }
  const normal = path.normalize(given);
  const kind = kindOfName(normal);
  if (!kind) throw new Error("Anvil copies only .glb or .gltf models, pictures (png, jpg, gif, webp), sounds (mp3, wav, ogg, m4a) and videos (mp4, webm, mov) from this computer.");
  if (type !== undefined && type !== null && type !== kind) throw new Error(`The file's kind is ${kind}, not ${type}.`);
  // A name that ends in a file extension (".glb", ".png") must be the same kind; any other name is only a label.
  const nameExt = /\.[A-Za-z0-9]+$/.exec(String(name || ""))?.[0] || "";
  if (nameExt && kindOfName(name) !== kind) throw new Error(`The name's extension (${nameExt}) is not the kind of this file (${kind}).`);
  let real;
  try {
    real = fs.realpathSync(normal);
  } catch {
    throw new Error("No file is there at that path.");
  }
  if (!inside(real, roots || [])) throw new Error("That file is outside the folders Anvil may copy from (the Iteration Viewer's folders).");
  // A link can lead to a file of another kind, so the real file's extension must give the same kind too.
  if (kindOfName(real) !== kind) throw new Error(`The real file behind that path is not a ${kind}.`);
  const ext = path.extname(real).toLowerCase();
  const buf = readCapped(real);
  if (!startsAs(buf, ext)) throw new Error(`That file does not start like the ${kind} it is named as, so it is not copied.`);
  const label = cleanName(name) || path.basename(normal);
  return { buf, kind, ext, stem: path.basename(normal, path.extname(normal)), label };
}

/** Writes the bytes into the assets folder under an upload-style name: time, a random part, the file's own name and its extension. */
export function storeCopy(assetDir, buf, ext, stem) {
  const clean = String(stem).replace(/[^\w.\- ]+/g, "_").slice(0, 100).trim() || "file";
  const fileName = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}-${clean}${ext}`;
  fs.writeFileSync(path.join(assetDir, fileName), buf, { mode: 0o600, flag: "wx" });
  return fileName;
}
