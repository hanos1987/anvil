// Anvil's side of the Studio modes (M2: Web mode, M3: Image mode, M4: 3D mode): the workspace on disk, the registry commands, the upload, the export and the
// keyed preview, put together for server/index.js (and the e2e mock backend, test/e2e/mock-backend.js, which runs this same
// code). The Studio files beside it (workspace.mjs, web.mjs, registry.mjs, clock.mjs) are kept close to Studio's own.
//
// Storage is <home>/studio/: workspace.json (the page, the open image, the media list, the flow and the history), assets/
// (uploads), images/ (Image mode's layer PNGs, immutable, named by hash) and preview.key (the preview key, 32 random bytes as hex,
// mode 0600, made on the first start).
// Image mode's pixel work runs in an open Anvil page (imagedoc.mjs): the server broadcasts studio.image_op, a page does it and
// POSTs its answer, and a page's own edits come in as commits. Layer files are never reachable through the keyed preview.
//
// 3D mode's scene is part of the workspace (scene.mjs). A page draws it; an uploaded model goes to a page as data
// (modelData), and 3d_look is asked of an open page the same way as Image mode's work.
// 3D mode's lands (land.mjs) are snapshots someone puts in lands/<name>/; a page gets one as data (landData, landModel,
// landArt), and the edits on it are mirrored to lands/<name>/edits.json whenever they change.
//
// The preview is the page itself, served from its own address so its own scripts may run:
//   GET /api/studio/view/<key>/preview        the page with the preview agent at the end, under a strict CSP (below)
//   GET /api/studio/view/<key>/asset/<file>   one upload from assets/, with byte ranges
// The key opens these two and nothing else in Anvil, and no token is ever in the page. A wrong key is a plain 404. The page
// runs in a sandboxed frame with no same-origin (Anvil's page sets that), and its CSP header also says sandbox, so even opened
// on its own it gets an origin of its own and can't use the owner's sign-in.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { Workspace } from "./workspace.mjs";
import { createImages } from "./imagedoc.mjs";
import { runActionRich, catalog, loadEdits, landState, landSummary, pointed } from "./registry.mjs";
import { createLands, editsFile, opsOf, pointerText as landPointerText } from "./land.mjs";
import { artNow } from "./land-art.mjs";
import * as web from "./web.mjs";
import { createGameStore, inboxText, stageList } from "./game.mjs";
import { checkModel, MODEL_EXT } from "./scene.mjs";
import { ownHostsFrom } from "./urlguard.mjs";
import { LOCAL_MAX_BYTES } from "./local-files.mjs";
import iterations from "../iterations.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const previewScript = fs.readFileSync(path.join(here, "preview-agent.js"), "utf8");

export const VIEW_PREFIX = "/api/studio/view/";
// /api/studio/view/<key>/preview or /api/studio/view/<key>/asset/<file>: the key, then what is asked for.
const VIEW_RE = /^\/api\/studio\/view\/([^/]+)\/(preview|asset\/([^/]+))$/;
// The most one upload may be: 50 MB, the same as a doc video (pictures, sound and short clips for the media pane).
export const UPLOAD_BYTES = 50 * 1024 * 1024;
// The most a page's answer or commit may carry in Image mode (layer PNGs, base64 in JSON): 64 MB, the same cap in the gateway.
export const IMAGE_BODY_BYTES = 64 * 1024 * 1024;
// The pictures an upload may be asked for as image data (a page loads them onto the canvas).
const IMAGE_MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif", ".bmp": "image/bmp", ".svg": "image/svg+xml" };

// The preview's own rules. Scripts, styles, pictures, fonts and media from the page itself and https; no fetch, XHR or
// websocket (connect-src 'none'), no form posts, no <base>, framed only by a page of the same origin (Anvil's), and sandboxed
// with scripts only, the same as the frame Anvil puts it in.
export const PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline' https:",
  "style-src 'self' 'unsafe-inline' https:",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data: https:",
  "media-src 'self' data: blob: https:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  // The page that frames the preview: through the web gateway it is Anvil's page on the same origin ('self'); in the desktop
  // app it is the app's own page, loaded from a file (file:). The gateway narrows this to 'self' on the way out (server/web.js).
  "frame-ancestors 'self' file:",
  "sandbox allow-scripts",
].join("; ");
// An upload opened on its own (an SVG, say) runs nothing and reaches nothing.
const ASSET_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";

// The kinds of file an upload is served as. Anything else goes out as a download (application/octet-stream), never as a page.
const MIME = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
};

// Studio's upload kinds, by extension.
function assetType(name) {
  const ext = path.extname(name).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"].includes(ext)) return "image";
  if ([".mp4", ".webm", ".mov"].includes(ext)) return "video";
  if ([".mp3", ".wav", ".ogg", ".m4a"].includes(ext)) return "audio";
  if ([".glb", ".gltf", ".fbx", ".obj", ".stl", ".step", ".stp"].includes(ext)) return "model";
  return "other";
}

const fail = (status, message) => Object.assign(new Error(message), { status });

// Two strings compared in constant time (their hashes, so different lengths take the same time too).
function sameKey(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** The preview page's HTML: assets/<file> addresses point at the keyed asset route, and the preview agent goes at the end. */
export function previewHtml(html) {
  // assets/<file> becomes asset/<file>, which the frame resolves beside its own address (…/view/<key>/asset/<file>), behind
  // any path prefix the site has (example.com/anvil/…).
  const page = String(html)
    .replace(/(\b(?:src|href|poster|data)\s*=\s*["']?)assets\//gi, "$1asset/")
    .replace(/(\burl\(\s*["']?)assets\//gi, "$1asset/");
  const inject = `<script data-anvil-agent>${previewScript}</script>`;
  return page.includes("</body>") ? page.replace(/<\/body>(?![\s\S]*<\/body>)/, `${inject}</body>`) : page + inject;
}

/**
 * Starts the Studio side. opts:
 *   home      Anvil's data folder (the studio folder goes in it)
 *   bus       an EventEmitter: studio.state, studio.mode, studio.ui, studio.key and studio.image_op are emitted on it for the websocket
 *   clients   () => how many Anvil pages are connected (for set_mode and ui_set_pane's answers, and the pixel work of Image mode)
 *   mode      () => the Studio mode the owner's device last reported, or null
 *   pm        () => the PM module, for chat_show_media (showImage, sendFile); optional
 *   env       the environment (ANVIL_STUDIO_OWN_HOSTS); ownHosts adds more of Anvil's own host names
 *   lookTimeout  how long 3d_look waits for a page's pictures, in ms (the tests shorten it)
 */
export function createStudio({ home, bus, clients = () => 0, mode = () => null, pm = () => null, env = {}, ownHosts = [], lookTimeout, iterationRoots = [] }) {
  const dataDir = path.join(home, "studio");
  const assetDir = path.join(dataDir, "assets");
  fs.mkdirSync(assetDir, { recursive: true, mode: 0o700 });
  const keyFile = path.join(dataDir, "preview.key");
  const hosts = ownHostsFrom(env, ownHosts);
  // The folders a file on this computer may be copied from: the Iteration Viewer's (config.iterationRoots), as real paths.
  const localRoots = () => iterations.rootsNow({ iterationRoots });

  let key = "";
  try {
    key = fs.readFileSync(keyFile, "utf8").trim();
  } catch {
    // made below
  }
  if (!/^[0-9a-f]{64}$/.test(key)) key = newKey();

  function newKey() {
    const k = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(keyFile + ".tmp", k + "\n", { mode: 0o600 });
    fs.renameSync(keyFile + ".tmp", keyFile);
    fs.chmodSync(keyFile, 0o600);
    return k;
  }

  const ws = new Workspace(dataDir);
  // Image mode: the layer files and the questions asked of an open page (a studio.image_op message each).
  const images = createImages({ dir: path.join(dataDir, "images"), broadcast: (payload) => bus.emit("studio.image_op", payload), clients });
  const lands = createLands(path.join(dataDir, "lands"));
  // Game Studio (game.mjs): the projects and their Blockout docs, in <home>/studio/games. A change goes out on the bus as studio.game.
  const games = createGameStore({ dir: path.join(dataDir, "games"), onChange: (ev) => bus.emit("studio.game", ev) });

  // The Game Studio tool routes (text in, text out): where, get, set and new take a game (id or name, optional), and tell and
  // inbox are the PM-to-PM messages. "from" is "project" only when a project PM's MCP server (ANVIL_GAME) sends up.
  function gameTool(name, b = {}) {
    if (name === "new") {
      const g = games.create(b.name);
      return { text: `Started "${g.name}" as ${g.id} from the Blockout template. It is the current game.` };
    }
    const g = games.resolve(b.game);
    if (name === "where") return { text: games.where(g.id, b.query) };
    if (name === "get") return { text: games.read(g.id, b.address) };
    if (name === "set") {
      const r = games.set(g.id, b);
      return { text: `${r.created ? "Added" : "Updated"} ${r.address} (rev ${r.rev}).` };
    }
    if (name === "tell") {
      const from = b.from === "project" ? "project" : "main";
      const r = games.message(g.id, { from, text: b.text });
      return { text: from === "main" ? `Sent to ${g.name} (#${r.n}).` : `Sent up to the main PM (#${r.n}).` };
    }
    if (name === "inbox") {
      const msgs = games.messages(g.id, Math.min(Math.max(Number(b.n) || 5, 1), 10));
      return { text: msgs.length ? inboxText(msgs) : `No messages with ${g.name} yet.` };
    }
    throw Object.assign(new Error(`No game tool ${name}.`), { status: 404 });
  }
  ws.landText = () => landSummary(ws, lands);
  const publicState = () => ({ ...ws.publicState(), lands: lands.names(), land: landState(ws, lands), pointer: pointed(ws, lands, ws.state.selected3d) });

  // Each land's edits.json follows the workspace (an edit, an undo, a redo). A land whose edits are empty and that has no
  // file yet gets none.
  const written = new Map();
  function mirrorEdits() {
    const view = ws.state.landView;
    if (view) {
      try {
        loadEdits(ws, lands, lands.get(view.name)); // an undo can take the open land's edits away: they come back from the file
      } catch {
        // the land or its file is gone or unreadable; 3d_get says so
      }
    }
    for (const [name, edits] of Object.entries(ws.state.landEdits)) {
      const text = editsFile(name, edits);
      if (written.get(name) === text) continue;
      if (!written.has(name) && !opsOf(edits).length && !fs.existsSync(path.join(lands.dir, name, "edits.json"))) continue;
      try {
        if (lands.editsChanged(name)) {
          // Someone else wrote the file: its copy is the newer one, so it is read in and this round's write is skipped.
          console.error(`studio: ${name}/edits.json changed on disk; reloaded it instead of overwriting`);
          loadEdits(ws, lands, lands.get(name));
          continue;
        }
        lands.writeEdits(name, text);
        written.set(name, text);
      } catch (err) {
        console.error(`studio: could not write ${name}/edits.json: ${err.message}`);
      }
    }
  }

  let stateTimer = null;
  ws.on("change", () => {
    mirrorEdits();
    // Coalesce bursts of changes into one push.
    clearTimeout(stateTimer);
    stateTimer = setTimeout(() => bus.emit("studio.state", publicState()), 30);
  });

  // chat_show_media in Anvil's chat: an upload that is a PNG or JPEG is shown as a picture, any other upload goes as a file the owner
  // can open; a web address can't be shown in Anvil's chat (its page loads pictures from Anvil only), so the answer lists it.
  async function showMedia(media) {
    const p = pm();
    const shown = [];
    const links = [];
    for (const m of media) {
      const local = typeof m.url === "string" && m.url.startsWith("assets/") ? path.join(assetDir, decodeURIComponent(m.url.slice(7))) : null;
      if (!local || !local.startsWith(assetDir + path.sep) || !fs.existsSync(local) || !p) {
        links.push(m.url);
        continue;
      }
      const label = `${m.type} "${m.name}"${m.asset ? ` (${m.asset})` : ""}`;
      try {
        if (m.type === "image" && /\.(png|jpe?g)$/i.test(local)) await p.showImage(local, m.caption || m.name);
        else await p.sendFile(local, m.caption || m.name);
        shown.push(label);
      } catch (err) {
        links.push(`${m.url} (${err.message})`);
      }
    }
    const out = [];
    if (shown.length) out.push(`Showing in the chat: ${shown.join(", ")}.`);
    if (links.length) out.push(`Not shown, since Anvil's chat only shows files kept in Anvil; put these in your reply as links: ${links.join(", ")}.`);
    return out.join(" ");
  }

  const ctxFor = (by) => ({
    ws,
    by,
    assetDir,
    localRoots,
    image: images,
    lands,
    lookTimeout,
    ownHosts: hosts,
    mode,
    setMode: (m) => {
      bus.emit("studio.mode", { mode: m });
      return clients();
    },
    setPane: (pane, open) => {
      bus.emit("studio.ui", { pane, open });
      return clients();
    },
    showMedia,
  });

  /**
   * Runs one registry command for the owner ("you") or the PM ("PM"). Resolves { ok, result }, with images ([{ label, mime, data }],
   * base64) when the command gives the PM pictures to see (image_look); a refused command is a 400.
   */
  async function action(name, input, by) {
    if (typeof name !== "string" || !name) throw fail(400, "name is missing");
    try {
      const { text, images: pics } = await runActionRich(ctxFor(by), name, input || {});
      return { ok: true, result: text, ...(pics && pics.length ? { images: pics } : {}) };
    } catch (err) {
      throw fail(400, err.message);
    }
  }

  /** Saves one upload (the raw bytes) to assets/ and adds it to the media pane, as Studio's /api/upload does. */
  async function upload(rawName, buf, by) {
    if (!Buffer.isBuffer(buf) || buf.length === 0) throw fail(400, "the file is empty");
    if (buf.length > UPLOAD_BYTES) throw fail(413, "the file is over 50 MB");
    const name = path.basename(String(rawName || "file")).replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "file";
    const fileName = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}-${name}`;
    fs.writeFileSync(path.join(assetDir, fileName), buf, { mode: 0o600 });
    return action("asset_add_url", { url: `assets/${encodeURIComponent(fileName)}`, name, type: assetType(name) }, by);
  }

  // ---- Image mode ----

  /** A stored layer PNG as the stream answer of the raw routes ({ status, headers, path, start, end }): immutable, kept for good. */
  function imageRaw(name) {
    const f = images.filePath(name);
    if (!f) throw fail(404, "not found");
    const size = fs.statSync(f).size;
    const headers = { "Content-Type": "image/png", "Content-Length": size, "Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" };
    return { status: 200, headers, path: f, start: 0, end: size - 1 };
  }

  /** A stored layer PNG as a data: URL in JSON ({ data }): how a page that can't fetch bytes (the desktop app's bridge) loads it. */
  function imageData(name) {
    const f = images.filePath(name);
    if (!f) throw fail(404, "not found");
    return { data: "data:image/png;base64," + fs.readFileSync(f).toString("base64") };
  }

  /** An uploaded picture as a data: URL in JSON ({ type, data }), for a page to put on the canvas (image_open, Add a picture). */
  function imageAsset(rawName) {
    const name = String(rawName || "");
    const type = IMAGE_MIME[path.extname(name).toLowerCase()];
    if (!type || !name || name.startsWith(".") || /[/\\\0]/.test(name)) throw fail(404, "not found");
    const file = path.join(assetDir, name);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      throw fail(404, "not found");
    }
    if (path.dirname(file) !== assetDir || !st.isFile()) throw fail(404, "not found");
    if (st.size > UPLOAD_BYTES) throw fail(413, "the picture is over 50 MB");
    return { type, data: `data:${type};base64,` + fs.readFileSync(file).toString("base64") };
  }

  /**
   * An uploaded model (.glb or .gltf) as a data: URL in JSON ({ type, data }), for a page to parse. One that points at other
   * files is refused.
   */
  function modelData(rawName) {
    const name = String(rawName || "");
    if (!MODEL_EXT.test(name) || name.startsWith(".") || /[/\\\0]/.test(name)) throw fail(404, "not found");
    const file = path.join(assetDir, name);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      throw fail(404, "not found");
    }
    if (path.dirname(file) !== assetDir || !st.isFile()) throw fail(404, "not found");
    // A model copied from this computer (asset_add_file) can be 200 MB; an upload is capped at 50 MB when it is saved.
    if (st.size > LOCAL_MAX_BYTES) throw fail(413, "the model is over 200 MB");
    const buf = fs.readFileSync(file);
    try {
      checkModel(buf);
    } catch (err) {
      throw fail(400, err.message);
    }
    const type = MIME[path.extname(name).toLowerCase()];
    return { type, data: `data:${type};base64,` + buf.toString("base64") };
  }

  // A land's data for a page. A land that is not there (or is not usable) is a 404 that says why.
  function fromLand(read) {
    try {
      return read();
    } catch (err) {
      throw fail(404, err.message);
    }
  }
  const landData = (name) => fromLand(() => {
    const land = lands.get(name);
    return { name: land.name, version: land.version, data: land.d };
  });
  const landModel = (name, model) => fromLand(() => lands.model(name, model));
  // The painted map the land has now: the one a 3d_land_art edit set, else the land's own.
  const landArt = (name) => fromLand(() => lands.art(name, artNow(lands.get(name), ws.state.landEdits[name])?.file));
  /** What the owner points at in 3D mode, in words for the PM's note, or "" when there is no such thing. */
  const pointerText = (id) => {
    const it = pointed(ws, lands, id);
    return it ? landPointerText(it) : "";
  };

  /** A page's answer to a studio.image_op question. The first answer wins; 404 for one that came late or for nothing asked. */
  function imageAnswer(body) {
    if (!body || typeof body !== "object" || typeof body.id !== "string") throw fail(400, "id is missing");
    if (!images.answer(body)) throw fail(404, "nobody is waiting for that answer");
    return { ok: true };
  }

  /**
   * A page's own edit, made on its copy of the picture: { label, doc, files, mode, base }. If the picture is not the one the
   * page started from (the PM edited it meanwhile), nothing is saved and the answer is { status: 409, body: the current picture },
   * for the page to redo its edit on that. Resolves { status, body }; a bad document is a 400.
   */
  function imageCommit(body, by) {
    if (!body || typeof body !== "object") throw fail(400, "the edit is missing");
    const { label, doc, files, mode: wantMode, base } = body;
    if (base !== undefined && JSON.stringify(base) !== JSON.stringify(ws.state.image ?? null)) {
      return { status: 409, body: { ok: false, error: "The picture changed meanwhile.", image: ws.state.image ?? null, rev: ws.state.rev } };
    }
    if (files !== undefined && (files === null || typeof files !== "object" || Array.isArray(files))) throw fail(400, "files must be an object");
    let clean;
    try {
      clean = images.resolveDoc(doc, files || {});
    } catch (err) {
      throw fail(400, err.message);
    }
    ws.mutate(String(label || "Edit image").slice(0, 120), by, (s) => {
      s.image = clean;
      return "ok";
    });
    if (wantMode && mode() !== "image") bus.emit("studio.mode", { mode: "image" });
    return { status: 200, body: { ok: true, image: ws.state.image, rev: ws.state.rev } };
  }

  /** The page as index.html, without Anvil's ids; uploads stay as assets/<file>. */
  function exportHtml() {
    return web.stripIds(ws.state.web.html);
  }

  const prefix = () => VIEW_PREFIX + key;

  /** A new preview key: the old preview address stops working, and the open pages are told to ask for the new one. */
  function rotateKey() {
    key = newKey();
    bus.emit("studio.key", {});
    return { prefix: prefix() };
  }

  /** True for anything under /api/studio/view/: all of it is answered here (a 404 unless key and path are right), never by a token. */
  const isView = (p) => String(p).startsWith("/api/studio/view/");

  /**
   * Answers one keyed preview request (GET or HEAD) on res. A wrong key, a missing file, a file outside assets/ or a bad path
   * is a 404. The preview page is never stored; an upload may be kept a while (its name never changes).
   */
  function serveView(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    const m = VIEW_RE.exec(url.pathname);
    const notFound = () => {
      res.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(JSON.stringify({ error: "not found" }));
    };
    if (!m || (req.method !== "GET" && req.method !== "HEAD") || !sameKey(decodeURIComponentSafe(m[1]), key)) return notFound();
    if (m[2] === "preview") {
      const body = Buffer.from(previewHtml(ws.state.web.html));
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": body.length,
        "Content-Security-Policy": PREVIEW_CSP,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      });
      return res.end(req.method === "HEAD" ? undefined : body);
    }
    const name = decodeURIComponentSafe(m[3]);
    if (!name || name.startsWith(".") || /[/\\\0]/.test(name)) return notFound();
    const file = path.join(assetDir, name);
    if (path.dirname(file) !== assetDir) return notFound();
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return notFound();
    }
    if (!st.isFile()) return notFound();
    const type = MIME[path.extname(name).toLowerCase()];
    const head = {
      "Content-Type": type || "application/octet-stream",
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=3600",
      "Content-Security-Policy": ASSET_CSP,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...(type ? {} : { "Content-Disposition": "attachment" }),
    };
    const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    let start = 0;
    let end = st.size - 1;
    let status = 200;
    if (r && (r[1] || r[2])) {
      start = r[1] ? Number(r[1]) : Math.max(0, st.size - Number(r[2]));
      end = r[1] && r[2] ? Math.min(Number(r[2]), st.size - 1) : st.size - 1;
      if (start >= st.size || start > end) {
        res.writeHead(416, { ...head, "Content-Range": `bytes */${st.size}` });
        return res.end();
      }
      status = 206;
      head["Content-Range"] = `bytes ${start}-${end}/${st.size}`;
    }
    head["Content-Length"] = st.size === 0 ? 0 : end - start + 1;
    res.writeHead(status, head);
    if (req.method === "HEAD" || st.size === 0) return res.end();
    const stream = fs.createReadStream(file, { start, end });
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  }

  function close() {
    clearTimeout(stateTimer);
    images.close();
    ws.close();
  }

  return {
    ws,
    dataDir,
    assetDir,
    publicState,
    catalog,
    action,
    upload,
    imageRaw,
    imageData,
    imageAsset,
    modelData,
    landData,
    landModel,
    landArt,
    pointerText,
    imageAnswer,
    imageCommit,
    exportHtml,
    // Game Studio: the routes in server/index.js call these (each takes the game's id, or the body of the request).
    games,
    gameList: () => ({ games: games.list(), current: games.current() }),
    gameNew: (name) => ({ game: { ...games.create(name), stages: stageList() } }),
    gameSelect: (id) => ({ current: games.setCurrent(id) }),
    // The full game, with the stages the UI shows (the stages are not stored: they are STAGES in game.mjs).
    gameGet: (id) => ({ ...games.get(id), stages: stageList() }),
    gameSet: (id, b) => games.set(id, b),
    gameRemove: (id, b) => games.remove(id, b && b.address),
    gameMsg: (id, b) => games.message(id, b),
    gameMsgs: (id, n) => ({ msgs: games.messages(id, n) }),
    gameStage: (id, b) => games.setStage(id, b && b.stage),
    gameRename: (id, b) => games.rename(id, b && b.name),
    gameBrief: (id) => ({ text: games.brief(id) }),
    gameTool,
    previewPrefix: () => ({ prefix: prefix() }),
    rotateKey,
    isView,
    serveView,
    close,
  };
}

function decodeURIComponentSafe(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return "";
  }
}
