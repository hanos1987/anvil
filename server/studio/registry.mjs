import { ownerName } from '../local.js';
// Ported from Anvil Studio v0.17.0 (server/registry.js, MIT, see LICENSE here). Kept as close to Studio's file as possible, so
// a later Studio version is easy to pull in. Anvil carries only these commands: get_state, set_mode, set_tool, the history
// (undo, redo, history_list), the 15 web_* commands, the 14 image_* commands, the 18 3d_* commands (Studio's scene_* and
// viewport_look, renamed), chat_show_media, ui_set_pane, the assets (asset_list, asset_add_url, asset_add_file, asset_remove,
// asset_place) and the flow (5). Doc, memory, leads, timers, keys, projects, backend (Blender), usage_stats, set_pm_model and image_ai_redraw
// (ComfyUI stays off) are left out. What Anvil changed in the ones kept:
// - set_mode asks every open Anvil page to switch (ctx.setMode), since the mode is kept per device, not in the workspace.
// - set_tool takes Web mode's tools, or Image or 3D mode's when the owner's device is in that mode (the cursor tools are separate
//   state), or the mode it is told.
// - The 3d_* commands check what comes in (scene.mjs); 3d_add_model takes self-contained uploads, or a .glb or .gltf file on
//   this computer (path); 3d_look asks an open Anvil page the way image_look does; 3d_report_bounds is for the page alone.
// - image_open takes uploads only (no web download, no file on this computer); image_look hands the pictures over as image data
//   (the MCP wrapper sends them as pictures); the pixel work asks an open Anvil page (ctx.image, imagedoc.mjs).
// - asset_add_url refuses addresses on this computer, the home network or Anvil's own host (urlguard.mjs). asset_add_file copies
//   a file from this computer, only from the Iteration Viewer's folders, read-only and checked (local-files.mjs).
// - chat_show_media takes media pane assets and http(s) addresses only, never a file on this computer, and Anvil's chat
//   shows them (ctx.showMedia).
// - ui_set_pane tells Anvil's open pages over the websocket (ctx.setPane).
// The ctx every command gets: { ws, by, assetDir, localRoots(), image, mode(), setMode(mode), setPane(pane, open), showMedia(media), ownHosts }.
// The action registry. Every control in the UI is a named command here, and
// the PM gets this same list as its tools. Add a command once and both the
// person and the PM can use it.
import * as web from "./web.mjs";
import { MODES, TOOLS, TOOL_MODE } from "./workspace.mjs";
import { checkAssetUrl, isUploadUrl } from "./urlguard.mjs";
import * as imagedoc from "./imagedoc.mjs";
import * as scene from "./scene.mjs";
import * as landmod from "./land.mjs";
import * as boxsel from "./box-select.mjs";
import * as landart from "./land-art.mjs";
import * as landwater from "./land-water.mjs";
import * as landmarkers from "./land-markers.mjs";
import * as bulk from "./land-bulk.mjs";
import * as landshapes from "./land-shapes.mjs";
import * as landprobe from "./land-probe.mjs";
import * as windowcheck from "./window-check.mjs";
// The code renderer's checks (app/renderer/imagecode-lib.js, a UMD file): the same rules the page applies, so a bad argument is
// refused here, before any page is asked.
import codeLib from "../../app/renderer/imagecode-lib.js";
import { readLocalFile, storeCopy } from "./local-files.mjs";
import fs from "node:fs";
import path from "node:path";

const str = (description, extra = {}) => ({ type: "string", description, ...extra });
const num = (description) => ({ type: "number", description });
const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const vec3 = (description) => ({ type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description });

const POSITIONS = ["before", "after", "prepend", "append"];

// Image mode: image_draw's gradient fill, the keys the page's engine reads (makePaint in app/renderer/imageengine.js). A stop is
// [offset, color], so its two items are of different types.
const GRADIENT = {
  ...obj(
    {
      type: str("linear (default) or radial", { enum: ["linear", "radial"] }),
      x1: num("linear: start x, image px (default 0)"),
      y1: num("linear: start y (default 0)"),
      x2: num("linear: end x (default 100)"),
      y2: num("linear: end y (default 0)"),
      cx: num("radial: center x, image px (default 0)"),
      cy: num("radial: center y (default 0)"),
      r: num("radial: radius px (default 100)"),
      stops: { type: "array", minItems: 1, description: "[[offset 0-1, color], ...], like [[0,'#fff'],[1,'#000']]", items: { type: "array", minItems: 2, maxItems: 2, items: { anyOf: [{ type: "number" }, { type: "string" }] } } },
    },
    ["stops"],
  ),
  description: "Gradient fill: {type, stops, x1, y1, x2, y2 (linear) or cx, cy, r (radial)}",
};

// 3D mode: the shapes that can be added, the angles 3d_look knows, and what it says when no page answers.
const SHAPES = scene.KINDS.filter((k) => k !== "model");
const VIEWS = ["current", "front", "back", "left", "right", "top", "three_quarter"];
// A place for a shape or a land thing: on the open land, [x, z] sits it on the ground.
const spot = (description) => ({ type: "array", items: { type: "number" }, minItems: 2, maxItems: 3, description });
const isSceneId = (id) => /^o\d+$/.test(id);
const LOOK_ERRORS = {
  none: `No Anvil window is open (desktop app or browser), so there's no viewport to look at. Ask ${ownerName()} to open Anvil, or read the scene as data with 3d_get.`,
  late: "No Anvil window sent a picture in time. It may be in the background or still loading models; try again, or use 3d_get.",
};
const WINDOW_ERRORS = {
  none: LOOK_ERRORS.none,
  late: "No Anvil window answered the window check in time. It may be in the background or still loading; try again.",
};

function insertNodes(target, position, nodes) {
  if (position === "before") for (const n of nodes) target.parentNode.insertBefore(n, target);
  else if (position === "after") {
    let ref = target.nextSibling;
    for (const n of nodes) target.parentNode.insertBefore(n, ref);
  } else if (position === "prepend") {
    const first = target.firstChild;
    for (const n of nodes) target.insertBefore(n, first);
  } else for (const n of nodes) target.appendChild(n);
}

function assetTag(asset) {
  const src = asset.url;
  const alt = asset.name.replace(/"/g, "&quot;");
  if (asset.type === "image") return `<img src="${src}" alt="${alt}" style="max-width: 100%">`;
  if (asset.type === "video") return `<video src="${src}" controls style="max-width: 100%"></video>`;
  if (asset.type === "audio") return `<audio src="${src}" controls></audio>`;
  return `<a href="${src}">${alt}</a>`;
}

// ---- 3D mode's open land (land.mjs) ----

// The open land and the edits on it, or a clear refusal.
function openLand({ ws, lands }) {
  const view = ws.state.landView;
  if (!view) throw new Error("No land is open. Open one with 3d_open_land {name}.");
  const land = lands.get(view.name);
  const edits = ws.state.landEdits[view.name] || landmod.emptyEdits(land);
  return { view, land: landwater.liveLand(land, edits), edits };
}

// The open land for 3d_probe and the data pictures: built from a copy of the edits. liveLand (land-water.mjs) keeps the land it
// made for each terrain object, and a terrain change made in place after that would leave the kept land stale.
function probeLand(ctx) {
  const { view, land } = openLand(ctx);
  const edits = structuredClone(ctx.ws.state.landEdits[view.name] || landmod.emptyEdits(land));
  return { view, land: landwater.liveLand(ctx.lands.get(view.name), edits), edits };
}

// A change to the open land as one named step. fn works on a copy, so a refused change leaves nothing behind.
// fn gets the land with the terrain edits as they are before the change (the heights it reads are the land's).
function editLand(ctx, label, fn) {
  const { view, land } = openLand(ctx);
  return ctx.ws.mutate(label, ctx.by, (s) => {
    const edits = s.landEdits[view.name] ? structuredClone(s.landEdits[view.name]) : landmod.emptyEdits(land);
    const result = fn(landwater.liveLand(land, edits), edits);
    s.landEdits[view.name] = edits;
    return result;
  });
}

/**
 * Brings the land's edits into the workspace: from edits.json when the workspace has none (a lost or new workspace), and
 * matched again when the land was exported from another version of the game. A file changed on disk since this process last
 * read or wrote it (another writer) is read again. Not a history step.
 */
export function loadEdits(ws, lands, land) {
  const had = ws.state.landEdits[land.name];
  const changed = !!had && lands.editsChanged(land.name);
  if (had && had.gameCommit === land.gameCommit && !changed) return;
  const ops = had && !changed ? landmod.opsOf(had) : lands.readEdits(land.name)?.ops;
  ws.setView((s) => (s.landEdits[land.name] = ops ? landmod.editsFromOps(land, ops) : landmod.emptyEdits(land)));
}

/** The thing with this id, in the scene or on the open land: { id, name, type, pos, layer }, or null. */
export function pointed(ws, lands, id) {
  if (typeof id !== "string" || !id) return null;
  const o = ws.state.scene.objects.find((x) => x.id === id);
  if (o) return { id, name: o.name, type: o.kind, pos: o.position.map((n) => Math.round(n * 100) / 100), layer: "scene" };
  const view = ws.state.landView;
  if (!view || isSceneId(id)) return null;
  try {
    return landmod.describe(lands.get(view.name), ws.state.landEdits[view.name], id);
  } catch {
    return null;
  }
}

/** The box selection's ids (box-select.mjs), a copy. */
export const selectionIds = (ws) => [...(ws.state.selectedMany3d || [])];

/** The open land as the pages get it (and a look), or null. */
export function landState(ws, lands) {
  const view = ws.state.landView;
  if (!view) return null;
  try {
    const land = lands.get(view.name);
    const edits = ws.state.landEdits[view.name];
    return {
      name: view.name,
      title: land.title,
      version: land.version,
      gameCommit: land.gameCommit,
      layers: view.layers,
      opacity: view.opacity ?? 0.7,
      goto: view.goto,
      changes: landmod.changes(land, edits),
      art: landart.artNow(land, edits),
      water: landwater.waterInfo(land, edits),
      terrain: landwater.packPairs(landwater.terrainPairs(edits)),
      edits: landmod.editCount(edits),
      selected: boxsel.marks(land, edits, selectionIds(ws)),
      markers: landmarkers.markersPage(land, edits),
    };
  } catch (err) {
    return { name: view.name, error: err.message };
  }
}

/** The open land in a few lines, for 3d_get and get_state. */
export function landSummary(ws, lands) {
  const st = landState(ws, lands);
  if (!st) {
    const have = lands.names();
    return have.length ? `No land open. Lands: ${have.join(", ")} (3d_open_land).` : "No land open.";
  }
  if (st.error) return `Land ${st.name}: ${st.error}`;
  const land = lands.get(st.name);
  const at = pointed(ws, lands, ws.state.selected3d);
  const gp = landmarkers.markersSummary(land, ws.state.landEdits[st.name]);
  return [
    `Land open: ${land.title} (${st.name}), ${land.d.sizeM} m square, x east, z south, y up. ${land.d.props.length} props, ${land.d.colliders.length} collision circles.`,
    `Layers on: ${landmod.LAYERS.filter((l) => st.layers[l]).join(", ") || "none"}. Off: ${landmod.LAYERS.filter((l) => !st.layers[l]).join(", ") || "none"}.`,
    ...(gp ? [gp] : []),
    landart.artText(land, ws.state.landEdits[st.name]),
    landwater.waterText(land, ws.state.landEdits[st.name], landmod.allProps(land, ws.state.landEdits[st.name])),
    `Changed things: ${st.edits}${st.edits ? ` (written to ${st.name}/edits.json)` : ""}. Pointing at: ${at ? landmod.pointerText(at) : "nothing"}.`,
    ...(st.changes.shapes ? [`Changed shapes: ${landshapes.shapeCount(ws.state.landEdits[st.name])}.`] : []),
    boxsel.selectionText(selectionIds(ws), land, ws.state.landEdits[st.name]),
  ].join("\n");
}

export const ACTIONS = [
  // ---- Workspace ----
  {
    name: "get_state",
    group: "workspace",
    description: "Read the whole workspace as text: mode, cursor tool, selection, page outline, assets, flow and recent history steps.",
    input_schema: obj({}),
    run: ({ ws, mode }) => ws.stateText(mode ? mode() : null),
  },
  {
    name: "set_mode",
    group: "workspace",
    description: `Flip the top mode switch on every Anvil page ${ownerName()} has open. One of: home (Anvil's usual tabs), ${MODES.join(", ")}. Web, image and 3d are built; game is Game Studio (the Blockout doc, use the game_* tools); doc comes in a later step; app and cad show a placeholder. Only switch when ${ownerName()} asks.`,
    input_schema: obj({ mode: str("Mode to switch to", { enum: ["home", ...MODES] }) }, ["mode"]),
    run: ({ setMode }, { mode }) => {
      const pages = setMode(mode);
      return pages ? `Mode is now ${mode}.` : `No Anvil page is open, so nothing switched. ${ownerName()}'s next page opens in the mode it was in.`;
    },
  },
  {
    name: "set_tool",
    group: "workspace",
    description:
      `Switch the person's cursor tool. Web mode: select (click points at an element), interact (click works like a normal browser), text (click a text element to type in it). Image mode (when ${ownerName()} is in it): ` + TOOLS.image.join(", ") + `. 3D mode (when ${ownerName()} is in it): ` + TOOLS["3d"].join(", ") + ".",
    input_schema: obj({ tool: str("Tool name for the current mode"), mode: str(`Whose tool it is (default: the mode ${ownerName()} is in)`, { enum: ["web", "image", "3d"] }) }, ["tool"]),
    run: ({ ws, mode }, { tool, mode: wanted }) => {
      // The owner's device says which mode it is in; Image and 3D mode's tools are kept apart from Web mode's.
      const current = wanted || (mode ? mode() : null);
      const name = current === "image" || current === "3d" ? current : TOOL_MODE;
      const allowed = TOOLS[name] || [];
      if (!allowed.includes(tool)) throw new Error(`Tool "${tool}" isn't in ${name} mode. Choose from: ${allowed.join(", ")}`);
      const field = name === "image" ? "imageTool" : name === "3d" ? "tool3d" : "tool";
      ws.setView((s) => (s[field] = tool));
      return `Cursor tool is now ${tool}.`;
    },
  },
  {
    name: "undo",
    group: "history",
    description: "Undo the last change (any change, by the person or the PM).",
    input_schema: obj({}),
    run: ({ ws }) => {
      const step = ws.undo();
      return step ? `Undid step #${step.id}: ${step.label}` : "Nothing to undo.";
    },
  },
  {
    name: "redo",
    group: "history",
    description: "Redo the last undone change.",
    input_schema: obj({}),
    run: ({ ws }) => {
      const step = ws.redo();
      return step ? `Redid step #${step.id}: ${step.label}` : "Nothing to redo.";
    },
  },
  {
    name: "history_list",
    group: "history",
    description: "List the named history steps, newest last.",
    input_schema: obj({}),
    run: ({ ws }) => ws.history.map((h) => `#${h.id} ${h.label} (by ${h.by}, ${h.at})`).join("\n") || "No steps yet.",
  },

  // ---- Web mode: reading ----
  {
    name: "web_get_outline",
    group: "web",
    description: "Read the page structure as an indented outline. Each line is [id] <tag#id.class> \"text\". Use the [id] values with the other web_ commands.",
    input_schema: obj({ root_id: str("Optional element id to outline only that subtree"), max_depth: num("How deep to go (default 8)") }),
    run: ({ ws }, { root_id, max_depth }) => {
      const doc = ws.page();
      if (!root_id) return web.outline(doc, max_depth || 8);
      const el = web.mustGet(doc, root_id);
      const fakeDoc = { body: el };
      return web.outline(fakeDoc, max_depth || 8);
    },
  },
  {
    name: "web_get_element",
    group: "web",
    description: "Read one element: tag, attributes, text, its path from <body>, and its HTML.",
    input_schema: obj({ id: str("Element id, like e12") }, ["id"]),
    run: ({ ws }, { id }) => JSON.stringify(web.elementInfo(web.mustGet(ws.page(), id)), null, 2),
  },
  {
    name: "web_find",
    group: "web",
    description: "Find elements by a CSS selector, or by text they contain. Returns matching ids.",
    input_schema: obj({ selector: str("CSS selector, like 'h1' or '.card'"), text: str("Text to look for (case-insensitive)") }),
    run: ({ ws }, { selector, text }) => {
      const doc = ws.page();
      let els = selector ? [...doc.body.querySelectorAll(selector)] : [...doc.body.querySelectorAll("*")];
      if (text) {
        const t = text.toLowerCase();
        els = els.filter((el) => (el.textContent || "").toLowerCase().includes(t));
        // keep the deepest matches only
        els = els.filter((el) => !els.some((o) => o !== el && el.contains(o)));
      }
      return els.slice(0, 50).map(web.describe).join("\n") || "No matches.";
    },
  },
  {
    name: "web_get_page_css",
    group: "web",
    description: "Read the page's main stylesheet (the <style id=\"anvil-page-css\"> block).",
    input_schema: obj({}),
    run: ({ ws }) => web.ensurePageCss(ws.page()).textContent || "(empty)",
  },
  {
    name: "web_export_html",
    group: "web",
    description: "Read the full page HTML as it would be exported (without Anvil's ids).",
    input_schema: obj({}),
    run: ({ ws }) => web.stripIds(ws.state.web.html),
  },

  // ---- Web mode: editing (each is one undoable step) ----
  {
    name: "web_select",
    group: "web",
    description: "Select an element, the same as the person clicking it with the select tool. Pass an empty id to clear.",
    input_schema: obj({ id: str("Element id, or empty to clear") }, ["id"]),
    run: ({ ws }, { id }) => {
      if (!id) {
        ws.setView((s) => (s.selected = null));
        return "Selection cleared.";
      }
      const el = web.mustGet(ws.page(), id);
      ws.setView((s) => (s.selected = el.getAttribute(web.ID_ATTR)));
      return `Selected ${web.describe(el)}`;
    },
  },
  {
    name: "web_set_text",
    group: "web",
    description: "Replace an element's text. Only for elements with no child elements (use web_replace_element otherwise).",
    input_schema: obj({ id: str("Element id"), text: str("New text") }, ["id", "text"]),
    run: ({ ws, by }, { id, text }) =>
      ws.editPage(`Set text of ${id}`, by, (doc) => {
        const el = web.mustGet(doc, id);
        if (el.children.length) throw new Error(`${id} has child elements; use web_replace_element so they aren't lost.`);
        el.textContent = text;
        return `Text of ${web.describe(el)} set.`;
      }),
  },
  {
    name: "web_set_style",
    group: "web",
    description: "Set inline CSS properties on one element, merged with what's there. Pass an empty string as a value to remove that property.",
    input_schema: obj(
      { id: str("Element id"), styles: { type: "object", description: "CSS property to value, like {\"color\": \"#c00\", \"padding\": \"12px\"}", additionalProperties: { type: "string" } } },
      ["id", "styles"],
    ),
    run: ({ ws, by }, { id, styles }) =>
      ws.editPage(`Style ${id}: ${Object.keys(styles).join(", ")}`, by, (doc) => {
        const el = web.mustGet(doc, id);
        const map = web.parseStyle(el.getAttribute("style"));
        for (const [k, v] of Object.entries(styles)) map[k.trim().toLowerCase()] = v;
        const out = web.styleToString(map);
        if (out) el.setAttribute("style", out);
        else el.removeAttribute("style");
        return `Style on ${id} is now: ${out || "(none)"}`;
      }),
  },
  {
    name: "web_set_attribute",
    group: "web",
    description: "Set an attribute (like href, src, class, alt) on an element. Pass remove: true to delete it.",
    input_schema: obj({ id: str("Element id"), name: str("Attribute name"), value: str("New value"), remove: { type: "boolean", description: "Delete the attribute" } }, ["id", "name"]),
    run: ({ ws, by }, { id, name, value, remove }) => {
      if (name === web.ID_ATTR) throw new Error("That attribute is managed by Anvil.");
      if (/^on/i.test(name)) throw new Error("Inline event handlers aren't allowed; add a <script> with web_insert_html instead.");
      return ws.editPage(`${remove ? "Remove" : "Set"} ${name} on ${id}`, by, (doc) => {
        const el = web.mustGet(doc, id);
        if (remove) el.removeAttribute(name);
        else el.setAttribute(name, value ?? "");
        return `${web.describe(el)} updated.`;
      });
    },
  },
  {
    name: "web_replace_element",
    group: "web",
    description: "Replace an element (and everything inside it) with new HTML.",
    input_schema: obj({ id: str("Element id"), html: str("Replacement HTML") }, ["id", "html"]),
    run: ({ ws, by }, { id, html }) =>
      ws.editPage(`Replace ${id}`, by, (doc) => {
        const el = web.mustGet(doc, id);
        if (el === doc.body) throw new Error("Use web_replace_page to replace the whole body.");
        const nodes = web.fragment(doc, html);
        insertNodes(el, "before", nodes);
        el.remove();
        return `Replaced ${id}. New ids are assigned; read the outline again before editing inside it.`;
      }),
  },
  {
    name: "web_insert_html",
    group: "web",
    description: "Insert new HTML before, after, or inside (prepend/append) an element.",
    input_schema: obj({ target_id: str("Element id"), position: str("Where to insert", { enum: POSITIONS }), html: str("HTML to insert") }, ["target_id", "position", "html"]),
    run: ({ ws, by }, { target_id, position, html }) =>
      ws.editPage(`Insert ${position} ${target_id}`, by, (doc) => {
        const el = web.mustGet(doc, target_id);
        if (el === doc.body && (position === "before" || position === "after")) throw new Error("Use prepend or append on <body>.");
        insertNodes(el, position, web.fragment(doc, html));
        return `Inserted ${position} ${target_id}.`;
      }),
  },
  {
    name: "web_remove_element",
    group: "web",
    description: "Delete an element and everything inside it.",
    input_schema: obj({ id: str("Element id") }, ["id"]),
    run: ({ ws, by }, { id }) =>
      ws.editPage(`Remove ${id}`, by, (doc) => {
        const el = web.mustGet(doc, id);
        if (el === doc.body) throw new Error("Can't remove <body>.");
        const d = web.describe(el);
        el.remove();
        return `Removed ${d}.`;
      }),
  },
  {
    name: "web_set_page_css",
    group: "web",
    description: "Replace the page's main stylesheet (the <style id=\"anvil-page-css\"> block). Read it first with web_get_page_css.",
    input_schema: obj({ css: str("Full stylesheet") }, ["css"]),
    run: ({ ws, by }, { css }) =>
      ws.editPage("Edit page stylesheet", by, (doc) => {
        web.ensurePageCss(doc).textContent = css;
        return "Stylesheet updated.";
      }),
  },
  {
    name: "web_set_title",
    group: "web",
    description: "Set the page's <title>.",
    input_schema: obj({ title: str("Page title") }, ["title"]),
    run: ({ ws, by }, { title }) =>
      ws.editPage("Set page title", by, (doc) => {
        let t = doc.querySelector("title");
        if (!t) {
          t = doc.createElement("title");
          doc.head.appendChild(t);
        }
        t.textContent = title;
        return `Title is now "${title}".`;
      }),
  },
  {
    name: "web_replace_page",
    group: "web",
    description: "Replace the whole page with a new HTML document. Use for a fresh start or a big redesign; prefer smaller edits otherwise.",
    input_schema: obj({ html: str("Full HTML document") }, ["html"]),
    run: ({ ws, by }, { html }) =>
      ws.mutate("Replace whole page", by, (s) => {
        const doc = web.load(/<html[\s>]/i.test(html) ? html : `<!DOCTYPE html><html><head></head><body>${html}</body></html>`);
        web.tagAll(doc, s.web);
        s.web.html = web.serialize(doc);
        return "Page replaced.";
      }),
  },

  // ---- PM chat: media and the layout ----
  {
    name: "chat_show_media",
    group: "chat",
    description:
      "Show pictures, audio or video in your chat reply, so the person sees them right there. Each source is a media pane asset id (a12), a media pane file (assets/...) or an http(s) address. Files kept in Anvil (uploads) show in the chat; a web address can't be shown there, so the answer says to put the link in your reply. Never a file on this computer. Use it whenever showing beats describing.",
    input_schema: obj(
      {
        items: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          description: "What to show, in order",
          items: obj({ source: str("Asset id, assets/... file or http(s) address"), caption: str("A few words under it"), type: str("image, video or audio, if the name doesn't make it clear", { enum: ["image", "video", "audio"] }) }, ["source"]),
        },
        add_to_media: { type: "boolean", description: "Also add each web address to the media pane (default false)" },
      },
      ["items"],
    ),
    run: async ({ ws, by, assetDir, showMedia, ownHosts }, { items, add_to_media = false }) => {
      const media = items.map((it) => ({ ...chatMedia(ws, assetDir, it), caption: it.caption ? String(it.caption).slice(0, 200) : "" }));
      let added = [];
      if (add_to_media) {
        const fresh = media.filter((m) => !m.asset);
        // Anvil: the same guard as asset_add_url, so the media pane never links to this computer or the home network.
        for (const m of fresh) m.url = checkAssetUrl(m.url, ownHosts);
        if (fresh.length)
          ws.mutate(`Add ${fresh.length} from the chat to the media pane`, by, (st) => {
            for (const m of fresh) {
              const id = "a" + (st.assets.length ? Math.max(...st.assets.map((a) => Number(a.id.slice(1)))) + 1 : 1);
              st.assets.push({ id, name: m.name, type: m.type, url: m.url });
              m.asset = id;
              added.push(id);
            }
            return "ok";
          });
      }
      // Anvil: the chat shows what is kept in Anvil; the answer lists what it showed and the links it could not.
      const shown = showMedia ? await showMedia(media) : "";
      const list = media.map((m) => `${m.type} "${m.name}"${m.asset ? ` (${m.asset})` : ""}`).join(", ");
      return { text: `${shown || `Showing in the chat: ${list}.`}${added.length ? ` Added to the media pane as ${added.join(", ")}.` : ""}`, images: [], media };
    },
  },
  {
    name: "ui_set_pane",
    group: "ui",
    description: "Open or close a pane of the Studio layout on the person's open Anvil pages: the left pane (Page / History / Commands), the bottom media pane, or the PM chat itself.",
    input_schema: obj({ pane: str("Which pane", { enum: ["left", "media", "pm"] }), open: { type: "boolean", description: "true to open, false to close" } }, ["pane", "open"]),
    run: ({ setPane }, { pane, open }) => {
      const tabs = setPane(pane, !!open);
      return tabs ? `${open ? "Opened" : "Closed"} the ${pane} pane.` : "No Anvil page is open, so there's no layout to change.";
    },
  },

  // ---- Assets / media pane ----
  {
    name: "asset_list",
    group: "assets",
    description: "List the assets in the media pane.",
    input_schema: obj({}),
    run: ({ ws }) => ws.state.assets.map((a) => `${a.id} ${a.type} "${a.name}" ${a.url}`).join("\n") || "No assets yet.",
  },
  {
    name: "asset_add_url",
    group: "assets",
    description: "Add an asset to the media pane by web address (an image, video or audio file). It is linked, not downloaded. Addresses on this computer, the home network or Anvil's own site are refused.",
    input_schema: obj({ url: str("https address of the file"), name: str("Display name"), type: str("Kind", { enum: ["image", "video", "audio", "model", "other"] }) }, ["url", "type"]),
    run: ({ ws, by, ownHosts }, { url: given, name, type }) => {
      // Anvil: an upload's own address (assets/<file>), or a checked http(s) one, stored as the parser wrote it.
      const url = isUploadUrl(given) ? given : checkAssetUrl(given, ownHosts);
      return ws.mutate(`Add asset ${name || url}`, by, (s) => {
        const id = "a" + (s.assets.length ? Math.max(...s.assets.map((a) => Number(a.id.slice(1)))) + 1 : 1);
        s.assets.push({ id, name: name || url.split("/").pop(), type, url });
        return `Added ${id}.`;
      });
    },
  },
  {
    name: "asset_add_file",
    group: "assets",
    description:
      "Copy a file from this computer into the media pane: a .glb or .gltf model, a picture (png, jpg, gif, webp), a sound (mp3, wav, ogg, m4a) or a video (mp4, webm, mov), up to 200 MB. " +
      `Give its full path. Only files in Anvil's folders (the Iteration Viewer's: /opt and ${ownerName()}'s files folder) are read, and the original is left as it is. The result gives the asset id.`,
    input_schema: obj(
      {
        path: str("Full path of the file, like /opt/project/public/models/hero.glb"),
        name: str("Display name (if it has an extension, it must be the file's kind)"),
        type: str("Kind, if not clear from the extension", { enum: ["image", "video", "audio", "model"] }),
      },
      ["path"]
    ),
    run: (ctx, { path: given, name, type }) => {
      const { ws, by, assetDir } = ctx;
      const f = readLocalFile(given, { roots: localRootsOf(ctx), name, type });
      const fileName = storeCopy(assetDir, f.buf, f.ext, f.stem);
      try {
        return ws.mutate(`Add asset ${f.label}`, by, (s) => {
          const id = nextAssetId(s);
          s.assets.push({ id, name: f.label, type: f.kind, url: `assets/${encodeURIComponent(fileName)}` });
          return `Added ${id} as "${f.label}" (${f.kind}).`;
        });
      } catch (err) {
        fs.rmSync(path.join(assetDir, fileName), { force: true });
        throw err;
      }
    },
  },
  {
    name: "asset_remove",
    group: "assets",
    description: "Remove an asset from the media pane (the page keeps any copy already placed on it).",
    input_schema: obj({ id: str("Asset id, like a3") }, ["id"]),
    run: ({ ws, by }, { id }) =>
      ws.mutate(`Remove asset ${id}`, by, (s) => {
        const i = s.assets.findIndex((a) => a.id === id);
        if (i < 0) throw new Error(`No asset ${id}.`);
        s.assets.splice(i, 1);
        return `Removed ${id}.`;
      }),
  },
  {
    name: "asset_place",
    group: "assets",
    description: "Place an asset on the page (an <img>, <video> or <audio>), the same as dragging it from the media pane onto an element.",
    input_schema: obj({ asset_id: str("Asset id"), target_id: str("Element id"), position: str("Where", { enum: POSITIONS }) }, ["asset_id", "target_id"]),
    run: ({ ws, by }, { asset_id, target_id, position = "append" }) => {
      const asset = ws.state.assets.find((a) => a.id === asset_id);
      if (!asset) throw new Error(`No asset ${asset_id}.`);
      return ws.editPage(`Place ${asset.name} ${position} ${target_id}`, by, (doc) => {
        const el = web.mustGet(doc, target_id);
        let pos = position;
        if (el.tagName === "IMG" || el.tagName === "VIDEO" || el.tagName === "AUDIO") {
          if (pos === "append" || pos === "prepend") {
            // Dropping media onto media swaps the source.
            el.setAttribute("src", asset.url);
            return `Swapped the source of ${target_id} to ${asset.name}.`;
          }
        }
        if (el === doc.body && (pos === "before" || pos === "after")) pos = "append";
        insertNodes(el, pos, web.fragment(doc, assetTag(asset)));
        return `Placed ${asset.name} ${pos} ${target_id}.`;
      });
    },
  },

  // ---- Image mode: a layered picture editor ----
  {
    name: "image_get",
    group: "image",
    description: "Read the open image as data: size, layers (bottom to top) with their ids, opacity, blend and visibility, the active layer and the selection. Call it before editing, and image_look to see the pixels.",
    input_schema: obj({}),
    run: ({ ws }) => imagedoc.summary(ws.state.image),
  },
  {
    name: "image_look",
    group: "image",
    description: "See the image: renders it (or one layer, or a region) and gives you the picture. Look before you judge or redraw something, and again after edits to check them. For detail: a region or tile with scale (1 = one image pixel per picture pixel, 2, 4, 8...; crisp), and tile {col,row} to step through a big picture. Coordinates are image pixels.",
    input_schema: obj({
      layer: str("Only this layer, like L2 (default: everything visible)"),
      region: obj({ x: num("Left, image px"), y: num("Top, image px"), w: num("Width, image px"), h: num("Height, image px") }, ["x", "y", "w", "h"]),
      size: num("Longest side of the picture you get, 256 to 1024 (default 768; not used with scale or tile)"),
      scale: num("Zoom with crisp pixels: 1 = one image pixel per picture pixel, 2, 4, 8... up to 64. Gives a PNG. Works with region or tile"),
      tile: obj({ col: num("Tile column, from 0"), row: num("Tile row, from 0") }, ["col", "row"]),
      tile_size: num("Image px per tile side (default 768 ÷ scale, so the picture is at most 768 px)"),
      grid: { type: "boolean", description: "Draw a labeled grid over it, to read coordinates: every 100 px, or finer when scale is 8 or more (default false)" },
    }),
    run: async (ctx, args) => {
      needImage(ctx.ws);
      const r = await ctx.image.ask("look", { ...args, doc: ctx.ws.state.image });
      // Anvil: the pictures go to the PM as image blocks (bin/anvil-mcp), so each one is capped.
      const images = pictures(r.images, 4);
      if (!images.length) throw new Error("The Anvil window sent no picture.");
      return { text: `${r.info || "The image."}`, images };
    },
  },
  {
    name: "image_probe",
    group: "image",
    description: "Exact colors of a small region (up to 64×64) or of points, in image pixels: a palette with each color's pixel count, the rows as runs, and per-channel stats. Use it when a picture is too small to judge by eye. Alpha is exact; colors of semi-transparent pixels are approximate.",
    input_schema: obj({
      layer: str("Only this layer, like L2 (default: all visible layers)"),
      region: obj({ x: num("Left, image px"), y: num("Top, image px"), w: num("Width, image px"), h: num("Height, image px") }, ["x", "y", "w", "h"]),
      points: { type: "array", items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 }, minItems: 1, maxItems: 256, description: "Pixels to read, as [x, y] pairs in image px (up to 256). Give points or region, not both" },
      format: str("Rows as runs (index x count), one index per pixel (grid), or the shorter of the two (auto, default)", { enum: ["auto", "runs", "grid"] }),
    }),
    run: async (ctx, args) => {
      if (args.region && args.points) throw new Error("Give region or points, not both.");
      needImage(ctx.ws);
      const r = await ctx.image.ask("probe", { ...args, doc: ctx.ws.state.image });
      return r.info || "";
    },
  },
  {
    name: "image_diff",
    group: "image",
    description: "What changed in the picture since an earlier version: count and bounding box of the changed pixels (image px), a few examples, and a picture with the changes in magenta. Compares with the last step that changed the picture, or with step (a history step id, see history_list).",
    input_schema: obj({
      step: num("History step id to compare with: the picture just before that step (default: the last step that changed the picture)"),
      layer: str("Compare only this layer, like L2 (default: everything visible)"),
      threshold: num("Tolerance per channel, 0-255 (default 0: any change counts)"),
      size: num("Longest side of the picture, 256 to 1024 (default 768)"),
    }),
    run: async (ctx, args) => {
      const now = needImage(ctx.ws);
      const base = diffBase(ctx.ws, args.step);
      if (!base) return "No earlier version of the picture to compare.";
      const r = await ctx.image.ask("diff", { doc: now, before: base.doc, label: base.label, layer: args.layer, threshold: args.threshold, size: args.size });
      // No picture is fine here: "No pixels changed" needs none.
      return { text: r.info || "", images: pictures(r.images, 4) };
    },
  },
  {
    name: "image_new",
    group: "image",
    description: "Start a new blank image and switch to Image mode.",
    input_schema: obj({ width: num("Pixels, up to 8192"), height: num("Pixels, up to 8192"), background: str("A color like #ffffff, or transparent (default white)"), title: str("Name") }, ["width", "height"]),
    run: (ctx, args) => imageEdit(ctx, `New image ${Math.round(args.width)}×${Math.round(args.height)}`, "new", args, { mode: true }),
  },
  {
    name: "image_open",
    group: "image",
    description: `Open a picture in Image mode for editing: an uploaded picture in the media pane (its asset id, like a3, or assets/<file>). A linked web address is not downloaded: ask ${ownerName()} to upload the picture. as_layer adds it as a new layer of the open image instead.`,
    input_schema: obj({ source: str("Asset id (a3) or assets/<file> of an uploaded picture"), as_layer: { type: "boolean", description: "Add as a new layer of the open image (default false: open as a new image)" }, x: num("Left, when added as a layer"), y: num("Top, when added as a layer") }, ["source"]),
    run: async (ctx, { source, as_layer = false, x, y }) => {
      const m = chatMedia(ctx.ws, ctx.assetDir, { source, type: "image" });
      if (as_layer) needImage(ctx.ws);
      // Anvil: Studio downloads a web picture here. Anvil's server never fetches an address, so only an upload opens.
      if (!isUploadUrl(m.url)) throw new Error(`${m.name} is a link to a picture on the web, and Anvil doesn't download it. Ask ${ownerName()} to upload the picture to the media pane.`);
      return imageEdit(ctx, as_layer ? `Add ${m.name} as a layer` : `Open ${m.name} in Image mode`, as_layer ? "place" : "open", { url: m.url, name: m.name, x, y }, { mode: true });
    },
  },
  {
    name: "image_layer",
    group: "image",
    description:
      "Work with layers. add makes a new layer (empty, or filled with fill_color) above the active one and makes it active; duplicate, delete, merge_down and flatten do what they say; update changes name, opacity (0-1), blend, visible, locked or position (x, y); move puts a layer at to_index (0 = bottom) or one step up/down; select makes it the active layer.",
    input_schema: obj(
      {
        action: str("What to do", { enum: ["add", "duplicate", "delete", "merge_down", "flatten", "update", "move", "select"] }),
        layer: str("Layer id like L2 (default: the active layer)"),
        name: str("Layer name"),
        opacity: num("0 to 1"),
        blend: str("Blend mode", { enum: imagedoc.BLENDS }),
        visible: { type: "boolean", description: "Show or hide" },
        locked: { type: "boolean", description: "Lock against edits" },
        x: num("Left, px"),
        y: num("Top, px"),
        to_index: num("New place in the stack, 0 = bottom"),
        direction: str("up or down", { enum: ["up", "down"] }),
        fill_color: str("For add: fill the new layer with this color"),
      },
      ["action"],
    ),
    run: (ctx, args) => {
      const img = needImage(ctx.ws);
      const id = args.layer || img.active;
      const L = img.layers.find((l) => l.id === id);
      if (args.action !== "add" && args.action !== "flatten" && !L) throw new Error(`No layer ${id}. Call image_get for ids.`);
      const label = { add: `Add layer ${args.name || ""}`.trim(), duplicate: `Duplicate ${L?.name}`, delete: `Delete layer ${L?.name}`, merge_down: `Merge ${L?.name} down`, flatten: "Flatten image", update: `Change layer ${L?.name}`, move: `Move layer ${L?.name}`, select: `Select layer ${L?.name}` }[args.action];
      // Structure-only changes need no pixels, so they work without an open tab.
      if (["update", "move", "select", "delete", "duplicate"].includes(args.action) || (args.action === "add" && !args.fill_color)) {
        return ctx.ws.mutate(label, ctx.by, (s) => {
          const im = structuredClone(s.image);
          const i = im.layers.findIndex((l) => l.id === id);
          if (args.action === "update") {
            const l = im.layers[i];
            for (const k of ["name", "opacity", "blend", "visible", "locked", "x", "y"]) if (args[k] !== undefined) l[k] = args[k];
          } else if (args.action === "move") {
            const [l] = im.layers.splice(i, 1);
            const to = args.to_index !== undefined ? args.to_index : i + (args.direction === "down" ? -1 : 1);
            im.layers.splice(Math.max(0, Math.min(im.layers.length, Math.round(to))), 0, l);
          } else if (args.action === "select") im.active = id;
          else if (args.action === "delete") {
            if (im.layers.length === 1) throw new Error("That's the last layer. Make a new image instead, or clear it.");
            im.layers.splice(i, 1);
            if (im.active === id) im.active = im.layers[Math.max(0, i - 1)].id;
          } else if (args.action === "duplicate") {
            const nid = `L${im.nextId++}`;
            im.layers.splice(i + 1, 0, { ...im.layers[i], id: nid, name: args.name || `${im.layers[i].name} copy` });
            im.active = nid;
          } else {
            const nid = `L${im.nextId++}`;
            const at = Math.max(0, im.layers.findIndex((l) => l.id === im.active)) + 1;
            im.layers.splice(at, 0, { id: nid, name: args.name || `Layer ${im.nextId - 1}`, file: null, x: 0, y: 0, w: 0, h: 0, opacity: args.opacity ?? 1, blend: args.blend || "normal", visible: true, locked: false });
            im.active = nid;
          }
          s.image = ctx.image.resolveDoc(im);
          return args.action === "add" || args.action === "duplicate" ? `Done. The new layer is ${s.image.active}.` : "Done.";
        }, args.action === "select" ? { coalesce: "image-active-layer" } : {});
      }
      return imageEdit(ctx, label, "layer", args);
    },
  },
  {
    name: "image_select",
    group: "image",
    description:
      "Set the selection, which limits fills, drawing, adjustments, filters and clears to that area. rect, ellipse and lasso (points) take image pixels; wand picks similar color around x,y (tolerance 0-255); layer_alpha selects a layer's opaque pixels; all, none and invert too. mode add, subtract or intersect combines with the current selection.",
    input_schema: obj(
      {
        kind: str("Kind", { enum: ["rect", "ellipse", "lasso", "wand", "layer_alpha", "all", "none", "invert"] }),
        x: num("Left (or the wand's point)"),
        y: num("Top (or the wand's point)"),
        w: num("Width"),
        h: num("Height"),
        points: { type: "array", items: { type: "array", items: { type: "number" } }, description: "Lasso: [[x,y], ...]" },
        tolerance: num("Wand: 0-255, default 32"),
        sample: str("Wand: sample the active layer or everything visible (default)", { enum: ["layer", "all"] }),
        layer: str("For layer_alpha"),
        mode: str("How to combine with the current selection (default replace)", { enum: ["replace", "add", "subtract", "intersect"] }),
      },
      ["kind"],
    ),
    run: (ctx, args) => {
      const img = needImage(ctx.ws);
      const mode = args.mode || "replace";
      const simple = mode === "replace" && ["rect", "ellipse", "lasso", "all", "none"].includes(args.kind);
      if (simple || (args.kind === "invert" && img.selection && img.selection.kind !== "mask")) {
        return ctx.ws.mutate(`Select ${args.kind}`, ctx.by, (s) => {
          const im = structuredClone(s.image);
          if (args.kind === "none") im.selection = null;
          else if (args.kind === "all") im.selection = { kind: "rect", x: 0, y: 0, w: im.width, h: im.height };
          else if (args.kind === "invert") im.selection = { ...im.selection, invert: !im.selection.invert };
          else if (args.kind === "lasso") {
            if (!Array.isArray(args.points) || args.points.length < 3) throw new Error("A lasso needs 3 or more points.");
            im.selection = { kind: "lasso", points: args.points };
          } else {
            if ([args.x, args.y, args.w, args.h].some((v) => typeof v !== "number")) throw new Error("rect and ellipse need x, y, w and h.");
            im.selection = { kind: args.kind, x: args.x, y: args.y, w: args.w, h: args.h };
          }
          s.image = ctx.image.resolveDoc(im);
          return "Done.";
        });
      }
      if (args.kind === "invert" && !img.selection) throw new Error("Nothing is selected to invert.");
      return imageEdit(ctx, `Select ${args.kind}${mode !== "replace" ? ` (${mode})` : ""}`, "select", args);
    },
  },
  {
    name: "image_fill",
    group: "image",
    description: "Fill with a color on a layer: the whole selection (or whole layer with none), or with x,y a paint-bucket fill of the similar area around that point (tolerance 0-255). clear: true erases instead of filling.",
    input_schema: obj({ color: str("A color like #ff8800 or rgba(0,0,0,0.5)"), x: num("Bucket point"), y: num("Bucket point"), tolerance: num("Bucket: 0-255, default 32"), layer: str("Layer id (default active)"), clear: { type: "boolean", description: "Erase instead (default false)" } }),
    run: (ctx, args) => {
      needImage(ctx.ws);
      if (!args.clear && !args.color) throw new Error("Give a color, or clear: true.");
      return imageEdit(ctx, args.clear ? "Clear" : `Fill ${args.color}`, "fill", args);
    },
  },
  {
    name: "image_draw",
    group: "image",
    description:
      "Draw clean vector shapes onto a layer, inside the selection if there is one. This is how you redraw a rough sketch neatly. Each shape: kind path (d = SVG path data, curves welcome), line, polyline, polygon (points), rect, ellipse, or brush (points, a freehand stroke). Style each with fill and/or stroke (colors), width, opacity, cap/join, dash, blur (soft edges), and an optional gradient fill {type: linear|radial, x1,y1,x2,y2 (or cx,cy,r), stops: [[0,'#fff'],[1,'#000']]}. new_layer draws on a fresh layer with that name.",
    input_schema: obj(
      {
        shapes: {
          type: "array",
          minItems: 1,
          maxItems: 400,
          description: "Shapes, drawn in order",
          items: obj({
            kind: str("Shape", { enum: ["path", "line", "polyline", "polygon", "rect", "ellipse", "brush"] }),
            d: str("SVG path data, for path"),
            points: { type: "array", items: { type: "array", items: { type: "number" } }, description: "[[x,y], ...]" },
            x: num("rect/ellipse left"),
            y: num("rect/ellipse top"),
            w: num("Width"),
            h: num("Height"),
            radius: num("rect corner radius"),
            fill: str("Fill color"),
            stroke: str("Stroke color"),
            width: num("Stroke width, px"),
            opacity: num("0 to 1"),
            cap: str("Line cap", { enum: ["round", "butt", "square"] }),
            join: str("Line join", { enum: ["round", "miter", "bevel"] }),
            dash: { type: "array", items: { type: "number" }, description: "Dash pattern, px" },
            blur: num("Soften edges, px"),
            gradient: GRADIENT,
            erase: { type: "boolean", description: "Erase along this shape instead of painting" },
            hard: { type: "boolean", description: "Hard pixel edges with no anti-aliasing, like a pencil (default false)" },
          }, ["kind"]),
        },
        layer: str("Layer id (default active)"),
        new_layer: str("Draw on a new layer with this name, above the active one"),
      },
      ["shapes"],
    ),
    run: (ctx, args) => {
      needImage(ctx.ws);
      return imageEdit(ctx, `Draw ${args.shapes.length} shape${args.shapes.length === 1 ? "" : "s"}${args.new_layer ? ` on ${args.new_layer}` : ""}`, "draw", args);
    },
  },
  {
    name: "image_text",
    group: "image",
    description: "Write text onto a layer (default: a new text layer, which ignores the selection). Lines split on \\n.",
    input_schema: obj({ text: str("The text"), x: num("Left (or center/right edge by align)"), y: num("Top"), size: num("Font size px, default 48"), line_height: num("Vertical step in pixels per newline, including blank lines. Defaults to 1.2 times the font size."), font: str("Font family, default sans-serif"), color: str("Color, default black"), weight: str("normal or bold", { enum: ["normal", "bold"] }), italic: { type: "boolean", description: "Italic" }, align: str("Alignment", { enum: ["left", "center", "right"] }), stroke: str("Outline color"), stroke_width: num("Outline px"), layer: str("Draw on this layer instead of a new one") }, ["text", "x", "y"]),
    run: (ctx, args) => {
      needImage(ctx.ws);
      if (args.line_height !== undefined && args.line_height <= 0) throw new Error("line_height must be positive");
      return imageEdit(ctx, `Text "${args.text.slice(0, 30)}"`, "text", args);
    },
  },
  {
    name: "image_adjust",
    group: "image",
    description:
      "Adjust colors on a layer, inside the selection if any. brightness_contrast (brightness, contrast: -100..100), hue_saturation (hue -180..180, saturation and lightness -100..100), levels (black 0-255, white 0-255, gamma 0.1-10), curves (points [[in,out],...] 0-255), invert, grayscale, sepia, threshold (level 0-255), posterize (levels 2-32), color_balance (red, green, blue -100..100), vibrance (amount -100..100).",
    input_schema: obj({
      kind: str("Adjustment", { enum: ["brightness_contrast", "hue_saturation", "levels", "curves", "invert", "grayscale", "sepia", "threshold", "posterize", "color_balance", "vibrance"] }),
      brightness: num("-100..100"), contrast: num("-100..100"), hue: num("-180..180"), saturation: num("-100..100"), lightness: num("-100..100"),
      black: num("0-255"), white: num("0-255"), gamma: num("0.1-10"),
      points: { type: "array", items: { type: "array", items: { type: "number" } }, description: "Curve points [[in,out],...]" },
      level: num("threshold 0-255 or posterize 2-32"), red: num("-100..100"), green: num("-100..100"), blue: num("-100..100"), amount: num("-100..100"),
      layer: str("Layer id (default active)"),
    }, ["kind"]),
    run: (ctx, args) => {
      needImage(ctx.ws);
      return imageEdit(ctx, `Adjust ${args.kind.replace(/_/g, " ")}`, "adjust", args);
    },
  },
  {
    name: "image_filter",
    group: "image",
    description: "Filter a layer, inside the selection if any: blur (radius px), sharpen (amount 0-5), noise (amount 0-100), pixelate (size px), edges, emboss.",
    input_schema: obj({ kind: str("Filter", { enum: ["blur", "sharpen", "noise", "pixelate", "edges", "emboss"] }), radius: num("blur radius px"), amount: num("strength"), size: num("pixelate block px"), layer: str("Layer id (default active)") }, ["kind"]),
    run: (ctx, args) => {
      needImage(ctx.ws);
      return imageEdit(ctx, `Filter ${args.kind}`, "filter", args);
    },
  },
  {
    name: "image_transform",
    group: "image",
    description:
      "Change the image or a layer's geometry. Whole image: crop (x,y,w,h, or the selection's box with none given), resize (width/height, keeps the shape if one is missing), canvas_size (width, height, anchor), rotate (degrees 90, 180, 270), flip (direction horizontal|vertical). One layer: layer_scale (scale, or width/height), layer_rotate (any degrees, about its center), layer_flip (direction).",
    input_schema: obj({
      kind: str("Transform", { enum: ["crop", "resize", "canvas_size", "rotate", "flip", "layer_scale", "layer_rotate", "layer_flip"] }),
      x: num("crop left"), y: num("crop top"), w: num("crop width"), h: num("crop height"),
      width: num("New width px"), height: num("New height px"), scale: num("layer_scale factor, 1 = same"),
      degrees: num("Rotation"), direction: str("Flip direction", { enum: ["horizontal", "vertical"] }),
      anchor: str("canvas_size anchor", { enum: ["center", "top-left", "top", "top-right", "left", "right", "bottom-left", "bottom", "bottom-right"] }),
      layer: str("Layer id for layer_ kinds (default active)"),
    }, ["kind"]),
    run: (ctx, args) => {
      needImage(ctx.ws);
      return imageEdit(ctx, `Transform ${args.kind.replace(/_/g, " ")}`, "transform", args);
    },
  },
  {
    name: "image_render_code",
    group: "image",
    description:
      "Make a new layer from code. code is the body of a function (x, y, w, h, t, sample) that runs once per pixel of the region: x,y are the pixel's top-left corner in image pixels (add 0.5 for its centre), w,h the picture size, t the time in seconds. Return [r,g,b] or [r,g,b,a] with channels from 0 to 1, or a hex color like '#ff8800'. Helpers: mix(a,b,t), clamp(v,lo,hi), smoothstep(e0,e1,x), fract(x), hash(x,y,z?), noise(x,y,z?) and fbm(x,y,z?,octaves?) (both 0 to 1), and Math. sample(x,y) gives the picture as it was before this render, as [r,g,b,a] from 0 to 1. Or give shader: GLSL ES 3.00 as void mainImage(out vec4 fragColor, in vec2 fragCoord), with uniforms iResolution (vec3, picture size) and iTime (float); fragCoord is the pixel centre in image pixels, top-left origin (y down). The code runs in a sandbox with no network, no page and no storage, and is stopped at max_ms. See the result with image_look.",
    input_schema: obj({
      code: str("The body of the per-pixel function, as above. Give code or shader, not both."),
      shader: str("A GLSL ES 3.00 fragment shader: void mainImage(out vec4 fragColor, in vec2 fragCoord), with iResolution and iTime. No #version line."),
      region: obj({ x: num("Left, image px"), y: num("Top, image px"), w: num("Width, px"), h: num("Height, px") }, ["x", "y", "w", "h"]),
      t: num("Time in seconds for animation (default 0)"),
      samples: num("Anti-alias samples per pixel for code, 1 to 16 (default 1); the shader ignores it"),
      layer_name: str("Name of the new layer (default Code render)"),
      max_ms: num("Time limit in milliseconds, 100 to 60000 (default 20000)"),
    }),
    run: (ctx, args) => {
      const img = needImage(ctx.ws);
      // Refused here with the reason, so a bad argument never reaches the page (the same checks run there too).
      codeLib.checkRender(args, img.width, img.height);
      const shader = args.shader !== undefined && args.shader !== null;
      return imageEdit(ctx, shader ? "Render shader into new layer" : "Render code into new layer", "render_code", args);
    },
  },
  {
    name: "image_export",
    group: "image",
    description: "Save the image (all visible layers) to the media pane as PNG, JPEG or WebP.",
    input_schema: obj({ format: str("File type, default png", { enum: ["png", "jpeg", "webp"] }), quality: num("JPEG/WebP quality 0-1, default 0.92"), name: str("File name") }),
    run: async ({ ws, by, assetDir, image }, { format = "png", quality = 0.92, name } = {}) => {
      const img = needImage(ws);
      const r = await image.ask("export", { doc: img, format, quality });
      const { buf } = imagedoc.decodeImage(r.images?.[0]?.data);
      if (buf.length > 50 * 1024 * 1024) throw new Error("The exported picture is over 50 MB.");
      const ext = format === "jpeg" ? "jpg" : format;
      const base = (name || img.title || "image").replace(/\.[a-z0-9]+$/i, "").replace(/[^\w.\- ]+/g, "_").slice(0, 80) + "." + ext;
      const file = `${Date.now().toString(36)}-${base}`;
      fs.writeFileSync(path.join(assetDir, file), buf, { mode: 0o600 });
      return ws.mutate(`Export ${base}`, by, (s) => {
        const id = "a" + (s.assets.length ? Math.max(...s.assets.map((a) => Number(a.id.slice(1)))) + 1 : 1);
        s.assets.push({ id, name: base, type: "image", url: `assets/${encodeURIComponent(file)}` });
        return `Saved ${base} to the media pane as ${id} (${Math.round(buf.length / 1024)} KB).`;
      });
    },
  },
  {
    name: "image_close",
    group: "image",
    description: "Close the open image (undo brings it back).",
    input_schema: obj({}),
    run: ({ ws, by }) => {
      needImage(ws);
      return ws.mutate("Close image", by, (s) => {
        s.image = null;
        return "Closed.";
      });
    },
  },

  // ---- 3D mode: a scene of shapes and models (scene.mjs), drawn by the open pages ----
  {
    name: "3d_get",
    group: "3d",
    description: `Read the 3D scene as data: every object's id, kind, position, rotation (degrees), scale, color and world bounds in meters. y is up. Also says which land is open and what ${ownerName()} points at.`,
    input_schema: obj({}),
    run: ({ ws, lands }) => `${scene.sceneText(ws.state.scene, ws.state.measured, ws.state.selected3d)}\nBackground: ${ws.state.scene.background}\n${landSummary(ws, lands)}`,
  },
  {
    name: "3d_select",
    group: "3d",
    description: "Select an object, the same as the person clicking it. With a land open also a prop, collision circle, bridge, grave, camp, place, sign, or a spot as ground:x,z. Pass an empty id to clear.",
    input_schema: obj({ id: str("Id like o3, p120 or c45, or empty") }, ["id"]),
    run: ({ ws, lands }, { id }) => {
      if (!id || isSceneId(id)) {
        const o = id ? needObject(ws.state.scene, id) : null;
        ws.setView((s) => {
          s.selected3d = o ? o.id : null;
          s.selectedMany3d = [];
        });
        return o ? `Selected ${objectLabel(o)}.` : "Selection cleared.";
      }
      const it = pointed(ws, lands, id);
      if (!it) throw new Error(ws.state.landView ? `Nothing on the land has the id ${id}.` : `No object ${id}, and no land is open.`);
      ws.setView((s) => {
        s.selected3d = it.id;
        s.selectedMany3d = [];
      });
      return `Selected ${landmod.pointerText(it)}.`;
    },
  },
  {
    name: "3d_select_many",
    group: "3d",
    description:
      `Set the box selection on the open land: props and collision circles, the same as ${ownerName()}'s box select tool. Give ids (like p12 or c45), or an area: a rectangle {x, z, w, h} (x, z the corner with the smaller numbers; w east, h south, meters) or a circle {x, z, radius}; or a polygon of ground corners [[x, z], ...]. mode: replace (the default), add, remove, or clear (empties it). An area picks only what ${ownerName()} can see (the layers that are on). Not a history step; 3d_get and get_state list what is picked.`,
    input_schema: obj({
      ids: { type: "array", items: { type: "string" }, description: "Ids like p12 or c45" },
      area: {
        type: "object",
        properties: { x: num("x (east) of the corner, or of the circle's middle"), z: num("z (south)"), w: num("Width, east, meters"), h: num("Height, south, meters"), radius: num("Radius of a circle, meters") },
        additionalProperties: false,
        description: "A rectangle {x, z, w, h} or a circle {x, z, radius}",
      },
      polygon: { type: "array", items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 }, minItems: 3, maxItems: 16, description: "Ground corners [[x, z], ...]" },
      mode: str("What to do with the picked things", { enum: ["replace", "add", "remove", "clear"] }),
    }),
    run: (ctx, input) => {
      const { ws } = ctx;
      const picks = [input.ids, input.area, input.polygon].filter((v) => v !== undefined);
      const mode = input.mode || (picks.length ? "replace" : "clear");
      if (mode === "clear") {
        ws.setView((s) => (s.selectedMany3d = []));
        return "Box selection cleared.";
      }
      if (picks.length !== 1) throw new Error('Give one of "ids", "area" or "polygon" (or mode clear).');
      const { view, land, edits } = openLand(ctx);
      const picked = input.ids !== undefined ? boxsel.pickIds(land, edits, input.ids) : boxsel.pickArea(land, edits, view.layers, { area: input.area, polygon: input.polygon });
      const next = boxsel.combine(selectionIds(ws), picked, mode);
      ws.setView((s) => (s.selectedMany3d = next));
      return `Picked ${picked.length} (${mode}). ${boxsel.selectionText(next, land, edits)}`;
    },
  },
  {
    name: "3d_add",
    group: "3d",
    description: `Add a gray-box shape. Kinds: ${SHAPES.join(", ")}. At scale 1 each is about 1 m across (plane is flat, capsule is 0.6 x 1.6 m). Without a position it sits on the ground at the origin; with a land open, position [x, z] sits it on the land.`,
    input_schema: obj(
      {
        kind: str("Shape", { enum: SHAPES }),
        name: str("Name, like 'north wall'"),
        position: spot("[x, y, z] center in meters, or [x, z] on the open land"),
        rotation: vec3("[x, y, z] in degrees"),
        scale: vec3("[x, y, z] size multipliers, like [4, 3, 0.2] for a wall"),
        color: str("Hex color like #8a8f99"),
      },
      ["kind"],
    ),
    run: (ctx, { kind, position, ...input }) => {
      const { ws, by } = ctx;
      // On the ground of the open land, when only x and z are given.
      const ground = position && position.length === 2 ? landmod.landPosition(openLand(ctx).land, position) : null;
      const fields = scene.cleanFields(ground ? input : { ...input, position });
      scene.needRoom(ws.state.scene);
      return ws.mutate(`Add ${kind} ${fields.name ? `"${fields.name}"` : `o${ws.state.scene.nextId}`}`, by, (s) => {
        const o = scene.makeObject(s.scene, { ...fields, kind });
        if (ground) o.position = [ground[0], ground[1] + o.position[1], ground[2]];
        s.scene.objects.push(o);
        return `Added ${scene.describeObject(o, s.measured)}`;
      });
    },
  },
  {
    name: "3d_add_model",
    group: "3d",
    description:
      `Put a 3D model into the scene. Either asset_id: a model from the media pane (an uploaded .glb, or a .gltf with everything inside it; other formats and links on the web don't work: ask ${ownerName()} to upload a .glb). ` +
      "Or path: a .glb or .gltf file on this computer (its full path; it is copied into the media pane first, up to 200 MB). " +
      "Or model: one of the open land's prop models by name, added to the land at position [x, z] (on the ground) or [x, y, z].",
    input_schema: obj({
      asset_id: str("Asset id"),
      path: str("Full path of a .glb or .gltf file on this computer"),
      model: str("A model name of the open land, like boulder_a"),
      name: str("Name"),
      position: spot("[x, y, z], or [x, z] on the land"),
      rotation: vec3("degrees"),
      scale: vec3("multipliers"),
    }),
    run: (ctx, { asset_id, model, path: given, ...input }) => {
      const { ws, by, assetDir } = ctx;
      const picked = [asset_id, model, given].filter((v) => v !== undefined && v !== null && v !== "").length;
      if (picked !== 1) throw new Error("Pass exactly one of asset_id (an upload), model (a land's prop model) or path (a .glb or .gltf on this computer).");
      if (given) return addFileModel(ctx, given, input);
      if (model) {
        if (!input.position) throw new Error('Pass "position": [x, z] on the land.');
        return editLand(ctx, `Add ${scene.cleanName(model)}`, (land, edits) => `Added ${landmod.addProp(land, edits, { ...input, model })} (${model}).`);
      }
      const a = modelAsset(ws, assetDir, asset_id);
      const fields = scene.cleanFields(input);
      fields.name = fields.name || scene.cleanName(a.name) || "model";
      scene.needRoom(ws.state.scene);
      return ws.mutate(`Add model "${fields.name}"`, by, (s) => {
        const o = scene.makeObject(s.scene, { ...fields, kind: "model", asset_id: a.id });
        s.scene.objects.push(o);
        return `Added ${o.id}. Its size shows in 3d_get once the viewport has loaded it.`;
      });
    },
  },
  {
    name: "3d_update",
    group: "3d",
    description:
      "Move, rotate, scale, rename or recolor one object. Only the fields you pass change. With a land open also a land prop (position [x, z] keeps it on the ground, rotation [0, degrees, 0], scale [s, s, s]; its collision circles go with it), " +
      "a collision circle (position, radius) or a bridge (position). Land changes are kept as a patch; the game is not touched.",
    input_schema: obj({ id: str("Id like o3, p120, c45 or b0"), name: str("Name"), position: spot("[x, y, z], or [x, z] for a land thing"), rotation: vec3("degrees"), scale: vec3("multipliers"), color: str("Hex color"), radius: num("A collision circle's radius in meters") }, ["id"]),
    run: (ctx, { id, radius, ...changes }) => {
      const { ws, by } = ctx;
      if (!isSceneId(id)) {
        if (changes.name !== undefined || changes.color !== undefined) throw new Error("A land thing takes position, rotation, scale or radius.");
        const { land, edits } = openLand(ctx);
        const it = landmod.describe(land, edits, id);
        const verb = changes.position !== undefined ? "Move" : changes.rotation !== undefined ? "Rotate" : changes.scale !== undefined ? "Resize" : "Change";
        return editLand(ctx, `${verb} ${it ? `${it.name} ` : ""}${scene.cleanName(id)}`, (l, e) => {
          landmod.updateItem(l, e, id, { ...changes, radius });
          return `Now ${landmod.pointerText(landmod.describe(l, e, id))}.`;
        });
      }
      if (radius !== undefined) throw new Error('"radius" is for collision circles.');
      const fields = scene.cleanFields(changes);
      if (!Object.keys(fields).length) throw new Error("Pass what to change: name, position, rotation, scale or color.");
      const before = needObject(ws.state.scene, id);
      const keys = Object.keys(fields).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(fields[k]));
      if (!keys.length) return "Nothing changed.";
      return ws.mutate(updateLabel(before, keys, fields), by, (s) => {
        const o = needObject(s.scene, id);
        for (const k of keys) o[k] = fields[k];
        return `Now ${scene.describeObject(o, s.measured)}`;
      });
    },
  },
  {
    name: "3d_duplicate",
    group: "3d",
    description: "Copy an object or a land prop, shifted by an offset (default 1.5 m along x).",
    input_schema: obj({ id: str("Id like o3 or p120"), offset: vec3("[x, y, z] shift in meters") }, ["id"]),
    run: (ctx, { id, offset }) => {
      const { ws, by } = ctx;
      if (!isSceneId(id)) return editLand(ctx, `Duplicate ${scene.cleanName(id)}`, (land, edits) => `Added ${landmod.duplicateProp(land, edits, id, offset)}.`);
      const shift = scene.numbers(offset || [1.5, 0, 0], "offset", -scene.MAX_POSITION, scene.MAX_POSITION);
      const source = needObject(ws.state.scene, id);
      scene.needRoom(ws.state.scene);
      return ws.mutate(`Duplicate ${objectLabel(source)}`, by, (s) => {
        const o = needObject(s.scene, id);
        const position = scene.numbers(o.position.map((v, i) => v + shift[i]), "position", -scene.MAX_POSITION, scene.MAX_POSITION);
        const copy = { ...structuredClone(o), id: "o" + s.scene.nextId++, name: scene.cleanName(`${o.name} copy`), position };
        s.scene.objects.push(copy);
        if (s.measured[o.id]) s.measured[copy.id] = s.measured[o.id];
        return `Added ${copy.id}.`;
      });
    },
  },
  {
    name: "3d_remove",
    group: "3d",
    description: "Delete an object from the scene. With a land open also a land prop (its collision circles go too), a bridge's deck, or a collision circle (turned off).",
    input_schema: obj({ id: str("Id like o3, p120, c45 or b0") }, ["id"]),
    run: (ctx, { id }) => {
      const { ws, by, lands } = ctx;
      if (!isSceneId(id)) {
        const it = pointed(ws, lands, id);
        const done = editLand(ctx, `Remove ${it ? `${it.name} ` : ""}${scene.cleanName(id)}`, (land, edits) => (landmod.removeItem(land, edits, id), `Removed ${id}.`));
        if (ws.state.selected3d === id && !pointed(ws, lands, id)) ws.setView((s) => (s.selected3d = null));
        return done;
      }
      const source = needObject(ws.state.scene, id);
      return ws.mutate(`Remove ${objectLabel(source)}`, by, (s) => {
        s.scene.objects = s.scene.objects.filter((x) => x.id !== id);
        if (s.selected3d === id) s.selected3d = null;
        return `Removed ${id}.`;
      });
    },
  },
  {
    name: "3d_bulk",
    group: "3d",
    description:
      "Move, delete, resize or count many props or collision circles at once in the open land, picked by ids or by an area, and filtered by model, kind or src. One undo step. Patch only; the game is not touched.",
    input_schema: obj(
      {
        action: { type: "string", enum: ["move", "delete", "resize", "count"], description: "What to do to them" },
        target: { type: "string", enum: ["prop", "collider"], description: "Props or collision circles" },
        ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 5000, description: `Ids like p120 or c45, or ["selection"] for what ${ownerName()} box-selected (give ids or area, one of them)` },
        area: {
          type: "object",
          properties: { x: num("x (east)"), z: num("z (south)"), w: num("Width in meters, for a rectangle"), h: num("Height in meters, for a rectangle"), radius: num("Radius in meters, for a circle") },
          required: ["x", "z"],
          additionalProperties: false,
          description: "A rectangle {x, z, w, h} or a circle {x, z, radius}",
        },
        model: str("Props only: the model name, like tree_oak"),
        kind: str("Circles only: kind, like woods or water"),
        src: str("Circles only: source, like edge or prop"),
        offset: spot("move: [dx, dz] in meters, or [dx, dy, dz] for props (dy is the height change)"),
        scale: num("resize props: a multiplier of their scale"),
        radius_factor: num("resize circles: a multiplier of their radius"),
        to: num("resize to an absolute value: a prop's scale, or a circle's radius in meters"),
        dry_run: { type: "boolean", description: "Report what would change; change nothing" },
      },
      ["action", "target"]
    ),
    run: (ctx, input) => {
      const { land, edits } = openLand(ctx);
      const picked = selectionIds(ctx.ws);
      const p = bulk.plan(land, edits, input, picked);
      if (p.spec.action === "count" || p.spec.dry || !p.items.length) return bulk.report(p, false);
      return editLand(ctx, p.label, (l, e) => bulk.apply(l, e, input, picked));
    },
  },
  {
    name: "3d_background",
    group: "3d",
    description: "Set the 3D viewport's background color.",
    input_schema: obj({ color: str("Hex color") }, ["color"]),
    run: ({ ws, by }, { color }) => {
      const c = scene.cleanColor(color);
      return ws.mutate(`Set 3D background ${c}`, by, (s) => ((s.scene.background = c), `Background is ${c}.`));
    },
  },
  {
    name: "3d_report_bounds",
    group: "internal",
    description: "Used by the viewport to report a loaded model's measured size. The PM doesn't need this.",
    input_schema: obj({ id: str("Object id"), asset_id: str("The model's asset id"), size: vec3("Size at scale 1"), center: vec3("Center offset at scale 1"), v: num("How it was measured") }, ["id", "asset_id", "size", "center"]),
    run: ({ ws, by }, { id, asset_id, size, center, v }) => {
      // Anvil: the page's own report only.
      if (by !== "you") throw new Error("Only the 3D viewport reports sizes.");
      const o = needObject(ws.state.scene, id);
      if (o.kind !== "model" || o.asset_id !== asset_id) throw new Error(`${id} isn't that model.`);
      const m = { asset_id, size: scene.numbers(size, "size", 0, 1e7), center: scene.numbers(center, "center", -1e7, 1e7), ...(Number.isFinite(v) ? { v } : {}) };
      ws.setView((s) => (s.measured[id] = m));
      return "ok";
    },
  },
  {
    name: "3d_look",
    group: "3d",
    description:
      "See the 3D viewport: renders the scene in an open Anvil window and returns pictures you can look at, plus where each object lands in the picture. " +
      "Work coarse to fine: first a small whole-scene view (size 384-512), then close-ups of the part you're working on (target an object id, bigger size). " +
      "views: current (the person's own camera), front (+z looking toward -z), back, left, right, top, three_quarter. Pass several to see an object from all sides in one call. " +
      "Use it after edits that change how things look, to check your work. With a land open, pass x, z and radius to look at a place (the layers that are on are drawn), or a land id as target. " +
      "mode height, depth or classes draws the open land top-down from its data instead (no window needed): contours and the water level, the depth under the water, or the ground classes, with a legend; it shows what the viewport hides, such as a carved sandbar under opaque water. Those modes take x, z and radius (default the whole land) and ignore views, target and padding.",
    input_schema: obj({
      mode: str("normal (default: the viewport's pictures) or a data picture: height, depth or classes", { enum: landprobe.LOOK_MODES }),
      target: str("Id to frame, like o4 or p120. Leave out to frame the whole scene or land (or keep the person's view with 'current')."),
      x: num("A place on the open land to frame: x (east)"),
      z: num("z (south)"),
      radius: num("How far around the place, in meters (default 30; a data mode's default is the whole land)"),
      views: { type: "array", maxItems: 6, items: { type: "string", enum: VIEWS }, description: "Angles, default ['current']" },
      size: num("Picture width and height in pixels, 256-1024 (default 512)"),
      padding: num("Extra room around the target, 1 = tight, default 1.25"),
      show_selection: { type: "boolean", description: "Draw the orange selection box (default false)" },
    }),
    run: async (ctx, { mode = "normal", target, x, z, radius, views, size = 512, padding = 1.25, show_selection = false }) => {
      const { ws, image, lands, lookTimeout = 60000 } = ctx;
      if (!landprobe.LOOK_MODES.includes(mode)) throw new Error(`The modes are: ${landprobe.LOOK_MODES.join(", ")}.`);
      // A data picture is drawn here from the land's data: no page is asked.
      if (mode !== "normal") {
        const { land, edits } = probeLand(ctx);
        const px = Math.max(256, Math.min(1024, Math.round(size)));
        const pic = landprobe.lookData(land, edits, { mode, x, z, radius, size: px });
        return { text: pic.text, images: [{ label: pic.label, data: pic.png.toString("base64"), mime: "image/png" }] };
      }
      // A place on the open land to frame, and what is near it, so the picture can be matched to ids.
      let at = null;
      let marks = [];
      const onLand = target && !isSceneId(target) ? pointed(ws, lands, target) : null;
      if (target && !onLand) needObject(ws.state.scene, target);
      if (onLand || x !== undefined || z !== undefined) {
        const { view, land, edits } = openLand(ctx);
        const [ax, ay, az] = onLand ? onLand.pos : landmod.landPosition(land, [x, z]);
        const r = Math.max(2, Math.min(600, radius ?? (onLand ? 12 : 30)));
        at = { x: ax, y: ay, z: az, radius: r };
        const found = landmod.near(land, edits, ax, az, Math.min(r, 60));
        // Gameplay markers in the view, when their category layer is on.
        const shown = landmarkers.markersAround(landmarkers.markerList(land, edits), ax, az, Math.min(r, 60)).filter((m) => view.layers?.[`gp_${m.category}`] === true);
        marks = [
          ...found.props.slice(0, 30).map((p) => ({ id: p.id, name: p.name, x: p.x, y: p.y, z: p.z })),
          ...found.colliders.slice(0, 10).map((c) => ({ id: c.id, name: `collider ${c.src}`, x: c.x, y: landmod.heightAt(land, c.x, c.z), z: c.z })),
          ...shown.slice(0, 30).map((m) => ({ id: `m:${m.id}`, name: m.label, category: m.category, x: m.x, y: m.y, z: m.z })),
        ];
      }
      const wanted = views && views.length ? views : ["current"];
      if (!wanted.every((v) => VIEWS.includes(v))) throw new Error(`The views are: ${VIEWS.join(", ")}.`);
      const px = Math.max(256, Math.min(1024, Math.round(size)));
      // Anvil: asked of an open page the way image_look is. The scene goes along, so the page draws what is here now.
      const args = {
        target: target || null,
        views: wanted,
        size: px,
        padding: Math.max(1, Math.min(4, padding)),
        showSelection: !!show_selection,
        scene: ws.state.scene,
        selected3d: ws.state.selected3d,
        measured: ws.state.measured,
        assets: ws.state.assets.filter((a) => a.type === "model"),
        land: landState(ws, lands),
        at,
        marks,
      };
      const r = await image.ask("3d_look", args, lookTimeout, LOOK_ERRORS);
      const images = pictures(r.images, 6);
      if (!images.length) throw new Error("The viewport answered with no picture.");
      return { text: `Viewport, ${images.length} view${images.length === 1 ? "" : "s"} at ${px}x${px}: ${images.map((i) => i.label).join(", ")}.\n${String(r.info || "").slice(0, 6000)}`, images };
    },
  },

  {
    name: "3d_window_check",
    group: "3d",
    description:
      "Check what the open Anvil window draws for the open land against the server's own data. It reads the live window (no picture): the browser and GPU, the land's heights and textures, " +
      "each terrain tile (its level of detail, when it was built, its edits, how far its drawn mesh is off its heights), and the ground, the water's depth and the bed at points, " +
      "beside the server's numbers, with MISMATCH where they differ. Points: points (up to 40 [x, z]), one point at x, z, or a line from x, z to x2, z2 sampled every step meters (default 20, at most 60 samples); " +
      "by default the land's centre and the interiors of its four corners. tiles: false leaves out the tile table. " +
      "rebuild: true makes the window rebuild all its terrain tiles, height and water textures and water plane before it checks, and says how long that took. Use it to repair a window that draws the land wrong.",
    input_schema: obj({
      points: { type: "array", maxItems: 40, description: "Points as [x, z] in meters, up to 40", items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 } },
      x: num("A point's x (east), or a line's start"),
      z: num("A point's z (south), or a line's start"),
      x2: num("A line's end, x (east)"),
      z2: num("A line's end, z (south)"),
      step: num("Meters between the samples of a line (default 20; a line has at most 60 samples)"),
      tiles: { type: "boolean", description: "Include the tile table (default true)" },
      rebuild: { type: "boolean", description: "Rebuild the window's terrain before checking (default false)" },
    }),
    run: async (ctx, { points, x, z, x2, z2, step, tiles = true, rebuild = false }) => {
      const { image, lookTimeout = 60000 } = ctx;
      const { land, edits } = probeLand(ctx);
      const pts = windowcheck.pointsOf(land, { points, x, z, x2, z2, step });
      // Anvil: asked of an open page the way 3d_look is. The page answers with its own readings; the server sets them beside its data.
      const got = await image.ask("3d_window_check", { points: pts, tiles: !!tiles, rebuild: !!rebuild }, lookTimeout, WINDOW_ERRORS);
      return windowcheck.checkText(land, edits, pts, got, !!rebuild);
    },
  },
  {
    name: "3d_replace",
    group: "3d",
    description: "Swap what something is, keeping its place: a land prop gets another of the land's models (model); a scene object gets another shape (kind) or an uploaded model (model: its asset id).",
    input_schema: obj({ id: str("Id like o3 or p120"), model: str("A land model name, or an asset id for a scene object"), kind: str("A shape, for a scene object", { enum: SHAPES }) }, ["id"]),
    run: (ctx, { id, model, kind }) => {
      const { ws, by, assetDir } = ctx;
      if (!model === !kind) throw new Error("Pass model or kind, one of the two.");
      if (!isSceneId(id)) {
        if (!model) throw new Error("A land prop is swapped for another of the land's models: pass model.");
        const it = pointed(ws, ctx.lands, id);
        return editLand(ctx, `Replace ${it ? `${it.name} ` : ""}${scene.cleanName(id)} with ${scene.cleanName(model)}`, (land, edits) => (landmod.replaceProp(land, edits, id, model), `${id} is now ${model}.`));
      }
      const before = needObject(ws.state.scene, id);
      const asset = model ? modelAsset(ws, assetDir, model) : null;
      return ws.mutate(`Replace ${objectLabel(before)} with ${asset ? scene.cleanName(asset.name) : kind}`, by, (s) => {
        const o = needObject(s.scene, id);
        o.kind = asset ? "model" : kind;
        if (asset) o.asset_id = asset.id;
        else delete o.asset_id;
        delete s.measured[id];
        return `Now ${scene.describeObject(o, s.measured)}`;
      });
    },
  },
  {
    name: "3d_collider",
    group: "3d",
    description: "The open land's collision circles: turn one off or on (id of the circle, or of a prop for all of its circles), or add one. A patch; the game is not touched.",
    input_schema: obj({
      id: str("A circle like c45, or a prop like p120"),
      on: { type: "boolean", description: "false turns it off" },
      add: { type: "object", properties: { x: num("x (east)"), z: num("z (south)"), r: num("Radius in meters") }, required: ["x", "z", "r"], additionalProperties: false, description: "A new circle" },
    }),
    run: (ctx, { id, on, add }) => {
      if (add ? id !== undefined || on !== undefined : id === undefined || on === undefined) throw new Error("Pass id and on, or add: {x, z, r}.");
      if (add) return editLand(ctx, "Add a collision circle", (land, edits) => `Added ${landmod.addCollider(land, edits, add)}.`);
      return editLand(ctx, `Turn ${on ? "on" : "off"} collision of ${scene.cleanName(id)}`, (land, edits) => `${landmod.setCollider(land, edits, id, !!on).join(", ")} ${on ? "on" : "off"}.`);
    },
  },
  {
    name: "3d_land_art",
    group: "3d",
    description:
      "The open land's painted map (the art layer, laid under the land): a jpg or png from the media pane (asset_id) or a file on this computer (path, its full path). " +
      "It lies over the same ground the game's map does. opacity sets how solid it lies, 0 to 1. clear: true puts the game's own map back. A patch; the game is not touched. The art layer has to be on to see it.",
    input_schema: obj({
      path: str("Full path of a jpg or png on this computer"),
      asset_id: str("Asset id of an uploaded jpg or png"),
      opacity: num("How solid it lies over the terrain, 0 to 1"),
      clear: { type: "boolean", description: "Put the game's own painted map back" },
    }),
    run: (ctx, input) => {
      const { ws, assetDir, lands } = ctx;
      landart.checkArtInput(input);
      openLand(ctx);
      const from = input.path !== undefined ? { file: input.path, name: String(input.path).split(/[\\/]/).pop() } : input.asset_id !== undefined ? artAsset(ws, assetDir, input.asset_id) : null;
      const picture = from ? landart.readPicture(from.file, from.root) : null;
      const label = input.clear ? "Put the game's painted map back" : picture ? `Set the painted map to ${scene.cleanName(from.name) || "a picture"}` : `Set the painted map's opacity to ${input.opacity}`;
      return editLand(ctx, label, (land, edits) => {
        const said = landart.setArt(land, edits, { picture, opacity: input.opacity, clear: !!input.clear, store: (file, buf) => lands.writeArt(land.name, file, buf) });
        return ws.state.landView?.layers?.art ? said : `${said} The art layer is off: studio_3d_layers with layer "art" and on true shows it.`;
      });
    },
  },
  {
    name: "3d_shape",
    group: "3d",
    description:
      "The open land's shapes: ground regions (water, cliff, woods, field, mainRoad, sidePath, building), biome regions, roads and cover. Ids look like water:3, biome:1, road:road0 or cover:cover0; a new one is water:new1. " +
      "list {kind?}; get {shape} (its outline and edge circles); set_points {shape, points}; move_points {shape, offset? or scale?, indexes?}; add_point {shape, index, point}; delete_point {shape, index}; " +
      "add {kind, points, class?, width?} (class: the biome's name, a road kind or a cover kind); delete {shape}; regen_colliders {shape, spacing?, radius?} (woods, water, cliff and building edges get their circles made again along the outline). " +
      "Point edits take regen: true to do that in the same step. Each change is one undo step. The game is not touched.",
    input_schema: obj(
      {
        action: str("What to do", { enum: landshapes.SHAPE_ACTIONS }),
        shape: str("A shape id, like water:3 or road:road0"),
        kind: str("For add: a ground kind (water, cliff, woods, field, mainRoad, sidePath, building), biome, road or cover. For list: the kind to list"),
        class: str("For add: the biome's name, or a road or cover kind"),
        points: { type: "array", maxItems: 2000, items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 }, description: "[[x, z], ...] in meters, on the land" },
        point: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2, description: "[x, z] for add_point" },
        index: num("A point's number in the outline, from 0 (for add_point: where the new point goes)"),
        indexes: { type: "array", maxItems: 2000, items: { type: "number" }, description: "Which points move (default all)" },
        offset: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2, description: "[dx, dz] in meters" },
        scale: num("Scale the points about their middle: 0.1 to 10, 1 is no change"),
        width: num("Road width in meters, for add"),
        regen: { type: "boolean", description: "Also make the edge circles again along the new outline" },
        spacing: num("Circle spacing in meters for regen (default: as the old circles)"),
        radius: num("Circle radius in meters for regen (default: as the old circles)"),
      },
      ["action"],
    ),
    run: (ctx, input) => {
      if (["list", "get"].includes(input.action)) {
        const { land, edits } = openLand(ctx);
        return landshapes.shapeAction(land, edits, input);
      }
      return editLand(ctx, landshapes.shapeLabel(input), (land, edits) => landshapes.shapeAction(land, edits, input));
    },
  },
  {
    name: "3d_markers",
    group: "3d",
    description:
      "The open land's gameplay markers (gameplay.json, the map lead's file, with the edits applied): npc, interact, spawn, trigger, event, pickup, spawnpoint, boss, quest, shop and other. " +
      "Each is a point, or a zone of corners with or without a radius. Filter by category, by area (a rectangle {x, z, w, h}, x and z the corner with the smaller numbers; or a circle {x, z, radius}; a zone counts by its anchor point), " +
      "or by text (found in its id, label, kind or info). limit (default 50) lines at most, with a count per category. id gives one marker in full, with its info. Edited markers say so. Read only.",
    input_schema: obj({
      category: str("Only this category", { enum: landmarkers.GP_CATEGORIES }),
      area: {
        type: "object",
        description: "A rectangle {x, z, w, h} or a circle {x, z, radius}, in meters",
        properties: { x: num("x (east)"), z: num("z (south)"), w: num("Width, east"), h: num("Height, south"), radius: num("Circle radius") },
      },
      text: str("Text to find in an id, label, kind or info"),
      limit: num("Most lines to list, 1-500 (default 50)"),
      id: str("One marker, like npc_mara or m:npc_mara: all of it, with its info"),
    }),
    run: (ctx, input) => {
      const { land, edits } = openLand(ctx);
      return landmarkers.markersText(landmarkers.markerList(land, edits), input);
    },
  },
  {
    name: "3d_marker_edit",
    group: "3d",
    description:
      "Change the open land's gameplay markers as a patch (edits.json; the game and gameplay.json are not touched). " +
      "move {id, x, z, y?} (y is the ground height when left out; a zone moves with its marker); " +
      "set {id, radius?, shape?, facing?, label?, kind?, category?, info?} (radius, shape or facing null removes it; info merges key by key, an empty text removes that key); " +
      "add {category, kind, label, x, z, radius?, shape?, facing?, info?} (returns the new id, m_newN); " +
      "delete {id} (a file marker is hidden until restore, a new one is dropped); restore {id} (drops the edits of a file marker). " +
      "Ids are like npc_mara or m:npc_mara. Each change is one undo step.",
    input_schema: obj(
      {
        action: str("What to do", { enum: landmarkers.MARKER_ACTIONS }),
        id: str("A marker id, like npc_mara or m:npc_mara (move, set, delete, restore)"),
        x: num("x (east), for move and add"),
        z: num("z (south), for move and add"),
        y: num("Height in meters, for move (default: the ground)"),
        radius: num("Radius in meters, for set and add; null clears it (set)"),
        shape: { type: "array", maxItems: 500, items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 }, description: "Zone corners [[x, z], ...] (at least 3), for set and add; null clears it (set)" },
        facing: num("Facing in degrees, for set and add; null clears it (set)"),
        label: str("The label (set, add)"),
        kind: str("The kind, like villager or well (set, add)"),
        category: str("The category (set, add)", { enum: landmarkers.GP_CATEGORIES }),
        info: {
          type: "object",
          description: "Info keys and values (set, add): text, a number or yes/no. An empty text removes that key.",
          additionalProperties: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }] },
        },
      },
      ["action"],
    ),
    run: (ctx, input) =>
      editLand(ctx, landmarkers.markerLabel(input), (land, edits) => landmarkers.markerEdit(land, edits, input, (x, z) => landmod.heightAt(land, x, z))),
  },
  {
    name: "3d_open_land",
    group: "3d",
    description: `Open a land snapshot in 3D mode under the scene: terrain, the game's props and collision circles, in layers. ${ownerName()} sees the same. 3d_get lists the lands.`,
    input_schema: obj({ name: str("The land's name") }, ["name"]),
    run: ({ ws, lands }, { name }) => {
      const land = lands.get(name);
      loadEdits(ws, lands, land);
      ws.setView((s) => {
        const same = s.landView?.name === land.name ? s.landView : null;
        // A new view starts with the water on when the land's edits have it on, so a reopened land shows the water that was set.
        const layers = landmod.defaultLayers();
        if (ws.state.landEdits[land.name]?.water?.on === true) layers.water = true;
        s.landView = { name: land.name, layers: same ? same.layers : layers, opacity: same?.opacity ?? 0.7, goto: null };
        if (s.selected3d && !isSceneId(s.selected3d)) s.selected3d = null;
        if (!same) s.selectedMany3d = []; // another land's ids mean other things
      });
      const places = [...land.pois.values()].filter((p) => p.kind === "village").map((p) => `${p.name} (${p.x}, ${p.z})`);
      return `${landSummary(ws, lands)}${places.length ? `\nVillages: ${places.join(", ")}.` : ""}`;
    },
  },
  {
    name: "3d_close_land",
    group: "3d",
    description: "Close the open land. Its changes are kept.",
    input_schema: obj({}),
    run: ({ ws }) => {
      ws.setView((s) => {
        s.landView = null;
        if (s.selected3d && !isSceneId(s.selected3d)) s.selected3d = null;
        s.selectedMany3d = [];
      });
      return "The land is closed.";
    },
  },
  {
    name: "3d_layers",
    group: "3d",
    description: `Show or hide one of the open land's layers, for ${ownerName()} and you alike: ${landmod.LAYERS.join(", ")}. bare is circles with no prop drawn at them; building is the bare ones from painted building ground; art is the painted map the land was traced from; camps also shows named places.`,
    input_schema: obj({ layer: str("Layer", { enum: landmod.LAYERS }), on: { type: "boolean", description: "Show it" }, opacity: num("How solid the painted map (art) or minimap lies over the terrain, 0.1-1") }, ["layer", "on"]),
    run: (ctx, { layer, on, opacity }) => {
      openLand(ctx);
      if (!landmod.LAYERS.includes(layer)) throw new Error(`The layers are: ${landmod.LAYERS.join(", ")}.`);
      const solid = opacity === undefined ? null : Math.max(0.1, Math.min(1, opacity));
      ctx.ws.setView((s) => (s.landView = { ...s.landView, layers: { ...s.landView.layers, [layer]: !!on }, ...(solid === null ? {} : { opacity: solid }) }));
      return `${layer} is ${on ? "shown" : "hidden"}.`;
    },
  },
  {
    name: "3d_water",
    group: "3d",
    description: "The open land's water: one flat blue plane at one level, drawn only where the ground dips below it. The level is measured (the plains' median height less 0.3 m) unless set; reset goes back to it. sink lowers the ground of the water cells to depth (1.5-2 m) under the level, with a slope up the banks, so lakes and rivers read as holes; drop_props then moves the props standing on that ground onto it (otherwise they stay put). A level or on:true shows the layer. measure only reports. Studio only; the game is not changed.",
    input_schema: obj({
      level: num("Water level in meters, -200 to 500"),
      on: { type: "boolean", description: "Water on or off; the layer shows or hides with it" },
      reset: { type: "boolean", description: "Back to the measured level" },
      sink: { type: "boolean", description: "Lower the ground under the water and up the banks" },
      depth: num("How far under the level the water ground goes, 1.5 to 2 meters (default 1.75)"),
      drop_props: { type: "boolean", description: "Move props standing on sunk ground onto the new ground (needs sink on)" },
      measure: { type: "boolean", description: "Only report the level and the water; change nothing" },
    }),
    run: (ctx, { level, on, reset, sink, depth, drop_props, measure }) => {
      const { land, edits } = openLand(ctx);
      if (measure || [level, on, reset, sink, depth, drop_props].every((v) => v === undefined)) {
        return landwater.waterText(land, edits, landmod.allProps(land, edits));
      }
      if (reset && level !== undefined) throw new Error("Pass level or reset, not both.");
      if (level !== undefined && !(level >= -200 && level <= 500)) throw new Error('"level" is between -200 and 500 meters.');
      if (depth !== undefined && !(depth >= 1.5 && depth <= 2)) throw new Error('"depth" is between 1.5 and 2 meters.');
      const label = [
        reset ? "Measured water level" : level !== undefined ? `Water to ${level} m` : null,
        on !== undefined ? `water ${on ? "on" : "off"}` : null,
        sink !== undefined ? `sink ${sink ? "on" : "off"}` : null,
        drop_props ? "props onto sunk ground" : null,
      ].filter(Boolean).join(", ");
      const text = editLand(ctx, label || "Water", (l, edits2) => {
        landwater.setWater(l, edits2, { level, on, reset, sink, depth });
        if (drop_props && !edits2.water.sink) throw new Error("drop_props moves props on sunk ground: turn sink on.");
        let moved = 0;
        const after = landwater.liveLand(l, edits2);
        if (drop_props) {
          for (const id of landwater.sunkPropIds(after, edits2, landmod.allProps(l, edits2))) {
            const p = landmod.propNow(l, edits2, id);
            // A prop keeps the height it had above the snapshot's ground, and goes down with the ground under it.
            const lift = p.y - landwater.groundBase(l, p.x, p.z);
            landmod.updateItem(after, edits2, id, { position: [p.x, landmod.heightAt(after, p.x, p.z) + lift, p.z] });
            moved++;
          }
        }
        const done = landwater.liveLand(l, edits2);
        return `${landwater.waterText(done, edits2, landmod.allProps(done, edits2))}${drop_props ? ` ${moved} props moved onto the new ground.` : ""}`;
      });
      const shown = on !== undefined ? !!on : level !== undefined ? true : null;
      if (shown !== null) ctx.ws.setView((s) => (s.landView = { ...s.landView, layers: { ...s.landView.layers, water: shown } }));
      return text;
    },
  },
  {
    name: "3d_terrain",
    group: "3d",
    description: "Raise, lower, set or smooth the open land's ground in an area, by hand: raise or lower by amount meters, set to amount meters above sea level, or smooth (amount 0 to 1: how far each point moves toward the average of its neighbours). area is {x, z, w, h} (x, z the corner with the smaller values, w and h the size in meters) or {x, z, radius} (a circle); the change fades out over falloff meters past its edge. Or cells: a map of depths (metres below the water level; 0 or less is at or above it) or heights (metres above sea level) per cell, from x0, z0 in cellM squares, cols by rows, row by row (values, or values_file: a JSON file inside the land's folder); null cells are skipped. One undo step. Props standing there are not moved. Studio only.",
    input_schema: obj({
      action: str("What to do (not with cells)", { enum: ["raise", "lower", "set", "smooth"] }),
      amount: num("Meters for raise, lower and set; 0 to 1 for smooth (not with cells)"),
      cells: {
        type: "object",
        properties: {
          x0: num("x of the map's west edge"), z0: num("z of its north edge"), cols: num("Cells across (east)"), rows: num("Cells down (south)"),
          cellM: num("Cell side in meters (default the height grid's step)"), mode: str("depth (metres below the water level) or height (metres above sea level)", { enum: ["depth", "height"] }),
          values: { type: "array", items: { type: "array", items: { type: "number" } }, description: "Rows of cells (or a flat list, row by row); null skips a cell" },
          values_file: str("A JSON file inside the land's folder with the same fields as values"),
        },
        required: ["x0", "z0", "cols", "rows", "mode"],
        additionalProperties: false,
        description: "A depth or height map over an area, instead of area and action",
      },
      area: {
        type: "object",
        properties: { x: num("x (east)"), z: num("z (south)"), w: num("Width in meters, east"), h: num("Height in meters, south"), radius: num("Radius in meters, for a circle") },
        required: ["x", "z"],
        additionalProperties: false,
        description: "The area: {x, z, w, h} or {x, z, radius}",
      },
      falloff: num("Meters the change fades out over past the edge (default 6)"),
    }, []),
    run: (ctx, { action, amount, area, falloff, cells }) => {
      const { view } = openLand(ctx);
      if (cells) {
        // A values file is read first (from inside the land's folder only), so a bad file changes nothing.
        const map = { ...cells };
        if (map.values_file !== undefined) {
          const from = landwater.readCellsFile(path.join(ctx.lands.dir, view.name), map.values_file);
          map.values = Array.isArray(from) ? from : from?.values;
          for (const k of ["x0", "z0", "cols", "rows", "cellM", "mode"]) if (map[k] === undefined && from?.[k] !== undefined) map[k] = from[k];
        }
        delete map.values_file;
        return editLand(ctx, "Set the ground from a depth map", (land, edits) => landwater.editCells(land, edits, { ...map, falloff }));
      }
      if (action === undefined || amount === undefined || area === undefined) throw new Error("Pass action, amount and area, or cells.");
      return editLand(ctx, `${action === "set" ? "Set" : action[0].toUpperCase() + action.slice(1)} the ground`, (land, edits) => landwater.editTerrain(land, edits, { action, amount, area, falloff }));
    },
  },
  {
    name: "3d_land_get",
    group: "3d",
    description: "What is at a place on the open land: ground, height, props, collision circles (with why they are there and whether anything is drawn at them), bridges, places.",
    input_schema: obj({ x: num("x (east)"), z: num("z (south)"), radius: num("Meters around it, 1-200 (default 20)") }, ["x", "z"]),
    run: (ctx, { x, z, radius = 20 }) => {
      const { land, edits } = openLand(ctx);
      const [ax, , az] = landmod.landPosition(land, [x, z]);
      return `${landart.artText(land, edits)}\n${landmod.landText(land, edits, ax, az, Math.max(1, Math.min(200, radius)))}`;
    },
  },
  {
    name: "3d_probe",
    group: "3d",
    description:
      "Read the open land's data at a place, as text, with the water and the terrain edits applied (no picture, no window). " +
      "A point (x, z): ground height, the water level and the depth under it, the ground class and biome, the roads and cover over it, and the props and collision circles within 2 m. " +
      "With x2 and z2: a line (a cross-section) from x, z to x2, z2: a row per sample (distance, x, z, height, depth, class) and one profile line. " +
      "With radius: a small square around x, z (up to 40 m): grids of heights (decimetres) and depth under the water (centimetres), with a letter per ground class. Depth is minus above the water.",
    input_schema: obj({
      x: num("x (east)"),
      z: num("z (south)"),
      x2: num("The line's other end, x (east): with z2, makes a line from x, z"),
      z2: num("The line's other end, z (south)"),
      radius: num("A square around x, z, in meters, up to 40 (makes the grids)"),
      step: num("Meters between samples, along a line or in a grid (0.5 to 100, default 2). A line has at most 200 samples; a grid at most 25 by 25."),
    }, ["x", "z"]),
    run: (ctx, { x, z, x2, z2, radius, step = 2 }) => {
      const { land, edits } = probeLand(ctx);
      return landprobe.probeText(land, edits, { x, z, x2, z2, radius, step });
    },
  },
  {
    name: "3d_goto",
    group: "3d",
    description: `Turn ${ownerName()}'s 3D view to a place on the open land.`,
    input_schema: obj({ x: num("x (east)"), z: num("z (south)") }, ["x", "z"]),
    run: (ctx, { x, z }) => {
      const { land, edits } = openLand(ctx);
      const [ax, , az] = landmod.landPosition(land, [x, z]);
      ctx.ws.setView((s) => (s.landView = { ...s.landView, goto: { x: ax, z: az, seq: Date.now() } }));
      return `${ownerName()}'s view goes to ${ax}, ${az} (ground ${landmod.classAt(land, ax, az, edits)}).`;
    },
  },

  // ---- Flow view ----
  {
    name: "flow_add_box",
    group: "flow",
    description: "Add a box (a step) to the flow view. Kinds are free text for now, like 'prompt', 'image', 'page', 'note'.",
    input_schema: obj({ title: str("Box title"), kind: str("Box kind"), notes: str("What the step does"), x: num("X position"), y: num("Y position") }, ["title"]),
    run: ({ ws, by }, { title, kind = "step", notes = "", x, y }) =>
      ws.mutate(`Add flow box "${title}"`, by, (s) => {
        const id = "b" + s.flow.nextId++;
        const n = s.flow.boxes.length;
        s.flow.boxes.push({ id, title, kind, notes, x: x ?? 40 + (n % 4) * 220, y: y ?? 40 + Math.floor(n / 4) * 140 });
        return `Added box ${id}.`;
      }),
  },
  {
    name: "flow_update_box",
    group: "flow",
    description: "Change a flow box's title, kind, notes or position.",
    input_schema: obj({ id: str("Box id"), title: str("Title"), kind: str("Kind"), notes: str("Notes"), x: num("X"), y: num("Y") }, ["id"]),
    run: ({ ws, by }, { id, ...changes }) =>
      ws.mutate(changes.x !== undefined || changes.y !== undefined ? `Move flow box ${id}` : `Edit flow box ${id}`, by, (s) => {
        const box = s.flow.boxes.find((b) => b.id === id);
        if (!box) throw new Error(`No box ${id}.`);
        for (const [k, v] of Object.entries(changes)) if (v !== undefined) box[k] = v;
        return `Updated ${id}.`;
      }),
  },
  {
    name: "flow_connect",
    group: "flow",
    description: "Draw an arrow from one flow box to another.",
    input_schema: obj({ from: str("Box id the arrow starts at"), to: str("Box id the arrow ends at") }, ["from", "to"]),
    run: ({ ws, by }, { from, to }) =>
      ws.mutate(`Connect ${from} → ${to}`, by, (s) => {
        if (!s.flow.boxes.some((b) => b.id === from) || !s.flow.boxes.some((b) => b.id === to)) throw new Error("Both boxes must exist.");
        if (from === to) throw new Error("A box can't connect to itself.");
        if (!s.flow.links.some((l) => l.from === from && l.to === to)) s.flow.links.push({ from, to });
        return `Connected ${from} → ${to}.`;
      }),
  },
  {
    name: "flow_disconnect",
    group: "flow",
    description: "Remove the arrow between two flow boxes.",
    input_schema: obj({ from: str("Start box id"), to: str("End box id") }, ["from", "to"]),
    run: ({ ws, by }, { from, to }) =>
      ws.mutate(`Disconnect ${from} → ${to}`, by, (s) => {
        s.flow.links = s.flow.links.filter((l) => !(l.from === from && l.to === to));
        return "Done.";
      }),
  },
  {
    name: "flow_remove_box",
    group: "flow",
    description: "Delete a flow box and its arrows.",
    input_schema: obj({ id: str("Box id") }, ["id"]),
    run: ({ ws, by }, { id }) =>
      ws.mutate(`Remove flow box ${id}`, by, (s) => {
        if (!s.flow.boxes.some((b) => b.id === id)) throw new Error(`No box ${id}.`);
        s.flow.boxes = s.flow.boxes.filter((b) => b.id !== id);
        s.flow.links = s.flow.links.filter((l) => l.from !== id && l.to !== id);
        return `Removed ${id}.`;
      }),
  },
];

const byName = new Map(ACTIONS.map((a) => [a.name, a]));

// 3D mode helpers.
// An uploaded model that can go in the scene. It is read here, so only one that carries everything inside it gets in.
// An uploaded picture of the media pane, as its file in the assets folder. A web link is not downloaded.
function artAsset(ws, assetDir, id) {
  const a = ws.state.assets.find((x) => x.id === id);
  if (!a) throw new Error(`No asset ${id}.`);
  if (!isUploadUrl(a.url)) throw new Error(`${a.name} is a link on the web, and Anvil doesn't download it. Ask ${ownerName()} to upload the picture.`);
  return { file: path.join(assetDir, decodeURIComponent(a.url.slice(7))), root: assetDir, name: a.name };
}
function modelAsset(ws, assetDir, id) {
  const a = ws.state.assets.find((x) => x.id === id);
  if (!a) throw new Error(`No asset ${id}.`);
  if (!isUploadUrl(a.url)) throw new Error(`${a.name} is a link on the web, and Anvil doesn't download it. Ask ${ownerName()} to upload the model.`);
  const file = path.join(assetDir, decodeURIComponent(a.url.slice(7)));
  if (!scene.MODEL_EXT.test(file)) throw new Error(`${a.name} isn't a .glb or .gltf.`);
  if (!file.startsWith(assetDir + path.sep) || !fs.existsSync(file)) throw new Error(`The file of ${a.name} is gone.`);
  scene.checkModel(fs.readFileSync(file));
  return a;
}
// The folders a file on this computer may be copied from (a ctx without them gets none).
function localRootsOf(ctx) {
  return ctx.localRoots ? ctx.localRoots() : [];
}
// The id for the next media pane asset, like a1, a2 ...
function nextAssetId(s) {
  return "a" + (s.assets.length ? Math.max(...s.assets.map((a) => Number(a.id.slice(1)))) + 1 : 1);
}
// 3d_add_model with a path: the file is copied into the media pane and put in the scene in one step. Every check runs before
// anything is written, and the copy is removed again if the step fails, so no asset or file is left behind.
function addFileModel(ctx, given, input) {
  const { ws, by, assetDir } = ctx;
  const fields = scene.cleanFields(input);
  scene.needRoom(ws.state.scene);
  const f = readLocalFile(given, { roots: localRootsOf(ctx), type: "model" });
  scene.checkModel(f.buf);
  fields.name = fields.name || scene.cleanName(f.label) || "model";
  const fileName = storeCopy(assetDir, f.buf, f.ext, f.stem);
  try {
    return ws.mutate(`Add model "${fields.name}"`, by, (s) => {
      const id = nextAssetId(s);
      const o = scene.makeObject(s.scene, { ...fields, kind: "model", asset_id: id });
      s.assets.push({ id, name: f.label, type: "model", url: `assets/${encodeURIComponent(fileName)}` });
      s.scene.objects.push(o);
      return `Added ${o.id}. Its size shows in 3d_get once the viewport has loaded it.`;
    });
  } catch (err) {
    fs.rmSync(path.join(assetDir, fileName), { force: true });
    throw err;
  }
}
function needObject(scn, id) {
  const o = scn.objects.find((x) => x.id === id);
  if (!o) throw new Error(`No object ${id}. Call 3d_get for ids.`);
  return o;
}
const objectLabel = (o) => `${o.id} "${o.name}"`;
// The history step's name for a change of one object, like 'Move o3 "north wall"'.
function updateLabel(o, keys, fields) {
  if (keys.length > 1) return `Edit ${objectLabel(o)} (${keys.join(", ")})`;
  if (keys[0] === "name") return `Rename ${objectLabel(o)} to "${fields.name}"`;
  return `${{ position: "Move", rotation: "Rotate", scale: "Scale", color: "Recolor" }[keys[0]]} ${objectLabel(o)}`;
}

// The pictures a page sent (data: URLs), as what bin/anvil-mcp hands the PM. Each one is capped.
function pictures(list, max) {
  return (Array.isArray(list) ? list : []).slice(0, max).map((im) => {
    const { mime, buf } = imagedoc.decodeImage(im.data);
    if (buf.length > imagedoc.MAX_LOOK_BYTES) throw new Error("The picture is too big to hand over. Ask for a smaller size or a region.");
    return { label: String(im.label || "image").slice(0, 80), data: buf.toString("base64"), mime };
  });
}

// Where a chat picture, sound or clip comes from, as something the browser can load.
// Anvil: media pane assets and http(s) addresses only. Studio's branches for files on this computer (full access, imported
// projects) and for viewport pictures are left out.
const SHOWABLE = ["image", "video", "audio"];
// The kind of media a file name says, by its extension (Studio's projects.mediaType, for the kinds the chat can show).
export function mediaType(name) {
  const ext = path.extname(String(name || "").split(/[?#]/)[0]).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif", ".bmp"].includes(ext)) return "image";
  if ([".mp4", ".webm", ".mov", ".m4v", ".mkv"].includes(ext)) return "video";
  if ([".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac", ".opus"].includes(ext)) return "audio";
  return "other";
}
function chatMedia(ws, assetDir, { source, type }) {
  const src = String(source || "").trim();
  const need = (t, what) => {
    const k = type || t;
    if (!SHOWABLE.includes(k)) throw new Error(`${what} isn't a picture, sound or video${t ? ` (it's ${t})` : ""}. Give the type if it is one.`);
    return k;
  };
  if (/^a\d+$/.test(src)) {
    const a = ws.state.assets.find((x) => x.id === src);
    if (!a) throw new Error(`No asset ${src}.`);
    return { url: a.url, type: need(a.type, src), name: a.name, asset: a.id };
  }
  if (/^https?:\/\//i.test(src)) {
    let name;
    try {
      name = decodeURIComponent(new URL(src).pathname.split("/").pop() || "") || src;
    } catch {
      throw new Error(`"${src}" isn't a web address.`);
    }
    return { url: src, type: need(mediaType(name), src), name };
  }
  if (src.startsWith("assets/")) {
    const a = ws.state.assets.find((x) => x.url === src);
    if (a) return { url: a.url, type: need(a.type, src), name: a.name, asset: a.id };
    if (!isUploadUrl(src)) throw new Error(`No file ${src}.`);
    const f = path.join(assetDir, decodeURIComponent(src.slice(7)));
    if (!f.startsWith(assetDir + path.sep) || !fs.existsSync(f)) throw new Error(`No file ${src}.`);
    return { url: src, type: need(mediaType(f), src), name: path.basename(f) };
  }
  throw new Error("Studio shows media pane assets (a12 or assets/...) and http(s) addresses only, not files on this computer.");
}

// Image mode helpers: pixel work happens in an open Anvil page, then lands here as one step.
function needImage(ws) {
  if (!ws.state.image) throw new Error("No image is open. image_new makes one, image_open opens a picture.");
  return ws.state.image;
}
// The picture image_diff compares with: the one just before history step `step`, or else the one before the last step that
// changed the picture. Null when there is none (the step made the picture, or no step changed it). The label names the step.
function diffBase(ws, step) {
  const stepLabel = (h) => `the picture before step #${h.id} "${h.label}" (by ${h.by})`;
  if (step !== undefined) {
    const h = ws.history.find((x) => x.id === step);
    if (!h) throw new Error(`No history step ${step}. history_list shows the steps (an undone step can't be compared).`);
    const img = JSON.parse(h.before).image ?? null;
    return img ? { doc: img, label: stepLabel(h) } : null;
  }
  const now = JSON.stringify(ws.state.image);
  for (let i = ws.history.length - 1; i >= 0; i--) {
    const h = ws.history[i];
    const img = JSON.parse(h.before).image ?? null;
    if (JSON.stringify(img) === now) continue;
    return img ? { doc: img, label: stepLabel(h) } : null;
  }
  return null;
}
// Anvil: the mode is kept per device, so a command that opens a picture asks the open pages to switch to Image mode (ctx.setMode)
// when the owner's device is not in it, instead of setting a mode in the workspace.
// Anvil: the page works on the picture as it was when asked. If it changed meanwhile (the owner drew, or another of the PM's calls
// landed first), that answer is out of date and saving it would undo the change, so the edit is asked for again on the new
// picture. The page does the same with its own edits (the commit's 409).
async function imageEdit({ ws, by, image, mode: modeOf, setMode }, label, op, args, { mode = false } = {}) {
  let r;
  for (let tries = 1; ; tries++) {
    const asked = JSON.stringify(ws.state.image);
    r = await image.ask(op, { ...args, doc: ws.state.image });
    if (JSON.stringify(ws.state.image) === asked) break;
    if (tries === 10) throw new Error("The picture kept changing while the edit was made, so it was not saved. Try again.");
  }
  const doc = image.resolveDoc(r.doc, r.files);
  ws.mutate(label, by, (s) => {
    s.image = doc;
    return "ok";
  });
  if (mode && modeOf && modeOf() !== "image") setMode("image");
  return r.info || `Done: ${label}.`;
}

// Small schema check, since tool inputs come from the model.
function validate(input, schema) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return "Input must be an object.";
  for (const key of schema.required || []) if (input[key] === undefined || input[key] === null) return `Missing "${key}".`;
  for (const [key, val] of Object.entries(input)) {
    const spec = schema.properties?.[key];
    if (!spec) return `Unknown field "${key}".`;
    if (val === undefined || val === null) continue;
    const t = Array.isArray(val) ? "array" : typeof val;
    if (spec.type === "number" && t !== "number") return `"${key}" must be a number.`;
    if (spec.type === "string" && t !== "string") return `"${key}" must be a string.`;
    if (spec.type === "boolean" && t !== "boolean") return `"${key}" must be true or false.`;
    if (spec.type === "object" && t !== "object") return `"${key}" must be an object.`;
    if (spec.type === "object" && spec.properties) {
      const e = validate(val, spec);
      if (e) return `In "${key}": ${e}`;
    }
    if (spec.type === "array") {
      if (t !== "array") return `"${key}" must be a list.`;
      const unit = spec.items?.type === "number" ? "numbers" : "items";
      if (spec.minItems && val.length < spec.minItems) return `"${key}" needs ${spec.minItems} ${unit}.`;
      if (spec.maxItems && val.length > spec.maxItems) return `"${key}" takes ${spec.maxItems} ${unit}.`;
      if (spec.items?.type === "object")
        for (const item of val) {
          const e = validate(item, spec.items);
          if (e) return `In "${key}": ${e}`;
        }
      if (spec.items?.type === "number" && !val.every((n) => typeof n === "number" && Number.isFinite(n))) return `"${key}" must be numbers.`;
    }
    if (spec.enum && !spec.enum.includes(val)) return `"${key}" must be one of: ${spec.enum.join(", ")}.`;
  }
  return null;
}

// Returns { text, images }: images are pictures for the PM to see (viewport_look).
export async function runActionRich(ctx, name, input = {}) {
  const action = byName.get(name);
  if (!action) throw new Error(`Unknown command "${name}".`);
  const err = validate(input ?? {}, action.input_schema);
  if (err) throw new Error(err);
  const out = await action.run(ctx, input ?? {});
  if (out && typeof out === "object" && (Array.isArray(out.images) || Array.isArray(out.media))) return { text: String(out.text || ""), images: out.images || [], media: out.media || [] };
  return { text: typeof out === "string" ? out : JSON.stringify(out), images: [], media: [] };
}

export async function runAction(ctx, name, input = {}) {
  const { text, images } = await runActionRich(ctx, name, input);
  return images.length ? `${text}\n(${images.length} picture${images.length === 1 ? "" : "s"}: ${images.map((i) => `api/look/${i.file}`).join(", ")})` : text;
}

// The PM's tool list, built from the registry.
// withGroup keeps each tool's group, for picking a lead's tools.
export function toolDefs({ withGroup = false } = {}) {
  return ACTIONS.filter((a) => a.group !== "internal").map(({ name, group, description, input_schema }) => (withGroup ? { name, group, description, input_schema } : { name, description, input_schema }));
}

export function catalog() {
  return ACTIONS.filter((a) => a.group !== "internal").map(({ name, group, description, input_schema }) => ({ name, group, description, input_schema }));
}
