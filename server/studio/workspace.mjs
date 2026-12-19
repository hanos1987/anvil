// Ported from Anvil Studio v0.17.0 (server/workspace.js, MIT, see LICENSE here). Kept as close to Studio's file as possible,
// so a later Studio version is easy to pull in. What Anvil changed:
// - No doc, PM model or imported projects in the state: Doc mode is Anvil's own docs (M5), the PM is Anvil's, and project import
//   is not carried over. The open image (Image mode, imagedoc.mjs) and the 3D scene (scene.mjs) are here, as in Studio; 3D
//   mode's cursor tool is its own field (tool3d), like imageTool.
// - No mode in the state: in Anvil the mode is kept per device (app/renderer/studio.js). The cursor tools stay here (tool for Web
//   mode, imageTool for Image mode, tool3d for 3D mode), so every open Anvil page and the PM see the same ones.
// The workspace: one shared state for every connected window (desktop app,
// browser, the PM). Every change goes through mutate(), which
// records a named, undoable history step and tells every client.
import fs from "node:fs";
import * as clock from "./clock.mjs";
import path from "node:path";
import { EventEmitter } from "node:events";
import * as web from "./web.mjs";
import { summary as imageSummary } from "./imagedoc.mjs";
import * as scene from "./scene.mjs";

export const MODES = ["doc", "web", "image", "app", "3d", "cad", "game"];
export const TOOLS = {
  doc: ["text"],
  web: ["select", "interact", "text"],
  image: ["move", "brush", "pencil", "eraser", "fill", "rect_select", "ellipse_select", "lasso", "wand", "crop", "text", "eyedropper", "hand"],
  app: ["select", "interact"],
  "3d": ["select", "move", "rotate", "scale", "box_select"],
  cad: ["select", "measure"],
  game: [], // Game Studio has no cursor tools yet (its stages are a doc, see game.mjs)
};
// Anvil: the mode whose cursor tools the shared tool is one of. Only Web mode has tools so far.
export const TOOL_MODE = "web";

const MAX_HISTORY = 200;

function freshState() {
  const state = {
    tool: "select",
    selected: null, // element id in Web mode
    imageTool: "brush", // the cursor tool in Image mode
    tool3d: "select", // the cursor tool in 3D mode
    selected3d: null, // what the owner points at in 3D mode: a scene object's id, or a thing on the open land (land.mjs)
    selectedMany3d: [], // the box selection on the open land: ids of props and collision circles (box-select.mjs)
    measured: {}, // model sizes the browser measured, by object id
    rev: 0, // bumps on every content change, so previews know to reload
    web: { html: web.STARTER_PAGE, nextId: 1 },
    image: null, // Image mode's open picture (imagedoc.mjs)
    scene: scene.freshScene(), // 3D mode (scene.mjs)
    landView: null, // 3D mode's open land: { name, layers, goto } (land.mjs)
    landEdits: {}, // the changes to each land, by its name
    assets: [],
    flow: { boxes: [], links: [], nextId: 1 },
  };
  const doc = web.load(state.web.html);
  web.tagAll(doc, state.web);
  state.web.html = web.serialize(doc);
  return state;
}

// The part of the state that undo rolls back. Tool and selection are view settings, so they are not part of a history step.
function contentOf(state) {
  return JSON.stringify({ web: state.web, assets: state.assets, flow: state.flow, scene: state.scene, landEdits: state.landEdits, image: state.image ?? null });
}

export class Workspace extends EventEmitter {
  constructor(dataDir) {
    super();
    this.dataDir = dataDir;
    this.file = path.join(dataDir, "workspace.json");
    this.history = [];
    this.redoStack = [];
    this.stepId = 1;
    this.landText = null; // the open land in words, for stateText (routes.mjs sets it)
    this.load();
  }

  load() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, "utf8"));
      this.state = { ...freshState(), ...saved.state };
      this.history = saved.history || [];
      this.redoStack = saved.redoStack || [];
      this.stepId = saved.stepId || this.history.length + 1;
    } catch {
      this.state = freshState();
    }
  }

  save() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow(), 150);
  }

  // Anvil: the write itself, so close() can finish a pending save at once.
  saveNow() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    const body = JSON.stringify({ state: this.state, history: this.history, redoStack: this.redoStack, stepId: this.stepId });
    fs.writeFileSync(this.file + ".tmp", body, { mode: 0o600 });
    fs.renameSync(this.file + ".tmp", this.file);
  }

  // Anvil: writes a pending save before the server stops.
  close() {
    if (this._saveTimer) this.saveNow();
  }

  changed(kind = "state") {
    this.save();
    this.emit("change", kind);
  }

  // View change (tool, selection): no history step.
  setView(fn) {
    fn(this.state);
    this.changed("view");
  }

  // Content change: named, undoable.
  // opts.coalesce: a key; back-to-back changes with the same key and author
  // within a minute merge into one step.
  mutate(label, by, fn, opts = {}) {
    const before = contentOf(this.state);
    const result = fn(this.state);
    const after = contentOf(this.state);
    if (before === after) return result; // nothing actually changed
    const last = this.history[this.history.length - 1];
    if (opts.coalesce && last && last.coalesce === opts.coalesce && last.by === by && !this.redoStack.length && Date.now() - Date.parse(last.at) < 60000) {
      last.at = new Date().toISOString();
      this.state.rev++;
      this.changed("content");
      return result;
    }
    this.history.push({ id: this.stepId++, label, by, at: new Date().toISOString(), before, ...(opts.coalesce ? { coalesce: opts.coalesce } : {}) });
    if (this.history.length > MAX_HISTORY) this.history.shift();
    this.redoStack = [];
    this.state.rev++;
    this.changed("content");
    return result;
  }

  // Load the page, let fn edit the DOM, re-tag ids, store it back.
  editPage(label, by, fn) {
    return this.mutate(label, by, (s) => {
      const doc = web.load(s.web.html);
      const result = fn(doc);
      web.tagAll(doc, s.web);
      s.web.html = web.serialize(doc);
      return result;
    });
  }

  page() {
    return web.load(this.state.web.html);
  }

  undo() {
    const step = this.history.pop();
    if (!step) return null;
    this.redoStack.push({ ...step, before: contentOf(this.state) });
    Object.assign(this.state, JSON.parse(step.before));
    this.state.rev++;
    this.changed("content");
    return step;
  }

  redo() {
    const step = this.redoStack.pop();
    if (!step) return null;
    this.history.push({ ...step, before: contentOf(this.state) });
    Object.assign(this.state, JSON.parse(step.before));
    this.state.rev++;
    this.changed("content");
    return step;
  }

  // What every client gets over the wire.
  publicState() {
    const doc = this.page();
    return {
      tool: this.state.tool,
      tools: TOOLS[TOOL_MODE],
      imageTool: this.state.imageTool,
      imageTools: TOOLS.image,
      image: this.state.image || null,
      tool3d: this.state.tool3d,
      tools3d: TOOLS["3d"],
      scene: this.state.scene,
      selected3d: this.state.selected3d,
      selectedMany3d: this.state.selectedMany3d,
      measured: this.state.measured,
      modes: MODES,
      selected: this.state.selected,
      selectedInfo: this.state.selected && web.byId(doc, this.state.selected) ? web.elementInfo(web.byId(doc, this.state.selected)) : null,
      rev: this.state.rev,
      pageTitle: web.pageTitle(doc),
      outline: web.outline(doc, 12, 400),
      assets: this.state.assets,
      flow: this.state.flow,
      history: this.history.slice(-60).map(({ id, label, by, at }) => ({ id, label, by, at })),
      canUndo: this.history.length > 0,
      canRedo: this.redoStack.length > 0,
    };
  }

  // get_state(): the workspace as text, for the PM. mode is the Studio mode the owner's device last reported (Anvil keeps the mode
  // per device), or null when he is in Home or no device has said.
  stateText(mode = null) {
    const s = this.state;
    const doc = this.page();
    const sel = s.selected ? web.byId(doc, s.selected) : null;
    const lines = [
      clock.nowLine(),
      `Mode: ${mode || "home (Anvil's tabs)"} | Web cursor tool: ${s.tool} (tools in Web mode: ${TOOLS[TOOL_MODE].join(", ")})`,
      `Selected: ${sel ? web.describe(sel) : "nothing"}`,
      `Page: "${web.pageTitle(doc)}", ${doc.body.querySelectorAll("*").length} elements in body`,
      `Assets (${s.assets.length}): ${s.assets.map((a) => `${a.id} ${a.type} "${a.name}"`).join("; ") || "none"}`,
      `Flow: ${s.flow.boxes.length} boxes, ${s.flow.links.length} links`,
      `Image: ${s.image ? `"${s.image.title}" ${s.image.width}×${s.image.height}, ${s.image.layers.length} layers` : "none open"} (Image cursor tool: ${s.imageTool})`,
      `3D scene: ${s.scene.objects.length} objects, selected ${s.selected3d || "nothing"} (3D cursor tool: ${s.tool3d})`,
      `Last steps: ${this.history.slice(-5).map((h) => `#${h.id} ${h.label} (${h.by})`).join("; ") || "none"}`,
      "",
      ...(mode === "image" ? ["Image (call image_get for the latest, image_look to see it):", imageSummary(s.image), ""] : []),
      ...(mode === "3d" ? ["3D scene (call 3d_get for the latest, 3d_look to see it):", scene.sceneText(s.scene, s.measured, s.selected3d), ""] : []),
      ...(mode === "3d" && s.landView && this.landText ? [this.landText(), ""] : []),
      "Page outline (depth 3; call web_get_outline for more):",
      web.outline(doc, 3, 120),
    ];
    return lines.join("\n");
  }
}
