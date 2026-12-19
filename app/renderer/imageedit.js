// Ported from Anvil Studio v0.17.0 (public/imageedit.js, MIT, see server/studio/LICENSE). Kept as close to Studio's file as
// possible, so a later Studio version is easy to pull in. What Anvil changed:
// - window.AnvilStudio is a small stand-in made by studio-image.js (act, toast, railButtons, pickTool, beforeUndo, getState,
//   onState), so the rest reads as in Studio. It is built into #image-work, which studio-image.js puts in the center.
// - The saved options are kept with A.local (Anvil's per-device store), not localStorage directly.
// - A stored edit goes to POST /api/studio/image/commit through the bridge (window.anvil.http), so it works in the desktop app too.
// - Pictures that were CSS or <img> URLs (the layers' thumbnails, the media pictures in the pickers) are data: URLs made by the
//   engine or fetched from the data routes, since Anvil's page may only show data: pictures.
// - The keys work only while Image mode shows and the focus is not in a field (as in Studio). Undo and Redo (Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y) are handled by studio-image.js.
// Image mode's screen: canvas, tools, layers panel, menus and dialogs.
// Your own edits run here first, on the canvas, so they show at once; then they
// go to the backend machine in the background as named, undoable steps, one at a time.
// The PM's edits come the other way, with the state. The pixel work itself is
// imageengine.js, which the server also calls on for the PM's commands.
(() => {
  const A = window.AnvilStudio, E = window.AnvilImage;
  if (!A || !E) return;
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const pane = $("#image-work");
  if (!pane) return;

  const opt = Object.assign(
    { color: "#000000", color2: "#ffffff", size: 12, hardness: 0.9, opacity: 1, tolerance: 32, font: 48 },
    window.A.local.get("studio.imageOpts", {}),
  );
  const saveOpt = () => window.A.local.set("studio.imageOpts", opt);

  pane.innerHTML = `
    <div class="im-menubar" id="im-menus"></div>
    <div class="im-options" id="im-options"></div>
    <div class="im-body">
      <div class="im-rail toolrail" id="im-rail"><div id="im-tools"></div>
        <div class="swatches">
          <label class="sw fg" id="im-sw1" title="Foreground color (click to change)"><input type="color" id="im-c1"></label>
          <label class="sw bg" id="im-sw2" title="Background color (click to change)"><input type="color" id="im-c2"></label>
          <button class="sw-swap" id="im-swap" title="Swap colors (X)">⇄</button>
          <button class="sw-reset" id="im-reset" title="Black and white (D)"><span></span><span></span></button>
        </div></div>
      <div class="im-stage" id="im-stage" tabindex="0">
        <div class="im-board" id="im-board"><canvas id="im-canvas"></canvas></div>
        <canvas class="im-over" id="im-over"></canvas>
        <div class="im-empty hidden" id="im-empty"></div>
        <div class="im-zoom"><button data-z="fit" title="Fit (0)">Fit</button><button data-z="1" title="Actual pixels (1)">1:1</button><span id="im-zoom">100%</span><span id="im-pos" class="hint"></span></div>
      </div>
      <div class="im-side">
        <div class="im-layer-props" id="im-layer-props"></div>
        <div class="im-layers" id="im-layers"></div>
        <div class="im-layer-btns">
          <button data-l="add" title="New layer">＋</button><button data-l="duplicate" title="Duplicate">⧉</button><button data-l="up" title="Move up">▲</button><button data-l="down" title="Move down">▼</button><button data-l="merge_down" title="Merge down">⤓</button><button data-l="delete" title="Delete layer">🗑</button>
        </div>
      </div>
    </div>
    <div class="im-dialog hidden" id="im-dialog"></div>`;

  const stage = $("#im-stage"), board = $("#im-board"), cv = $("#im-canvas"), over = $("#im-over");
  const g = cv.getContext("2d");
  const og = over.getContext("2d");
  let S = null, img = null, docKey = "", busy = false;
  let view = { z: 1, x: 0, y: 0, fitted: false };
  let previewWork = null; // a dialog's live result
  let moveOffset = null; // {id, dx, dy} while dragging a layer
  let drag = null; // current pointer gesture
  let cropBox = null;
  let space = false;
  let lastPos = null;
  let drawN = 0;
  let ghost = null; // the stroke you just drew, kept on top until its pixels show

  // ---------- edits: here first, then the backend machine ----------
  // These commands run on this tab's own copy at once (the same engine ops the
  // server would ask a tab for), then get saved in order in the background.
  const LOCAL = {
    image_draw: ["draw", (a) => `Draw ${a.shapes.length} shape${a.shapes.length === 1 ? "" : "s"}`],
    image_fill: ["fill", (a) => (a.clear ? "Clear" : `Fill ${a.color}`)],
    image_select: ["select", (a) => `Select ${a.kind}${a.mode && a.mode !== "replace" ? ` (${a.mode})` : ""}`],
    image_text: ["text", (a) => `Text "${String(a.text).slice(0, 30)}"`],
    image_adjust: ["adjust", (a) => `Adjust ${a.kind.replace(/_/g, " ")}`],
    image_filter: ["filter", (a) => `Filter ${a.kind}`],
    image_transform: ["transform", (a) => `Transform ${a.kind.replace(/_/g, " ")}`],
  };
  let head = null; // {doc, cv: Map(layer id -> canvas), sel}: what you see while edits are on their way
  let confirmed = null, confirmedRev = -1; // the picture as the PC has it
  const queue = []; // edits waiting to be saved: {label, op, args}
  let pumping = null;
  let selStamp = 0;
  const saving = (on) => pane.classList.toggle("im-saving", on);

  // Plain shape selections stay shapes (crisp outline, nothing to upload), as on the server.
  async function runOp(w, op, a) {
    const simple = op === "select" && (a.mode || "replace") === "replace" && ["rect", "ellipse", "lasso", "all", "none"].includes(a.kind);
    const flip = op === "select" && a.kind === "invert" && w.doc.selection && w.doc.selection.kind !== "mask";
    if (!simple && !flip) return E.run(w, op, a);
    const d = w.doc;
    if (a.kind === "none") d.selection = null;
    else if (a.kind === "all") d.selection = { kind: "rect", x: 0, y: 0, w: d.width, h: d.height };
    else if (a.kind === "invert") d.selection = { ...d.selection, invert: !d.selection.invert };
    else if (a.kind === "lasso") d.selection = { kind: "lasso", points: a.points };
    else d.selection = { kind: a.kind, x: a.x, y: a.y, w: a.w, h: a.h };
    w.sel = undefined; // worked out again from the shape when needed
    return w;
  }
  // A working copy on top of what's on screen, with one op run on it.
  async function workOn(op, args) {
    const base = head || { doc: img, cv: new Map(), sel: undefined };
    const w = new E.Work(base.doc);
    for (const [id, c] of base.cv) w.cv.set(id, E.copy(c));
    if (base.sel !== undefined) w.sel = base.sel && E.copy(base.sel);
    await runOp(w, op, args);
    return w;
  }
  // One at a time, each on top of the last, however fast you go.
  let editing = Promise.resolve();
  function edit(label, op, args) {
    const p = editing.then(() => editNow(label, op, args));
    editing = p.catch(() => {});
    return p;
  }
  async function editNow(label, op, args) {
    if (!img) return;
    let w;
    try {
      w = await workOn(op, args);
    } catch (err) {
      return A.toast(err.message);
    }
    const cv = new Map(head?.cv || []);
    for (const [id, c] of w.cv) cv.set(id, c);
    for (const id of cv.keys()) if (!w.doc.layers.some((l) => l.id === id)) cv.delete(id);
    selStamp += op === "select" ? 1 : 0;
    head = { doc: w.doc, cv, sel: w.sel, selStamp };
    queue.push({ label, op, args });
    pump();
    await show(w.doc);
  }
  // Save waiting edits one by one. Each is redone on the PC's latest copy, so
  // a PM edit that landed meanwhile is kept, not overwritten.
  function pump() {
    if (pumping) return pumping;
    saving(true);
    pumping = (async () => {
      while (queue.length) {
        const job = queue[0];
        let done = false, tries = 0;
        for (; tries < 6 && !done; tries++) {
          let r;
          try {
            if (!confirmed) throw new Error("the picture was closed");
            const w = new E.Work(confirmed);
            await runOp(w, job.op, job.args);
            r = w.finish();
          } catch (err) {
            A.toast(`Couldn't save "${job.label}": ${err.message}`);
            break;
          }
          let res;
          try {
            const http = await window.anvil.http("POST", "/api/studio/image/commit", { label: job.label, doc: r.doc, files: r.files, base: confirmed });
            res = http.error ? { status: 0, j: { error: http.error } } : { status: http.status, j: http.body && typeof http.body === "object" ? http.body : {} };
          } catch (err) {
            res = { status: 0, j: { error: err.message } };
          }
          if (res.status === 200) {
            const im = res.j.image;
            for (const [id, c] of Object.entries(r.canvases || {})) E.seed(id === "__sel" ? im?.selection?.file : im?.layers.find((l) => l.id === id)?.file, c);
            setConfirmed(im, res.j.rev);
            done = true;
          } else if (res.status === 409) setConfirmed(res.j.image, res.j.rev);
          else if (res.status === 0 || res.status >= 500) await new Promise((ok) => setTimeout(ok, 500 * (tries + 1)));
          else {
            A.toast(res.j.error || `Couldn't save "${job.label}".`);
            break;
          }
        }
        // Every try used up (no answer, or the picture changed each time): say so, since the edit leaves the screen.
        if (!done && tries === 6) A.toast(`Couldn't save "${job.label}", so it is gone from the picture. Check the connection and try again.`);
        queue.shift();
      }
      // Everything is saved: show the PC's copy (it looks the same).
      pumping = null;
      head = null;
      saving(false);
      show(confirmed);
    })();
    return pumping;
  }
  function setConfirmed(im, rev) {
    confirmed = im || null;
    if (typeof rev === "number") confirmedRev = rev;
  }
  const idle = async () => {
    await editing;
    while (pumping) await pumping;
  };
  A.beforeUndo?.(idle);

  async function run(name, input, quiet) {
    if (LOCAL[name] && img) {
      const [op, label] = LOCAL[name];
      return edit(label(input), op, input);
    }
    if (busy && !quiet) return A.toast("Still working on the last edit…");
    busy = true;
    stage.classList.add("busy");
    try {
      await idle(); // structure changes wait for your strokes to be saved first
      return await A.act(name, input);
    } finally {
      busy = false;
      stage.classList.remove("busy");
    }
  }
  const tool = () => (S?.mode === "image" ? S.tool : null);

  // ---------- drawing the picture ----------
  async function redraw() {
    if (!img) return;
    if (cv.width !== img.width || cv.height !== img.height) {
      cv.width = img.width;
      cv.height = img.height;
    }
    const override = moveOffset
      ? (l) => (l.id === moveOffset.id ? { x: l.x + moveOffset.dx, y: l.y + moveOffset.dy } : null)
      : null;
    const n = ++drawN;
    const c = await E.composite(previewWork?.doc || img, { work: previewWork || head, override });
    if (n !== drawN) return; // a newer picture is on its way
    g.clearRect(0, 0, cv.width, cv.height);
    g.drawImage(c, 0, 0);
    drawOverlay();
  }
  function applyView() {
    board.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.z})`;
    board.classList.toggle("pixelated", view.z >= 2);
    $("#im-zoom").textContent = `${Math.round(view.z * 100)}%`;
    drawOverlay();
  }
  function fit() {
    if (!img) return;
    const r = stage.getBoundingClientRect();
    if (r.width < 60 || r.height < 80) return; // hidden: fit again when shown
    const z = Math.min((r.width - 40) / img.width, (r.height - 60) / img.height, 1) || 1;
    view = { z, x: (r.width - img.width * z) / 2, y: (r.height - img.height * z) / 2, fitted: true };
    applyView();
  }
  function zoomAt(z, sx, sy) {
    z = clamp(z, 0.02, 32);
    const ix = (sx - view.x) / view.z, iy = (sy - view.y) / view.z;
    view = { z, x: sx - ix * z, y: sy - iy * z, fitted: false };
    applyView();
  }
  const toImage = (e) => {
    const r = stage.getBoundingClientRect();
    return { x: (e.clientX - r.left - view.x) / view.z, y: (e.clientY - r.top - view.y) / view.z, sx: e.clientX - r.left, sy: e.clientY - r.top };
  };
  const toScreen = (x, y) => [x * view.z + view.x, y * view.z + view.y];

  // ---------- the overlay: selection, crop box, brush ring, stroke preview ----------
  let selEdge = { key: "", canvas: null };
  // A mask made here and not saved yet has no file: use this tab's own canvas.
  const selKey = (sel) => (String(sel.file).startsWith("new:") ? `local${head?.selStamp}` : sel.file + (sel.invert ? "i" : ""));
  async function maskEdges(sel) {
    const key = selKey(sel);
    if (selEdge.key === key) return selEdge.canvas;
    const m = String(sel.file).startsWith("new:") ? head?.sel || null : await E.selectionCanvas(img);
    if (!m) return null;
    const w = m.width, h = m.height;
    const d = m.getContext("2d").getImageData(0, 0, w, h).data;
    const out = E.canvas(w, h);
    const og2 = out.getContext("2d");
    const id = og2.createImageData(w, h);
    const on = (x, y) => x >= 0 && y >= 0 && x < w && y < h && d[(y * w + x) * 4 + 3] > 127;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        if (!on(x, y)) continue;
        if (on(x - 1, y) && on(x + 1, y) && on(x, y - 1) && on(x, y + 1)) continue;
        const i = (y * w + x) * 4;
        const dark = ((x + y) >> 2) & 1;
        id.data[i] = id.data[i + 1] = id.data[i + 2] = dark ? 0 : 255;
        id.data[i + 3] = 255;
      }
    og2.putImageData(id, 0, 0);
    selEdge = { key, canvas: out };
    redraw();
    return out;
  }
  let ants = 0;
  function drawOverlay() {
    const r = stage.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    if (over.width !== Math.round(r.width * dpr) || over.height !== Math.round(r.height * dpr)) {
      over.width = Math.round(r.width * dpr);
      over.height = Math.round(r.height * dpr);
    }
    og.setTransform(dpr, 0, 0, dpr, 0, 0);
    og.clearRect(0, 0, r.width, r.height);
    if (!img) return;
    const [x0, y0] = toScreen(0, 0);
    og.strokeStyle = "rgba(255,255,255,0.25)";
    og.strokeRect(x0 - 0.5, y0 - 0.5, img.width * view.z + 1, img.height * view.z + 1);
    const antsPath = (path) => {
      og.save();
      og.setTransform(dpr * view.z, 0, 0, dpr * view.z, dpr * view.x, dpr * view.y);
      og.lineWidth = 1 / view.z;
      og.strokeStyle = "#000";
      og.setLineDash([4 / view.z, 4 / view.z]);
      og.lineDashOffset = -ants / view.z;
      og.stroke(path);
      og.strokeStyle = "#fff";
      og.lineDashOffset = (4 - ants) / view.z;
      og.stroke(path);
      og.restore();
    };
    const sel = img.selection;
    if (sel && !previewWork) {
      if (sel.kind === "mask") {
        if (selEdge.key === selKey(sel)) {
          og.save();
          og.imageSmoothingEnabled = false;
          og.drawImage(selEdge.canvas, x0, y0, img.width * view.z, img.height * view.z);
          og.restore();
        } else maskEdges(sel);
      } else {
        antsPath(E.shapePath(sel));
        if (sel.invert) antsPath(new Path2D(`M0 0H${img.width}V${img.height}H0Z`));
      }
    }
    if (ghost?.preview && ghost !== drag) ghost.preview(og, antsPath);
    if (drag?.preview) drag.preview(og, antsPath);
    if (cropBox) {
      const [a, b] = toScreen(cropBox.x, cropBox.y);
      const w = cropBox.w * view.z, h = cropBox.h * view.z;
      og.fillStyle = "rgba(0,0,0,0.5)";
      og.beginPath();
      og.rect(x0, y0, img.width * view.z, img.height * view.z);
      og.rect(a, b, w, h);
      og.fill("evenodd");
      og.strokeStyle = "#fff";
      og.setLineDash([]);
      og.strokeRect(a + 0.5, b + 0.5, w, h);
      og.fillStyle = "#fff";
      og.font = "12px system-ui";
      og.fillText(`${Math.round(cropBox.w)}×${Math.round(cropBox.h)}  Enter to crop`, a + 4, b - 6 > 12 ? b - 6 : b + 16);
    }
    const t = tool();
    if (lastPos && (t === "brush" || t === "eraser" || t === "pencil")) {
      og.strokeStyle = "rgba(255,255,255,0.8)";
      og.setLineDash([]);
      og.beginPath();
      og.arc(lastPos.sx, lastPos.sy, Math.max(1, (opt.size * view.z) / 2), 0, Math.PI * 2);
      og.stroke();
      og.strokeStyle = "rgba(0,0,0,0.6)";
      og.beginPath();
      og.arc(lastPos.sx, lastPos.sy, Math.max(1, (opt.size * view.z) / 2) + 1, 0, Math.PI * 2);
      og.stroke();
    }
  }
  setInterval(() => {
    if (!img || S?.mode !== "image" || pane.classList.contains("hidden")) return;
    if (img.selection || drag?.preview) {
      ants = (ants + 1) % 8;
      drawOverlay();
    }
  }, 120);

  // ---------- tool options bar ----------
  function renderOptions() {
    const t = tool();
    const sizeTools = ["brush", "eraser"];
    const NAMES = { move: "Move", brush: "Brush", pencil: "Pencil", eraser: "Eraser", fill: "Paint bucket", rect_select: "Rectangle select", ellipse_select: "Ellipse select", lasso: "Lasso", wand: "Magic wand", crop: "Crop", text: "Text", eyedropper: "Color picker", hand: "Hand" };
    const parts = [`<span class="im-tname">${NAMES[t] || ""}</span>`];
    if (sizeTools.includes(t) || t === "pencil") parts.push(`<label>Size <input type="range" min="1" max="400" value="${opt.size}" data-o="size"><b>${opt.size}</b></label>`);
    if (sizeTools.includes(t)) parts.push(`<label>Hardness <input type="range" min="0" max="1" step="0.05" value="${opt.hardness}" data-o="hardness"><b>${Math.round(opt.hardness * 100)}%</b></label>`);
    if (sizeTools.includes(t) || t === "pencil") parts.push(`<label>Opacity <input type="range" min="0.05" max="1" step="0.05" value="${opt.opacity}" data-o="opacity"><b>${Math.round(opt.opacity * 100)}%</b></label>`);
    if (t === "pencil") parts.push(`<span class="hint">Hard pixel edges, no smoothing.</span>`);
    if (t === "hand") parts.push(`<span class="hint">Drag to pan. Hold Space with any tool. Wheel zooms.</span>`);
    if (t === "fill" || t === "wand") parts.push(`<label>Tolerance <input type="range" min="0" max="255" value="${opt.tolerance}" data-o="tolerance"><b>${opt.tolerance}</b></label>`);
    if (["rect_select", "ellipse_select", "lasso", "wand"].includes(t)) parts.push(`<span class="hint">Shift adds, Alt takes away. Ctrl+D clears.</span>`);
    if (t === "text") parts.push(`<label>Size <input type="number" min="4" max="1000" value="${opt.font}" data-o="font"></label><span class="hint">Click where the text goes.</span>`);
    if (t === "crop") parts.push(cropBox ? `<button id="im-crop-go" class="btn">Crop</button><button id="im-crop-x" class="btn">Cancel</button>` : `<span class="hint">Drag the area to keep.</span>`);
    if (t === "move") parts.push(`<span class="hint">Drag to move the active layer. Arrow keys nudge it.</span>`);
    if (t === "eyedropper") parts.push(`<span class="hint">Click to pick a color. Alt picks the second one.</span>`);
    $("#im-options").innerHTML = parts.join("");
  }
  // ---------- the tool rail and color swatches ----------
  let railKey = "";
  function renderRail() {
    const key = S?.mode === "image" ? `${S.tools.join()}|${S.tool}` : "";
    if (key === railKey || !A.railButtons) return;
    railKey = key;
    $("#im-tools").innerHTML = key ? A.railButtons("image", S.tools, S.tool) : "";
  }
  function paintSwatches() {
    $("#im-sw1").style.background = opt.color;
    $("#im-sw2").style.background = opt.color2;
    $("#im-c1").value = opt.color;
    $("#im-c2").value = opt.color2;
  }
  paintSwatches();
  $("#im-rail").addEventListener("click", (e) => {
    const t = e.target.closest("[data-tool]")?.dataset.tool;
    if (t) return A.pickTool ? A.pickTool(t) : A.act("set_tool", { tool: t });
    if (e.target.closest("#im-swap")) swapColors();
    if (e.target.closest("#im-reset")) resetColors();
  });
  $("#im-rail").addEventListener("input", (e) => {
    if (e.target.id === "im-c1") opt.color = e.target.value;
    if (e.target.id === "im-c2") opt.color2 = e.target.value;
    saveOpt();
    paintSwatches();
  });
  $("#im-options").addEventListener("input", (e) => {
    const k = e.target.dataset.o;
    if (k) {
      opt[k] = Number(e.target.value);
      const b = e.target.nextElementSibling;
      if (b?.tagName === "B") b.textContent = k === "hardness" || k === "opacity" ? `${Math.round(opt[k] * 100)}%` : opt[k];
    }
    saveOpt();
    drawOverlay();
  });
  $("#im-options").addEventListener("click", (e) => {
    if (e.target.id === "im-crop-go") applyCrop();
    if (e.target.id === "im-crop-x") (cropBox = null), renderOptions(), drawOverlay();
  });
  function swapColors() {
    [opt.color, opt.color2] = [opt.color2, opt.color];
    saveOpt();
    paintSwatches();
  }
  function resetColors() {
    opt.color = "#000000";
    opt.color2 = "#ffffff";
    saveOpt();
    paintSwatches();
  }
  function applyCrop() {
    if (!cropBox || cropBox.w < 1 || cropBox.h < 1) return;
    const b = cropBox;
    cropBox = null;
    renderOptions();
    run("image_transform", { kind: "crop", x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h) });
  }

  // ---------- layers panel ----------
  function renderLayers() {
    if (!img) {
      $("#im-layers").innerHTML = "";
      $("#im-layer-props").innerHTML = "";
      return;
    }
    $("#im-layers").innerHTML = img.layers
      .slice()
      .reverse()
      .map(
        (l) => `<div class="im-layer ${l.id === img.active ? "on" : ""}" data-id="${l.id}">
          <button class="eye" data-eye="${l.id}" title="${l.visible ? "Hide" : "Show"}">${l.visible ? "👁" : "◌"}</button>
          <div class="th" ${l.file ? `data-file="${l.file}"` : ""}></div>
          <div class="nm" title="Double-click to rename">${esc(l.name)}<span class="hint"> ${l.id}</span></div>
          <button class="lk ${l.locked ? "on" : ""}" data-lock="${l.id}" title="${l.locked ? "Unlock" : "Lock"}">${l.locked ? "🔒" : "🔓"}</button>
        </div>`,
      )
      .join("");
    const a = img.layers.find((l) => l.id === img.active);
    $("#im-layer-props").innerHTML = a
      ? `<label>Opacity <input type="range" id="im-lop" min="0" max="100" value="${Math.round(a.opacity * 100)}"><b>${Math.round(a.opacity * 100)}%</b></label>
         <label>Blend <select id="im-lblend">${["normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity"].map((b) => `<option ${b === a.blend ? "selected" : ""}>${b}</option>`).join("")}</select></label>`
      : "";
    paintThumbs($("#im-layers"));
  }
  // The layers' thumbnails: a small data: picture from the engine, set when it has been made.
  function paintThumbs(root) {
    for (const th of root.querySelectorAll(".th[data-file]")) {
      const file = th.dataset.file;
      E.thumb(file).then((u) => { if (th.isConnected && th.dataset.file === file) th.style.backgroundImage = `url('${u}')`; }, () => {});
    }
  }
  $("#im-layers").addEventListener("click", (e) => {
    const eye = e.target.dataset.eye, lock = e.target.dataset.lock;
    const L = (id) => img.layers.find((l) => l.id === id);
    if (eye) return run("image_layer", { action: "update", layer: eye, visible: !L(eye).visible });
    if (lock) return run("image_layer", { action: "update", layer: lock, locked: !L(lock).locked });
    const row = e.target.closest(".im-layer");
    if (row && row.dataset.id !== img.active) run("image_layer", { action: "select", layer: row.dataset.id });
  });
  $("#im-layers").addEventListener("dblclick", (e) => {
    const row = e.target.closest(".im-layer");
    if (!row) return;
    const l = img.layers.find((x) => x.id === row.dataset.id);
    askText("Layer name", "Name", l.name).then((name) => {
      if (name?.trim() && name !== l.name) run("image_layer", { action: "update", layer: l.id, name: name.trim() });
    });
  });
  $("#im-layer-props").addEventListener("input", (e) => {
    if (e.target.id === "im-lop") e.target.nextElementSibling.textContent = `${e.target.value}%`;
  });
  $("#im-layer-props").addEventListener("change", (e) => {
    if (e.target.id === "im-lop") run("image_layer", { action: "update", opacity: Number(e.target.value) / 100 });
    if (e.target.id === "im-lblend") run("image_layer", { action: "update", blend: e.target.value });
  });
  $(".im-layer-btns", pane).addEventListener("click", (e) => {
    const k = e.target.dataset.l;
    if (!k || !img) return;
    if (k === "up" || k === "down") return run("image_layer", { action: "move", direction: k });
    if (k === "delete") return window.A.confirm("Delete this layer?", "Undo brings it back.", "Delete").then((ok) => ok && run("image_layer", { action: k }));
    run("image_layer", { action: k });
  });

  // A small dialog asking for one piece of text (the desktop app's page has no prompt()). Resolves the text, or null on Cancel.
  function askText(title, label, initial, multiline) {
    return new Promise((resolve) => {
      let done = false;
      const field = multiline ? document.createElement("textarea") : document.createElement("input");
      field.className = "input";
      field.value = initial || "";
      field.id = "im-ask-text";
      if (multiline) field.rows = 4;
      const finish = (v) => {
        if (done) return;
        done = true;
        resolve(v);
        m.close();
      };
      const ok = window.A.el("button", { class: "btn primary", type: "button", id: "im-ask-ok", onclick: () => finish(field.value) }, "OK");
      const cancel = window.A.el("button", { class: "btn", type: "button", onclick: () => finish(null) }, "Cancel");
      field.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && (!multiline || e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          finish(field.value);
        }
      });
      const body = window.A.el("div", { class: "modal-body" }, window.A.field(label, field), window.A.el("div", { class: "modal-actions" }, cancel, ok));
      const m = window.A.modal({ title, body, onClose: () => { if (!done) { done = true; resolve(null); } } });
    });
  }

  // ---------- menus ----------
  const MENUS = {
    File: [
      ["New image…", () => dialog("New image", [["width", "Width", 1, 8192, 1, 1920], ["height", "Height", 1, 8192, 1, 1080], ["background", "Background", "color", "#ffffff"]], (v) => run("image_new", { width: v.width, height: v.height, background: v.transparent ? "transparent" : v.background }), { extra: [["transparent", "Transparent", "check", false]] })],
      ["Open from the media pane…", () => pickAsset("Open", (id) => run("image_open", { source: id }))],
      ["Add a picture as a layer…", () => pickAsset("Add as layer", (id) => run("image_open", { source: id, as_layer: true }))],
      "-",
      ["Export PNG to media", () => run("image_export", { format: "png" })],
      ["Export JPEG to media", () => run("image_export", { format: "jpeg" })],
      ["Export WebP to media", () => run("image_export", { format: "webp" })],
      "-",
      ["Close image", () => run("image_close")],
    ],
    Edit: [
      ["Undo  Ctrl+Z", () => idle().then(() => A.act("undo"))],
      ["Redo  Ctrl+Shift+Z", () => idle().then(() => A.act("redo"))],
      "-",
      ["Fill selection with color", () => run("image_fill", { color: opt.color })],
      ["Clear selection  Del", () => run("image_fill", { clear: true })],
    ],
    Image: [
      ["Resize…", () => dialog("Resize image", [["width", "Width", 1, 8192, 1, img.width], ["height", "Height", 1, 8192, 1, img.height]], (v) => run("image_transform", { kind: "resize", width: v.width, height: v.height }), { keepRatio: [img.width, img.height] })],
      ["Canvas size…", () => dialog("Canvas size", [["width", "Width", 1, 8192, 1, img.width], ["height", "Height", 1, 8192, 1, img.height], ["anchor", "Anchor", "select", "center", ["center", "top-left", "top", "top-right", "left", "right", "bottom-left", "bottom", "bottom-right"]]], (v) => run("image_transform", { kind: "canvas_size", ...v }))],
      ["Crop to selection", () => run("image_transform", { kind: "crop" })],
      "-",
      ["Rotate 90° clockwise", () => run("image_transform", { kind: "rotate", degrees: 90 })],
      ["Rotate 90° counter-clockwise", () => run("image_transform", { kind: "rotate", degrees: 270 })],
      ["Rotate 180°", () => run("image_transform", { kind: "rotate", degrees: 180 })],
      ["Flip horizontal", () => run("image_transform", { kind: "flip", direction: "horizontal" })],
      ["Flip vertical", () => run("image_transform", { kind: "flip", direction: "vertical" })],
      "-",
      ["Flatten", () => run("image_layer", { action: "flatten" })],
    ],
    Layer: [
      ["New layer", () => run("image_layer", { action: "add" })],
      ["Duplicate", () => run("image_layer", { action: "duplicate" })],
      ["Merge down", () => run("image_layer", { action: "merge_down" })],
      ["Delete", () => run("image_layer", { action: "delete" })],
      "-",
      ["Scale layer…", () => dialog("Scale layer", [["scale", "Scale %", 1, 1000, 1, 100]], (v) => run("image_transform", { kind: "layer_scale", scale: v.scale / 100 }), { preview: (v) => ["transform", { kind: "layer_scale", scale: v.scale / 100 }] })],
      ["Rotate layer…", () => dialog("Rotate layer", [["degrees", "Degrees", -180, 180, 1, 15]], (v) => run("image_transform", { kind: "layer_rotate", degrees: v.degrees }), { preview: (v) => ["transform", { kind: "layer_rotate", degrees: v.degrees }] })],
      ["Flip layer horizontal", () => run("image_transform", { kind: "layer_flip", direction: "horizontal" })],
      ["Flip layer vertical", () => run("image_transform", { kind: "layer_flip", direction: "vertical" })],
    ],
    Select: [
      ["All  Ctrl+A", () => run("image_select", { kind: "all" })],
      ["None  Ctrl+D", () => run("image_select", { kind: "none" })],
      ["Invert  Ctrl+Shift+I", () => run("image_select", { kind: "invert" })],
      ["Layer's pixels", () => run("image_select", { kind: "layer_alpha" })],
    ],
    Adjust: [
      ["Brightness / Contrast…", () => adj("Brightness / Contrast", "brightness_contrast", [["brightness", "Brightness", -100, 100, 1, 0], ["contrast", "Contrast", -100, 100, 1, 0]])],
      ["Hue / Saturation…", () => adj("Hue / Saturation", "hue_saturation", [["hue", "Hue", -180, 180, 1, 0], ["saturation", "Saturation", -100, 100, 1, 0], ["lightness", "Lightness", -100, 100, 1, 0]])],
      ["Levels…", () => adj("Levels", "levels", [["black", "Black", 0, 254, 1, 0], ["gamma", "Gamma", 0.1, 5, 0.05, 1], ["white", "White", 1, 255, 1, 255]])],
      ["Curves…", () => curvesDialog()],
      ["Color balance…", () => adj("Color balance", "color_balance", [["red", "Red", -100, 100, 1, 0], ["green", "Green", -100, 100, 1, 0], ["blue", "Blue", -100, 100, 1, 0]])],
      ["Vibrance…", () => adj("Vibrance", "vibrance", [["amount", "Amount", -100, 100, 1, 30]])],
      ["Threshold…", () => adj("Threshold", "threshold", [["level", "Level", 0, 255, 1, 128]])],
      ["Posterize…", () => adj("Posterize", "posterize", [["level", "Levels", 2, 32, 1, 4]])],
      "-",
      ["Invert colors", () => run("image_adjust", { kind: "invert" })],
      ["Grayscale", () => run("image_adjust", { kind: "grayscale" })],
      ["Sepia", () => run("image_adjust", { kind: "sepia" })],
    ],
    Filter: [
      ["Blur…", () => flt("Blur", "blur", [["radius", "Radius px", 0.5, 100, 0.5, 4]])],
      ["Sharpen…", () => flt("Sharpen", "sharpen", [["amount", "Amount", 0, 5, 0.1, 1], ["radius", "Radius px", 0.5, 10, 0.5, 1.5]])],
      ["Noise…", () => flt("Noise", "noise", [["amount", "Amount", 0, 100, 1, 20]])],
      ["Pixelate…", () => flt("Pixelate", "pixelate", [["size", "Block px", 2, 200, 1, 8]])],
      ["Find edges", () => run("image_filter", { kind: "edges" })],
      ["Emboss", () => run("image_filter", { kind: "emboss" })],
    ],
  };
  const NEEDS_IMAGE = new Set(["Image", "Layer", "Select", "Adjust", "Filter"]);
  $("#im-menus").innerHTML = Object.keys(MENUS)
    .map(
      (m) => `<div class="im-menu"><button data-menu="${m}">${m}</button><div class="im-drop">${MENUS[m]
        .map((it, i) => (it === "-" ? `<hr>` : `<button data-item="${m}:${i}">${esc(it[0])}</button>`))
        .join("")}</div></div>`,
    )
    .join("");
  // An open menu's dropdown goes under its button and stays on the screen: moved left at the right edge, scrolled when too tall.
  function placeMenu() {
    const menu = $("#im-menus .im-menu.open");
    if (!menu) return;
    const drop = menu.querySelector(".im-drop"), b = menu.getBoundingClientRect();
    drop.style.top = `${b.bottom}px`;
    drop.style.maxHeight = `${Math.max(120, window.innerHeight - b.bottom - 8)}px`;
    drop.style.left = `${Math.max(8, Math.min(b.left, window.innerWidth - drop.offsetWidth - 8))}px`;
  }
  window.addEventListener("resize", placeMenu);
  $("#im-menus").addEventListener("scroll", placeMenu);
  $("#im-menus").addEventListener("click", (e) => {
    const m = e.target.dataset.menu;
    if (m) {
      const wasOpen = e.target.parentElement.classList.contains("open");
      document.querySelectorAll(".im-menu.open").forEach((x) => x.classList.remove("open"));
      if (!wasOpen) e.target.parentElement.classList.add("open");
      placeMenu();
      return;
    }
    const it = e.target.dataset.item;
    if (!it) return;
    document.querySelectorAll(".im-menu.open").forEach((x) => x.classList.remove("open"));
    const [menu, i] = it.split(":");
    const label = MENUS[menu][i][0];
    if ((NEEDS_IMAGE.has(menu) || /Export|Close|Add a picture|selection/.test(label)) && !img) return A.toast("Open or make an image first.");
    MENUS[menu][i][1]();
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".im-menu")) document.querySelectorAll(".im-menu.open").forEach((x) => x.classList.remove("open"));
  });

  // ---------- dialogs (with live preview) ----------
  function dialog(title, fields, ok, { preview, extra = [], keepRatio } = {}) {
    const all = [...fields, ...extra];
    const d = $("#im-dialog");
    d.innerHTML = `<div class="im-dlg"><h3>${esc(title)}</h3>${all
      .map(([k, label, a, b, step, v]) => {
        if (a === "color") return `<label>${label}<input type="color" data-k="${k}" value="${b}"></label>`;
        if (a === "check") return `<label class="chk"><input type="checkbox" data-k="${k}" ${b ? "checked" : ""}> ${label}</label>`;
        if (a === "select") return `<label>${label}<select data-k="${k}">${step.map((c) => `<option ${c === b ? "selected" : ""}>${c}</option>`).join("")}</select></label>`;
        return `<label>${label}<input type="range" data-k="${k}" min="${a}" max="${b}" step="${step}" value="${v}"><input type="number" data-n="${k}" min="${a}" max="${b}" step="${step}" value="${v}"></label>`;
      })
      .join("")}${keepRatio ? `<label class="chk"><input type="checkbox" id="im-ratio" checked> Keep the shape</label>` : ""}${preview ? `<label class="chk"><input type="checkbox" id="im-prev" checked> Preview</label>` : ""}<div class="row"><button class="btn" data-dlg="cancel">Cancel</button><button class="btn primary" data-dlg="ok">OK</button></div></div>`;
    d.classList.remove("hidden");
    const values = () => {
      const v = {};
      d.querySelectorAll("[data-k]").forEach((el) => (v[el.dataset.k] = el.type === "checkbox" ? el.checked : el.type === "range" ? Number(el.value) : el.value));
      return v;
    };
    let pending = 0;
    const doPreview = async () => {
      if (!preview) return;
      const n = ++pending;
      if (!$("#im-prev")?.checked) {
        previewWork = null;
        return redraw();
      }
      try {
        const [op, args] = preview(values());
        const w = await workOn(op, args);
        if (n !== pending) return;
        previewWork = w;
        redraw();
      } catch (err) {
        A.toast(err.message);
      }
    };
    let t;
    d.oninput = (e) => {
      const k = e.target.dataset.k || e.target.dataset.n;
      if (e.target.dataset.n) d.querySelector(`[data-k="${k}"]`).value = e.target.value;
      else if (e.target.type === "range") d.querySelector(`[data-n="${k}"]`).value = e.target.value;
      if (keepRatio && $("#im-ratio")?.checked && (k === "width" || k === "height")) {
        const [W, H] = keepRatio, v = Number(e.target.value);
        const other = k === "width" ? "height" : "width";
        const ov = Math.round(k === "width" ? (v * H) / W : (v * W) / H);
        d.querySelector(`[data-k="${other}"]`).value = ov;
        d.querySelector(`[data-n="${other}"]`).value = ov;
      }
      clearTimeout(t);
      t = setTimeout(doPreview, 60);
    };
    const close = () => {
      d.classList.add("hidden");
      d.innerHTML = "";
      previewWork = null;
      redraw();
    };
    d.onclick = (e) => {
      const b = e.target.dataset.dlg;
      if (b === "cancel") close();
      if (b === "ok") {
        const v = values();
        close();
        ok(v);
      }
    };
    d.onkeydown = (e) => {
      if (e.key === "Escape") close();
      if (e.key === "Enter") d.querySelector('[data-dlg="ok"]').click();
    };
    doPreview();
    d.querySelector("input, select")?.focus();
  }
  const adj = (title, kind, fields) => dialog(title, fields, (v) => run("image_adjust", { kind, ...v }), { preview: (v) => ["adjust", { kind, ...v }] });
  const flt = (title, kind, fields) => dialog(title, fields, (v) => run("image_filter", { kind, ...v }), { preview: (v) => ["filter", { kind, ...v }] });

  // Curves: drag points on a small graph. Click adds a point, double-click removes it.
  function curvesDialog() {
    let pts = [[0, 0], [255, 255]];
    const d = $("#im-dialog");
    d.innerHTML = `<div class="im-dlg"><h3>Curves</h3><canvas id="im-curve" width="256" height="256"></canvas><p class="hint">Drag the line. Click adds a point, double-click removes one.</p><div class="row"><button class="btn" data-dlg="reset">Reset</button><button class="btn" data-dlg="cancel">Cancel</button><button class="btn primary" data-dlg="ok">OK</button></div></div>`;
    d.classList.remove("hidden");
    const c = $("#im-curve"), cg = c.getContext("2d");
    const pos = (e) => {
      const r = c.getBoundingClientRect();
      return [clamp(Math.round(((e.clientX - r.left) / r.width) * 255), 0, 255), clamp(Math.round(255 - ((e.clientY - r.top) / r.height) * 255), 0, 255)];
    };
    const draw = () => {
      cg.fillStyle = "#16161a";
      cg.fillRect(0, 0, 256, 256);
      cg.strokeStyle = "#333";
      for (let i = 64; i < 256; i += 64) cg.strokeRect(i, -1, 0, 258), cg.strokeRect(-1, i, 258, 0);
      const lut = E.curveLut(pts);
      cg.strokeStyle = "#ff7a1a";
      cg.beginPath();
      for (let x = 0; x < 256; x++) x ? cg.lineTo(x, 255 - lut[x]) : cg.moveTo(x, 255 - lut[x]);
      cg.stroke();
      cg.fillStyle = "#fff";
      for (const [x, y] of pts) cg.fillRect(x - 3, 252 - y, 6, 6);
    };
    let t, held = -1, pending = 0;
    const preview = () => {
      clearTimeout(t);
      t = setTimeout(async () => {
        const n = ++pending;
        const w = await workOn("adjust", { kind: "curves", points: pts }).catch((e) => A.toast(e.message));
        if (w && n === pending) (previewWork = w), redraw();
      }, 60);
    };
    c.onpointerdown = (e) => {
      const [x, y] = pos(e);
      held = pts.findIndex((p) => Math.abs(p[0] - x) < 8 && Math.abs(p[1] - y) < 12);
      if (held < 0) {
        pts.push([x, y]);
        pts.sort((a, b) => a[0] - b[0]);
        held = pts.findIndex((p) => p[0] === x && p[1] === y);
      }
      c.setPointerCapture(e.pointerId);
      draw();
      preview();
    };
    c.onpointermove = (e) => {
      if (held < 0) return;
      const [x, y] = pos(e);
      const lo = held ? pts[held - 1][0] + 1 : 0, hi = held < pts.length - 1 ? pts[held + 1][0] - 1 : 255;
      pts[held] = [held === 0 ? 0 : held === pts.length - 1 ? 255 : clamp(x, lo, hi), y];
      draw();
      preview();
    };
    c.onpointerup = () => (held = -1);
    c.ondblclick = (e) => {
      const [x, y] = pos(e);
      const i = pts.findIndex((p) => Math.abs(p[0] - x) < 8 && Math.abs(p[1] - y) < 12);
      if (i > 0 && i < pts.length - 1) pts.splice(i, 1), draw(), preview();
    };
    const close = () => {
      d.classList.add("hidden");
      d.innerHTML = "";
      previewWork = null;
      redraw();
    };
    d.onclick = (e) => {
      const b = e.target.dataset.dlg;
      if (b === "reset") (pts = [[0, 0], [255, 255]]), draw(), preview();
      if (b === "cancel") close();
      if (b === "ok") {
        const p = pts.map((q) => [...q]);
        close();
        run("image_adjust", { kind: "curves", points: p });
      }
    };
    d.oninput = null;
    draw();
  }

  // The pictures in the pickers: an uploaded picture's data: URL from the server, made smaller here (links have none to show).
  function paintAssetThumbs(root) {
    for (const el of root.querySelectorAll("[data-th]")) {
      const url = el.dataset.th;
      if (A.assetThumb) A.assetThumb(url).then((u) => { if (u && el.isConnected) el.style.backgroundImage = `url('${u}')`; }, () => {});
    }
  }

  function pickAsset(verb, done) {
    const list = (S?.assets || []).filter((a) => a.type === "image");
    if (!list.length) return A.toast("No pictures in the media pane yet. Upload one there first.");
    const d = $("#im-dialog");
    d.innerHTML = `<div class="im-dlg wide"><h3>${esc(verb)}: pick a picture</h3><div class="im-picks">${list
      .map((a) => `<button data-pick="${a.id}" title="${esc(a.name)}"><span data-th="${esc(a.url)}"></span>${esc(a.name)}</button>`)
      .join("")}</div><div class="row"><button class="btn" data-dlg="cancel">Cancel</button></div></div>`;
    paintAssetThumbs(d);
    d.classList.remove("hidden");
    d.oninput = null;
    d.onkeydown = (e) => e.key === "Escape" && d.classList.add("hidden");
    d.onclick = (e) => {
      const id = e.target.closest("[data-pick]")?.dataset.pick;
      if (e.target.dataset.dlg === "cancel" || id) d.classList.add("hidden");
      if (id) done(id);
    };
  }

  // ---------- pointer tools ----------
  const SELECT_TOOLS = { rect_select: "rect", ellipse_select: "ellipse", lasso: "lasso" };
  const selMode = (e) => (e.shiftKey ? "add" : e.altKey ? "subtract" : "replace");

  stage.addEventListener("pointerdown", async (e) => {
    if (!img || e.button === 2) return;
    stage.focus();
    const p = toImage(e);
    const t = space || e.button === 1 ? "hand" : tool();
    stage.setPointerCapture(e.pointerId);
    if (t === "hand") {
      drag = { kind: "pan", sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y };
      return;
    }
    if (busy) return;
    if (t === "brush" || t === "eraser" || t === "pencil") {
      const layer = img.layers.find((l) => l.id === img.active);
      if (!layer) return A.toast("Add a layer first.");
      if (layer.locked) return A.toast(`Layer "${layer.name}" is locked.`);
      // The line shows on top as you draw, and stays until its pixels are on the canvas.
      const d = { kind: "stroke", erase: t === "eraser", hard: t === "pencil", points: [[p.x, p.y]], size: opt.size, color: opt.color, opacity: opt.opacity };
      d.preview = (o) => {
        o.save();
        o.lineCap = o.lineJoin = d.hard ? "miter" : "round";
        if (d.hard) o.lineCap = "square";
        o.lineWidth = Math.max(1, d.size * view.z);
        o.globalAlpha = d.erase ? 0.5 : d.opacity;
        o.strokeStyle = d.erase ? "#888" : d.color;
        o.beginPath();
        d.points.forEach(([x, y], i) => {
          const [a, b] = toScreen(x, y);
          i ? o.lineTo(a, b) : o.moveTo(a, b);
        });
        if (d.points.length === 1) o.lineTo(...toScreen(d.points[0][0] + 0.01, d.points[0][1]));
        o.stroke();
        o.restore();
      };
      drag = d;
    } else if (SELECT_TOOLS[t] || t === "crop") {
      drag = { kind: t, x0: p.x, y0: p.y, x1: p.x, y1: p.y, mode: selMode(e), points: [[p.x, p.y]] };
      if (t === "crop") cropBox = null;
      drag.preview = (o, antsPath) => {
        if (t === "crop") return;
        const box = rectOf(drag);
        antsPath(t === "lasso" ? E.shapePath({ kind: "lasso", points: drag.points }) : E.shapePath({ kind: SELECT_TOOLS[t], ...box }));
      };
    } else if (t === "move") {
      const layer = img.layers.find((l) => l.id === img.active);
      if (!layer?.file && !head?.cv.has(layer?.id)) return A.toast("The active layer is empty.");
      if (layer.locked) return A.toast(`Layer "${layer.name}" is locked.`);
      drag = { kind: "move", x0: p.x, y0: p.y };
      moveOffset = { id: layer.id, dx: 0, dy: 0 };
    } else if (t === "fill") run("image_fill", { color: opt.color, x: Math.floor(p.x), y: Math.floor(p.y), tolerance: opt.tolerance });
    else if (t === "wand") run("image_select", { kind: "wand", x: Math.floor(p.x), y: Math.floor(p.y), tolerance: opt.tolerance, mode: selMode(e) });
    else if (t === "eyedropper") pickColor(p, e.altKey);
    else if (t === "text") {
      const at = { x: Math.round(p.x), y: Math.round(p.y) };
      askText("Text", "Text (new lines are kept)", "", true).then((text) => {
        if (text?.trim()) run("image_text", { text, ...at, size: opt.font, color: opt.color });
      });
    }
    drawOverlay();
  });
  const rectOf = (d) => ({ x: Math.min(d.x0, d.x1), y: Math.min(d.y0, d.y1), w: Math.abs(d.x1 - d.x0), h: Math.abs(d.y1 - d.y0) });

  let overlayRaf = 0;
  const overlaySoon = () => overlayRaf || (overlayRaf = requestAnimationFrame(() => ((overlayRaf = 0), drawOverlay())));
  stage.addEventListener("pointermove", (e) => {
    const p = toImage(e);
    lastPos = p;
    if (img) $("#im-pos").textContent = p.x >= 0 && p.y >= 0 && p.x < img.width && p.y < img.height ? `${Math.floor(p.x)}, ${Math.floor(p.y)}` : "";
    if (!drag) return drawOverlay();
    if (drag.kind === "pan") {
      view.x = drag.vx + e.clientX - drag.sx;
      view.y = drag.vy + e.clientY - drag.sy;
      view.fitted = false;
      return applyView();
    }
    if (drag.kind === "stroke") {
      // Every point the pen reported, not just one per frame.
      for (const ev of e.getCoalescedEvents?.() || [e]) {
        const q = toImage(ev);
        const last = drag.points[drag.points.length - 1];
        if (Math.hypot(q.x - last[0], q.y - last[1]) * view.z >= 1.5) drag.points.push([Math.round(q.x * 10) / 10, Math.round(q.y * 10) / 10]);
      }
      return overlaySoon();
    } else if (drag.kind === "move") {
      let dx = Math.round(p.x - drag.x0), dy = Math.round(p.y - drag.y0);
      if (e.shiftKey) Math.abs(dx) > Math.abs(dy) ? (dy = 0) : (dx = 0);
      moveOffset.dx = dx;
      moveOffset.dy = dy;
      return redraw();
    } else {
      let x = clamp(p.x, 0, img.width), y = clamp(p.y, 0, img.height);
      if (e.shiftKey && drag.kind !== "lasso" && drag.mode === "replace") {
        const s = Math.max(Math.abs(x - drag.x0), Math.abs(y - drag.y0));
        x = drag.x0 + Math.sign(x - drag.x0 || 1) * s;
        y = drag.y0 + Math.sign(y - drag.y0 || 1) * s;
      }
      drag.x1 = x;
      drag.y1 = y;
      if (drag.kind === "lasso") drag.points.push([Math.round(x), Math.round(y)]);
      if (drag.kind === "crop") cropBox = rectOf(drag);
    }
    drawOverlay();
  });

  stage.addEventListener("pointerup", async () => {
    const d = drag;
    drag = null;
    if (!d) return;
    if (d.kind === "stroke") {
      ghost = d;
      const pts = d.hard ? d.points.map(([x, y]) => [Math.round(x), Math.round(y)]) : simplify(d.points, 0.4 / Math.max(view.z, 0.25));
      const blur = d.hard ? 0 : Math.round((1 - opt.hardness) * d.size * 0.25 * 10) / 10;
      const shape = { kind: "brush", points: pts, stroke: d.color, width: d.size, opacity: d.opacity, blur, erase: d.erase };
      if (d.hard) shape.hard = true;
      const label = d.erase ? "Erase" : d.hard ? "Pencil stroke" : "Brush stroke";
      await edit(label, "draw", { shapes: [shape] });
      if (ghost === d) ghost = null;
      return drawOverlay();
    }
    if (d.kind === "move") {
      const { dx, dy, id } = moveOffset;
      const l = img.layers.find((x) => x.id === id);
      if (!dx && !dy) {
        moveOffset = null;
        return redraw();
      }
      await run("image_layer", { action: "update", layer: id, x: l.x + dx, y: l.y + dy });
      moveOffset = null;
      return redraw();
    }
    if (d.kind === "crop") {
      cropBox = rectOf(d);
      if (cropBox.w < 2 || cropBox.h < 2) cropBox = null;
      renderOptions();
      return drawOverlay();
    }
    if (SELECT_TOOLS[d.kind]) {
      const box = rectOf(d);
      if (d.kind === "lasso") {
        if (d.points.length < 3) return run("image_select", { kind: "none" });
        return run("image_select", { kind: "lasso", points: simplify(d.points, 0.6).map(([x, y]) => [Math.round(x), Math.round(y)]), mode: d.mode });
      }
      if (box.w < 2 || box.h < 2) return d.mode === "replace" ? run("image_select", { kind: "none" }) : drawOverlay();
      return run("image_select", { kind: SELECT_TOOLS[d.kind], x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.h), mode: d.mode });
    }
    drawOverlay();
  });
  stage.addEventListener("pointerleave", () => {
    lastPos = null;
    drawOverlay();
  });
  stage.addEventListener(
    "wheel",
    (e) => {
      if (!img) return;
      e.preventDefault();
      const r = stage.getBoundingClientRect();
      if (e.ctrlKey || !e.shiftKey) zoomAt(view.z * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
      else (view.x -= e.deltaY), applyView();
    },
    { passive: false },
  );
  stage.addEventListener("contextmenu", (e) => e.preventDefault());
  $(".im-zoom", pane).addEventListener("click", (e) => {
    const z = e.target.dataset.z;
    if (z === "fit") fit();
    else if (z) {
      const r = stage.getBoundingClientRect();
      zoomAt(Number(z), r.width / 2, r.height / 2);
    }
  });
  new ResizeObserver(() => (view.fitted ? fit() : drawOverlay())).observe(stage);

  // Fewer points for a smooth stroke (Ramer-Douglas-Peucker).
  function simplify(pts, eps) {
    if (pts.length < 3) return pts;
    const keep = new Uint8Array(pts.length);
    keep[0] = keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    while (stack.length) {
      const [a, b] = stack.pop();
      let far = 0, at = -1;
      const [x1, y1] = pts[a], [x2, y2] = pts[b];
      const len = Math.hypot(x2 - x1, y2 - y1) || 1;
      for (let i = a + 1; i < b; i++) {
        const dist = Math.abs((y2 - y1) * pts[i][0] - (x2 - x1) * pts[i][1] + x2 * y1 - y2 * x1) / len;
        if (dist > far) (far = dist), (at = i);
      }
      if (far > eps) {
        keep[at] = 1;
        stack.push([a, at], [at, b]);
      }
    }
    const out = pts.filter((_, i) => keep[i]);
    return out.length > 4000 ? out.filter((_, i) => i % Math.ceil(out.length / 4000) === 0) : out;
  }

  function pickColor(p, second) {
    const x = Math.floor(p.x), y = Math.floor(p.y);
    if (x < 0 || y < 0 || x >= cv.width || y >= cv.height) return;
    const [r, gg, b, a] = g.getImageData(x, y, 1, 1).data;
    if (!a) return A.toast("That spot is clear.");
    const hex = "#" + [r, gg, b].map((v) => v.toString(16).padStart(2, "0")).join("");
    if (second) opt.color2 = hex;
    else opt.color = hex;
    saveOpt();
    paintSwatches();
    A.toast(`Picked ${hex}.`, true);
  }

  // ---------- keyboard ----------
  const KEYS = { v: "move", b: "brush", n: "pencil", e: "eraser", g: "fill", m: "rect_select", l: "lasso", w: "wand", c: "crop", t: "text", i: "eyedropper", h: "hand" };
  document.addEventListener("keydown", (e) => {
    if (S?.mode !== "image" || pane.classList.contains("hidden")) return;
    if (e.target.closest?.("input, textarea, select, [contenteditable='true']")) return;
    if (!$("#im-dialog").classList.contains("hidden")) return;
    const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
    if (e.key === " " && !space) {
      space = true;
      stage.classList.add("panning");
      e.preventDefault();
      return;
    }
    if (!img) return;
    if (mod && k === "d") return e.preventDefault(), run("image_select", { kind: "none" });
    if (mod && k === "a") return e.preventDefault(), run("image_select", { kind: "all" });
    if (mod && e.shiftKey && k === "i") return e.preventDefault(), run("image_select", { kind: "invert" });
    if (mod) return;
    if (e.key === "Enter" && cropBox) return applyCrop();
    if (e.key === "Escape") return (cropBox = null), renderOptions(), drawOverlay();
    if ((e.key === "Delete" || e.key === "Backspace") && img.selection) return e.preventDefault(), run("image_fill", { clear: true });
    if (k === "x") return swapColors();
    if (k === "d") return resetColors();
    if (k === "[" || k === "]") {
      opt.size = clamp(Math.round(opt.size * (k === "]" ? 1.2 : 1 / 1.2)) + (k === "]" ? 1 : -1), 1, 400);
      saveOpt();
      renderOptions();
      return drawOverlay();
    }
    if (k === "0") return fit();
    if (k === "1") {
      const r = stage.getBoundingClientRect();
      return zoomAt(1, r.width / 2, r.height / 2);
    }
    if (k.startsWith("arrow") && tool() === "move") {
      e.preventDefault();
      const l = img.layers.find((x) => x.id === img.active);
      const s = e.shiftKey ? 10 : 1;
      const dx = k === "arrowleft" ? -s : k === "arrowright" ? s : 0, dy = k === "arrowup" ? -s : k === "arrowdown" ? s : 0;
      return l && !l.locked && run("image_layer", { action: "update", x: l.x + dx, y: l.y + dy }, true);
    }
    const want = k === "m" && e.shiftKey ? "ellipse_select" : KEYS[k];
    if (want && S.tools.includes(want) && want !== S.tool) A.pickTool ? A.pickTool(want) : A.act("set_tool", { tool: want });
  });
  document.addEventListener("keyup", (e) => {
    if (e.key === " ") {
      space = false;
      stage.classList.remove("panning");
    }
  });

  // ---------- empty state ----------
  function renderEmpty() {
    const el = $("#im-empty");
    el.classList.toggle("hidden", !!img);
    if (img) return;
    const pics = (S?.assets || []).filter((a) => a.type === "image").slice(-8);
    el.innerHTML = `<div class="placeholder-card"><h2>Image mode</h2><p>Layers, brushes, selections, adjustments and filters. The PM can use every tool too, and look at the result.</p>
      <div class="row"><button class="btn primary" data-e="new">New image</button><button class="btn" data-e="new-sq">New 1024×1024</button></div>
      ${pics.length ? `<p class="hint">Or open one from the media pane:</p><div class="im-picks">${pics.map((a) => `<button data-pick="${a.id}" title="${esc(a.name)}"><span data-th="${esc(a.url)}"></span>${esc(a.name)}</button>`).join("")}</div>` : `<p class="hint">Upload a picture to the media pane to edit it here.</p>`}
      <p class="hint">Try asking the PM: "draw a rough face on a new layer, then redraw it neatly".</p></div>`;
    paintAssetThumbs(el);
  }
  $("#im-empty").addEventListener("click", (e) => {
    const k = e.target.closest("[data-e]")?.dataset.e;
    const id = e.target.closest("[data-pick]")?.dataset.pick;
    if (k === "new") MENUS.File[0][1]();
    if (k === "new-sq") run("image_new", { width: 1024, height: 1024 });
    if (id) run("image_open", { source: id });
  });

  // ---------- state updates ----------
  // Put a document on screen: the PC's copy, or your edits on top of it.
  function show(next) {
    next = next || null;
    const key = next ? JSON.stringify(next) + (head ? `#${drawN}` : "") : "";
    const sizeChanged = !img || !next || img.width !== next.width || img.height !== next.height;
    const changed = key !== docKey;
    img = next;
    docKey = key;
    pane.classList.toggle("im-has", !!img);
    if (changed) {
      renderLayers();
      renderEmpty();
      if (img && sizeChanged) requestAnimationFrame(fit);
      return redraw();
    }
    if (!img) renderEmpty();
  }
  A.onState((state) => {
    S = state;
    if (typeof state.rev !== "number" || state.rev >= confirmedRev) setConfirmed(state.image, state.rev);
    // While your edits are on their way, keep showing them; the PC's copy
    // (with any PM edits) shows once they're saved.
    if (!head && !pumping) show(confirmed);
    renderOptions();
    renderRail();
    stage.dataset.tool = tool() || "";
  });
  // Shown after a mode switch: the stage had no size while hidden.
  new MutationObserver(() => {
    if (!pane.classList.contains("hidden") && img) view.fitted || !view.z ? fit() : drawOverlay();
  }).observe(pane, { attributes: true, attributeFilter: ["class"] });
})();
