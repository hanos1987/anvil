'use strict';
// Anvil renderer: Studio's Image mode (registered with studio.js). A layered picture editor: the canvas with its tools, the
// layers panel and the menus are Studio's own imageedit.js, and the pixel work is Studio's imageengine.js. Both are loaded when
// they are first needed (lazy.js): the editor when Image mode is entered, the engine also when the server asks this page for
// pixel work (studio.image_op) while it is in another mode, or on Home.
//
// How the pixels travel. The picture is part of the workspace on the server (server/studio): its size, layers and selection,
// with each layer's pixels in an immutable PNG named by its hash. The pixel work runs here, on canvases:
// - the owner's own edits run on this page's copy at once, then go to POST /api/studio/image/commit as named, undoable steps.
// - The PM's edits (and New, Open, structure changes from the owner's menus) are asked of an open page: the server sends
//   studio.image_op {id, op, args}, whichever page is open does it and POSTs the answer to /api/studio/image/answer; the first
//   answer wins, a later one is ignored (404).
// - A layer's pixels are fetched as a data: URL (GET /api/studio/image/data/<file>), and an uploaded picture the same way
//   (GET /api/studio/image/asset/<file>): the page may only show data: pictures, and the desktop app's page is a file: page.
//   No token is ever in a picture's address.
// The cursor tool is kept here and on the server (imageTool), so the PM's set_tool and the owner's pick agree. The PM is told what is
// open with the view context (selected(): "Sketch 1024×768, 2 layers, tool B").
(function (A) {
  const TOOL_NAMES = { move: 'Move', brush: 'Brush', pencil: 'Pencil (hard edges)', eraser: 'Eraser', fill: 'Paint bucket', rect_select: 'Rectangle select', ellipse_select: 'Ellipse select', lasso: 'Lasso select', wand: 'Magic wand', crop: 'Crop', text: 'Text', eyedropper: 'Color picker', hand: 'Hand (pan)' };
  const TOOL_KEYS = { move: 'V', brush: 'B', pencil: 'N', eraser: 'E', fill: 'G', rect_select: 'M', ellipse_select: 'Shift+M', lasso: 'L', wand: 'W', crop: 'C', text: 'T', eyedropper: 'I', hand: 'H or hold Space' };
  const RAIL_BREAKS = ['move', 'fill', 'wand', 'text']; // a thin line after these
  // Tool icons: 24×24 line drawings in the text color (Studio's).
  const ICONS = {
    move: '<path d="M12 3v18M3 12h18M12 3l-3 3m3-3 3 3m-3 15-3-3m3 3 3-3M3 12l3-3m-3 3 3 3m15-3-3-3m3 3-3 3"/>',
    brush: '<path d="M20 3.5 21.5 5 12 14.5 9.5 12z"/><path d="M9.5 12C6.5 12 5 14 5 16c0 1.6-1 2.6-2.5 3 3.5 1.5 8.5.5 9.5-4.5"/>',
    pencil: '<path d="M16 3.5l4.5 4.5L8 20.5H3.5V16z"/><path d="M13.5 6l4.5 4.5"/>',
    eraser: '<path d="M9 20h11"/><path d="M4.4 15.6 13.6 6.4a2 2 0 0 1 2.8 0l3.2 3.2a2 2 0 0 1 0 2.8L12 20H8.8z"/><path d="M9 11l5 5"/>',
    fill: '<path d="M4 11.5 11.5 4 19 11.5 11.5 19z"/><path d="M4 11.5h15"/><path d="M21 15.5s1.2 1.6 1.2 2.6a1.2 1.2 0 0 1-2.4 0c0-1 1.2-2.6 1.2-2.6z"/>',
    rect_select: '<rect x="4" y="5" width="16" height="14" stroke-dasharray="3 2.5"/>',
    ellipse_select: '<ellipse cx="12" cy="12" rx="8.5" ry="7" stroke-dasharray="3 2.5"/>',
    lasso: '<path d="M12 4c5 0 8.5 2.4 8.5 5.4S16.5 15 12 15 3.5 12.4 3.5 9.4 7 4 12 4z" stroke-dasharray="3 2.5"/><path d="M7.5 14c-1.5 1.5-.8 3.2 1.2 3s1.8 2 .3 3.5"/>',
    wand: '<path d="M4 20 15 9"/><path d="M15 9l2-2"/><path d="M17 2.5V5M21.5 7H19M20.2 3.8l-1.6 1.6M13 3.5l.6 1.7M20.5 11l-1.7-.6"/>',
    crop: '<path d="M6 2v16h16"/><path d="M2 6h16v16"/>',
    text: '<path d="M5 5h14M12 5v14M9 19h6"/>',
    eyedropper: '<path d="M14 4.5l5.5 5.5"/><path d="M16.8 2.7a2.2 2.2 0 0 1 3.1 0l1.4 1.4a2.2 2.2 0 0 1 0 3.1L18 10.5 13.5 6z"/><path d="M15.5 8.5 6 18l-2.5 2.5 2.5-2.5"/><path d="M6 18l-1-3"/>',
    hand: '<path d="M8 13V6a1.5 1.5 0 0 1 3 0v5m0-6.5a1.5 1.5 0 0 1 3 0V11m0-5a1.5 1.5 0 0 1 3 0v6m0-2.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1a6 6 0 0 1-5-2.7l-2.8-4.5a1.5 1.5 0 0 1 2.4-1.8L8 13"/>',
  };
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const icon = (name) => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || '<circle cx="12" cy="12" r="6"/>'}</svg>`;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  let on = false;              // Image mode is on show
  let tool = 'brush';          // the cursor tool on this device
  let serverTool = null;       // the server's imageTool when it was last seen (a change from the PM is taken up here)
  let lastSelected = '';       // what selected() last said, so a change is reported to the server
  let engine = null;           // a promise: the engine is loaded and pointed at the data routes
  let editor = null;           // a promise: the editor (imageedit.js) is loaded
  const stateListeners = [];   // the editor's onState callbacks
  const undoWaits = [];        // the editor's pending saves, finished before an undo
  const els = {};

  const state = () => A.studioCommon.state;

  // ---- the engine: pictures come from the data routes ------------------------------------------------

  // A data: URL for a picture the server holds: a layer file (24 hex digits and .png) or an upload (assets/<file>).
  async function layerData(file) {
    const r = await A.get(`/api/studio/image/data/${A.enc(file)}`);
    if (!r || typeof r.data !== 'string') throw new Error(`Couldn't load the layer ${file}.`);
    return r.data;
  }
  async function sourceData(url) {
    if (/^data:image\//.test(url)) return url;
    const m = /^assets\/([^/]+)$/.exec(url);
    if (!m) throw new Error(`Couldn't load the picture ${String(url).slice(0, 80)}: only uploaded pictures open here.`);
    const r = await A.get(`/api/studio/image/asset/${A.enc(decodeURIComponent(m[1]))}`);
    if (!r || typeof r.data !== 'string') throw new Error('Couldn\'t load the picture.');
    return r.data;
  }

  function loadEngine() {
    if (!engine) {
      // The pixel helpers (probe, tiles, diff) load first: imageengine.js uses them.
      engine = A.lazy.load(['image-pixels', 'image-engine']).then(() => {
        window.AnvilImage.setLoader({ layer: layerData, source: sourceData });
        return window.AnvilImage;
      });
      engine.catch(() => { engine = null; });
    }
    return engine;
  }

  // ---- the PM's pixel work, and any other page's: asked of whichever page is open --------------------------

  async function onImageOp(m) {
    // 3D mode's questions come the same way; studio-3d.js answers those.
    if (!m || typeof m.id !== 'string' || typeof m.op !== 'string' || m.op.startsWith('3d_')) return;
    const reply = async (body) => {
      try {
        await A.post('/api/studio/image/answer', { id: m.id, ...body });
      } catch (e) {
        // 404: another page answered first. 413: the answer was too big, so say so (the PM then sees why).
        if (e.status === 413) A.post('/api/studio/image/answer', { id: m.id, error: 'The result is too big to send (over 64 MB).' }).catch(() => {});
      }
    };
    try {
      const E = await loadEngine();
      // The code renderer (image_render_code) has its own two scripts; they load only when a render is asked.
      if (m.op === 'render_code') await A.lazy.load(['image-code-lib', 'image-code']);
      // A page in the background lets one in front answer first.
      if (document.hidden) await wait(1500);
      const { doc, ...args } = m.args || {};
      await reply(await E.apply(m.op, args, doc));
    } catch (err) {
      await reply({ error: (err && err.message) || String(err) });
    }
  }

  // ---- the stand-in for Studio's host (what imageedit.js talks to) -----------------------------------------

  const railButtons = (mode, tools, current) => tools
    .map((t) => {
      const key = TOOL_KEYS[t];
      const sep = RAIL_BREAKS.includes(t) ? '<span class="sep"></span>' : '';
      return `<button data-tool="${t}" class="${t === current ? 'on' : ''}" title="${esc(TOOL_NAMES[t] || t)}${key ? ` (${key})` : ''}" aria-label="${esc(TOOL_NAMES[t] || t)}" aria-pressed="${t === current ? 'true' : 'false'}">${icon(t)}</button>${sep}`;
    })
    .join('');

  // The state the editor sees: the workspace's picture and tools, with this device's tool and mode.
  function editorState() {
    const st = state();
    if (!st) return null;
    return { mode: A.studio.mode, tools: st.imageTools, tool, image: st.image, rev: st.rev, assets: st.assets, canUndo: st.canUndo, canRedo: st.canRedo };
  }
  function emit() {
    const s = editorState();
    if (s) for (const fn of [...stateListeners]) fn(s);
  }

  function pickTool(t) {
    const st = state();
    if (!st || !st.imageTools.includes(t)) return Promise.resolve();
    if (t !== tool) {
      tool = t;
      A.local.set('studio.image.tool', t);
      emit();
      paintTools();
      report();
    }
    // The server keeps the tool too, so the PM and the other pages see it (it knows the owner's device is in Image mode).
    return A.studioCommon.run('set_tool', { tool: t }).then(() => {});
  }

  async function settle() {
    for (const fn of undoWaits) await fn();
  }

  window.AnvilStudio = {
    act: (name, input) => A.studioCommon.run(name, input),
    toast: (msg, info) => A.toast(info ? 'info' : 'warn', msg),
    railButtons,
    pickTool,
    beforeUndo: (fn) => undoWaits.push(fn),
    getState: editorState,
    onState: (fn) => stateListeners.push(fn),
    // A small picture of an upload for a picker (a data: URL), or null for a link.
    assetThumb: thumbOf,
  };

  const thumbs = new Map();
  async function thumbOf(url) {
    if (!/^assets\/[^/]+$/.test(url)) return null;
    if (!thumbs.has(url)) {
      const p = sourceData(url).then((data) => new Promise((resolve) => {
        const i = new Image();
        i.onload = () => {
          const k = Math.min(1, 140 / Math.max(i.naturalWidth || 1, i.naturalHeight || 1));
          const c = document.createElement('canvas');
          c.width = Math.max(1, Math.round((i.naturalWidth || 1) * k));
          c.height = Math.max(1, Math.round((i.naturalHeight || 1) * k));
          c.getContext('2d').drawImage(i, 0, 0, c.width, c.height);
          resolve(c.toDataURL('image/png'));
        };
        i.onerror = () => resolve(null);
        i.src = data;
      }));
      p.catch(() => thumbs.delete(url));
      thumbs.set(url, p);
    }
    return thumbs.get(url);
  }

  function loadEditor() {
    if (!editor) {
      editor = A.lazy.load(['image-engine', 'image-edit']).then(() => {
        window.AnvilImage.setLoader({ layer: layerData, source: sourceData });
        // The engine also needs the pixel helpers: go through loadEngine(), which loads them first (not a cached resolved promise).
        engine = engine || loadEngine();
      });
      editor.catch(() => { editor = null; });
    }
    return editor;
  }

  // ---- the toolbar -----------------------------------------------------------------------------------------

  function button(label, attrs, onClick) {
    return A.el('button', { class: 'studio-tool', type: 'button', onclick: onClick, ...attrs }, label);
  }

  function buildTools() {
    const tools = A.$('#studio-tools');
    A.clear(tools);
    tools.append(A.el('div', { class: 'studio-tool-group', role: 'group', 'aria-label': 'History' },
      button('Undo', { id: 'image-undo' }, () => settle().then(() => A.studioCommon.run('undo'))),
      button('Redo', { id: 'image-redo' }, () => settle().then(() => A.studioCommon.run('redo')))));
    paintTools();
  }

  function paintTools() {
    const st = state();
    const undo = A.$('#image-undo');
    const redo = A.$('#image-redo');
    if (undo) undo.disabled = !(st && st.canUndo);
    if (redo) redo.disabled = !(st && st.canRedo);
  }

  // ---- the left pane: the picture's layers, History, Commands -------------------------------------------------

  function left(pane, panel) {
    A.clear(panel);
    const st = state();
    if (!st) return panel.append(A.el('p', { class: 'web-empty', text: 'Loading…' }));
    if (pane === 'history') return A.studioCommon.historyRows(panel);
    if (pane === 'commands') return A.studioCommon.commandRows(panel, () => on);
    const im = st.image;
    if (!im) return panel.append(A.el('p', { class: 'web-empty', text: 'No picture open. Use File > New image, open one from the Media strip (Edit), or ask the PM.' }));
    panel.append(A.el('p', { class: 'image-sum', id: 'image-sum', text: `${im.title}, ${im.width}×${im.height}, ${im.layers.length} layer${im.layers.length === 1 ? '' : 's'}. The layers are on the right of the picture.` }));
    const list = A.el('ul', { class: 'image-layers', 'aria-label': 'Layers' });
    for (const l of im.layers.slice().reverse()) {
      list.append(A.el('li', { class: 'image-layer' + (l.id === im.active ? ' active' : '') },
        A.el('span', { class: 'image-layer-name', text: l.name }),
        A.el('span', { class: 'image-layer-id', text: `${l.id}${l.visible ? '' : ' · hidden'}${l.locked ? ' · locked' : ''}` })));
    }
    panel.append(list);
  }

  // What the PM is told the owner has open: one line, "Sketch 1024×768, 2 layers, tool B".
  function selected() {
    const st = state();
    if (!st) return '';
    const key = TOOL_KEYS[tool] ? TOOL_KEYS[tool].split(' ')[0] : tool;
    const im = st.image;
    const what = im ? `${im.title} ${im.width}x${im.height}, ${im.layers.length} layer${im.layers.length === 1 ? '' : 's'}` : 'no picture open';
    return `${what}, tool ${key}`.slice(0, 160);
  }
  // Tells the server when that line has changed (the view is reported when the owner sends a message, but the PM reads the latest).
  function report() {
    const now = selected();
    if (now === lastSelected) return;
    lastSelected = now;
    if (on) A.tabs.reportView();
  }

  // ---- state -----------------------------------------------------------------------------------------------------

  function onState(st) {
    // A tool the PM set (the server's imageTool changed) is taken up here.
    if (serverTool !== null && st.imageTool !== serverTool && st.imageTools.includes(st.imageTool)) tool = st.imageTool;
    serverTool = st.imageTool;
    if (!on) return;
    paintTools();
    emit();
    A.studio.refreshLeft();
    report();
  }

  // Ctrl+Z, Ctrl+Shift+Z and Ctrl+Y undo and redo while Image mode shows and no field has the focus.
  function onKey(e) {
    if (!on || !(e.ctrlKey || e.metaKey) || e.altKey) return;
    if (e.target.closest && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const k = e.key.toLowerCase();
    if (k !== 'z' && k !== 'y') return;
    e.preventDefault();
    settle().then(() => A.studioCommon.run(k === 'y' || e.shiftKey ? 'redo' : 'undo'));
  }

  function init() {
    els.work = A.$('#image-work');
    A.studioCommon.onState(onState);
    A.on('studio.image_op', onImageOp);
    document.addEventListener('keydown', onKey);
    A.on('snapshot', () => { if (on) A.studioCommon.loadState(); });
    tool = A.local.get('studio.image.tool', tool);
  }

  init();
  A.studio.register('image', {
    pageLabel: 'Image',
    enter() {
      on = true;
      els.work.classList.remove('hidden');
      buildTools();
      lastSelected = '';
      A.studioCommon.loadState().then(loadEditor).then(() => { emit(); A.studio.refreshLeft(); report(); }, () => {});
      A.studio.refreshLeft();
    },
    leave() {
      on = false;
      els.work.classList.add('hidden');
      A.clear(A.$('#studio-tools'));
      emit();
    },
    left,
    media: (body) => A.studioCommon.media(body),
    selected,
  });
})(window.A);
