'use strict';
// Anvil renderer: the full-screen picture viewer. Chat pictures (images.js), the linked-folder gallery (gallery.js) and
// shared-doc pictures all open a picture with A.viewer.open({ load, alt, caption, parent, imgClass, onClose }). The
// picture opens fitted to the stage, and can be zoomed (mouse wheel toward the cursor, pinch, the buttons, the keys),
// panned (drag, one finger), and toggled between fit and 100% by a double-click or double-tap on the picture. Escape,
// the close button, or a click on the dark part closes it. The keys are caught at window level in the capture phase, so
// they never reach the editor or a dialog behind. Loaded before images.js and gallery.js. The pure zoom, pan and mark
// history math is in A.viewer.math, so the unit tests can check it without a browser.
// A shared-doc picture shows its marks (opts.markup.strokes: pen, arrow and box strokes in picture coordinates, the same
// data as the doc's draw bar). With opts.markup.onSave the Mark up button edits them, and Save hands the list back. The
// marks sit on an svg laid over the picture, so zoom and pan keep them on the picture. The stroke helpers come from the
// editor bundle (window.AnvilDocEditor.strokes), read when a picture opens; without them no marks show. A picture zoomed
// past its own pixels asks once for the full-resolution original (opts.loadOriginal) and shows it when its shape matches.
(function (A) {
  const MAX_SCALE = 8;         // the most zoom: 800% of real pixels
  const REAL = 1;              // 100%: one picture pixel per screen pixel
  const WHEEL_K = 0.0015;      // zoom per wheel pixel: a 100 px notch is about 14%
  const LINE_PX = 16;          // one wheel line, in pixels (deltaMode 1)
  const STEP = 1.25;           // the +/- keys and buttons zoom by this factor
  const PAN_KEY = 40;          // arrow keys move the picture this many pixels
  const TAP_MS = 350;          // two taps this close together are a double-tap
  const TAP_PX = 30;           // ...and this close together on the screen
  const DRAG_PX = 6;           // a press that moves more than this is a drag, not a tap
  const PAN_KEYS = { ArrowLeft: [-PAN_KEY, 0], ArrowRight: [PAN_KEY, 0], ArrowUp: [0, -PAN_KEY], ArrowDown: [0, PAN_KEY] };
  const SHAPE_TOL = 0.02;      // a full-resolution original must have the display copy's shape, to within 2%
  const HISTORY_MAX = 200;     // the most undo steps kept for the marks
  const MARK_TOOLS = [['move', 'Move'], ['pen', 'Pen'], ['arrow', 'Arrow'], ['box', 'Box']];
  const WIDTH_MIN = 0.002;     // the width slider, as a fraction of the picture's width
  const WIDTH_MAX = 0.03;
  const WIDTH_STEP = 0.001;
  const FLASH_MS = 700;        // how long the Save button flashes when a leave is refused
  const SVG_NS = 'http://www.w3.org/2000/svg';

  // ---- pure math (no DOM) ---------------------------------------------------------------------

  // One axis of the pan clamp: centred when the picture is smaller than the stage, else its edges stay on the stage.
  const axis = (p, d, s) => (d <= s ? (s - d) / 2 : Math.min(0, Math.max(s - d, p)));

  const math = {
    MAX_SCALE,
    // The scale that fits an nw x nh picture in an sw x sh stage. A small picture is never enlarged past 100%.
    fitScale(nw, nh, sw, sh) {
      if (!(nw > 0 && nh > 0)) return REAL;
      return Math.min(REAL, sw / nw, sh / nh);
    },
    // Keeps a scale between fit (the smallest) and MAX_SCALE.
    clampScale(s, fit) {
      return Math.min(MAX_SCALE, Math.max(fit, s));
    },
    // The new view { scale, x, y } at newScale, with the stage point (px, py) still on the same spot of the picture.
    // view is the old { scale, x, y }, where x and y are the picture's top-left corner on the stage.
    zoomAbout(view, newScale, px, py) {
      const ix = (px - view.x) / view.scale;
      const iy = (py - view.y) / view.scale;
      return { scale: newScale, x: px - ix * newScale, y: py - iy * newScale };
    },
    // The pan clamp for both axes: dw x dh is the picture's displayed size, sw x sh the stage's.
    clampPan(x, y, dw, dh, sw, sh) {
      return { x: axis(x, dw, sw), y: axis(y, dh, sh) };
    },
    // Where a double-click or double-tap goes: from fit to 100%, from anywhere else back to fit.
    toggleTarget(scale, fit) {
      return Math.abs(scale - fit) < 1e-6 ? REAL : fit;
    },
    // The zoom factor for one wheel event. Above 1 zooms in (the wheel went up), below 1 zooms out. pageH is the stage
    // height, used when the browser counts the wheel in pages.
    wheelFactor(deltaY, deltaMode, pageH) {
      const px = deltaMode === 1 ? deltaY * LINE_PX : deltaMode === 2 ? deltaY * pageH : deltaY;
      return Math.exp(-px * WHEEL_K);
    },
    // Whether to ask for the full-resolution original now: once only, and only when the view is zoomed past what the
    // display copy can show (one picture pixel per device pixel). state is { asked }, kept by the viewer.
    wantsOriginal(scale, dpr, hasLoader, state) {
      return Boolean(hasLoader) && !(state && state.asked) && scale * dpr > REAL;
    },
    // Whether an ow x oh picture has the same shape as the nw x nh display copy, to within 2%.
    sameShape(ow, oh, nw, nh) {
      if (!(ow > 0 && oh > 0 && nw > 0 && nh > 0)) return false;
      const a = ow / oh;
      const b = nw / nh;
      return Math.abs(a - b) / b <= SHAPE_TOL;
    },
    // The box with corners p and q, as x, y, width and height (the way a box stroke is stored).
    boxFrom(p, q) {
      return [Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1])];
    },
    // Whether two lists of strokes hold the same marks in the same order.
    sameStrokes(a, b) {
      return JSON.stringify(a) === JSON.stringify(b);
    },
    // The undo history of the marks: the list in use, the lists before it (undo) and the ones after it (redo). Each step
    // is a whole list, so undo and redo never change a stroke. The lists passed in are not changed.
    history: {
      start(list) {
        return { list: list.slice(), undo: [], redo: [] };
      },
      // A new list is a new step: the one before it can be undone, and anything undone is gone.
      push(h, list) {
        return { list: list.slice(), undo: h.undo.concat([h.list]).slice(-HISTORY_MAX), redo: [] };
      },
      canUndo(h) {
        return h.undo.length > 0;
      },
      canRedo(h) {
        return h.redo.length > 0;
      },
      undo(h) {
        if (!h.undo.length) return h;
        return { list: h.undo[h.undo.length - 1], undo: h.undo.slice(0, -1), redo: h.redo.concat([h.list]) };
      },
      redo(h) {
        if (!h.redo.length) return h;
        return { list: h.redo[h.redo.length - 1], undo: h.undo.concat([h.list]), redo: h.redo.slice(0, -1) };
      },
      // Clear is a step like any other, so Undo brings the marks back. With no marks it changes nothing.
      clear(h) {
        return h.list.length ? math.history.push(h, []) : h;
      },
    },
  };

  // ---- helpers (DOM, but no state) ------------------------------------------------------------

  // A new svg element with its attributes set.
  const svgEl = (tag, attrs) => {
    const e = document.createElementNS(SVG_NS, tag);
    for (const k of Object.keys(attrs)) e.setAttribute(k, String(attrs[k]));
    return e;
  };
  // The stroke helpers from the editor bundle (window.AnvilDocEditor.strokes). The bundle loads after this file, so they are
  // read when a picture opens. Null when the bundle has no such helpers: the viewer then shows the picture with no marks.
  const strokesLib = () => {
    const ed = window.AnvilDocEditor;
    return ed && ed.strokes && typeof ed.strokes.strokeElement === 'function' ? ed.strokes : null;
  };

  // ---- the viewer -----------------------------------------------------------------------------

  A.viewer = {
    math,
    // Opens one picture. Returns { el, close }: el is the overlay, close() shuts it from the host side.
    open(opts) {
      // Marks need the editor bundle (lazy.js). When it is not in yet, the picture opens once it is, with its marks; if it cannot
      // load, the picture opens with none. A caller gets a handle that closes the picture whenever it opens.
      if (opts.markup && !opts.waited && !strokesLib() && A.docs && A.docs.loadEditor) {
        let inner = null;
        let gone = false;
        const show = (o) => { if (!gone) inner = A.viewer.open(Object.assign({}, o, { waited: true })); };
        A.docs.loadEditor().then(() => show(opts), () => show(Object.assign({}, opts, { markup: null })));
        return { el: null, close() { gone = true; if (inner) inner.close(); } };
      }
      const prev = document.activeElement;
      const captionText = opts.caption || opts.alt || '';
      const lib = opts.markup ? strokesLib() : null;   // null: no marks to show
      const marks = lib ? opts.markup : null;
      const editable = Boolean(marks && typeof marks.onSave === 'function');
      const aspect = marks && marks.aspect > 0 ? marks.aspect : 1;   // the picture's height over its width

      // The parts. The picture sits in the stage, with the marks on an svg laid exactly over it; the bar at the bottom has
      // the caption, the zoom buttons, and (when the picture can be marked up) the mark tools.
      const closeBtn = A.el('button', {
        class: 'lightbox-x', type: 'button', 'aria-label': 'Close picture', title: 'Close (Esc)',
      }, A.icon('x', 22));
      const img = A.el('img', { class: 'lightbox-img hidden', alt: opts.alt || 'Picture' });
      if (opts.imgClass) img.classList.add(opts.imgClass);
      img.draggable = false;
      const layer = marks ? svgEl('svg', { class: 'lightbox-marks', preserveAspectRatio: 'none', viewBox: `0 0 1 ${aspect}` }) : null;
      const stage = A.el('div', { class: 'lightbox-stage' }, img);
      if (layer) stage.append(layer);
      const note = A.el('p', { class: 'lightbox-note', text: 'Loading the picture...' });
      const zoomOut = A.el('button', {
        class: 'lightbox-zoom-out', type: 'button', 'aria-label': 'Zoom out', title: 'Zoom out (-)',
      }, '−');
      // Empty until the picture has loaded and draw() has set the level, so no fake 100% shows before the fit.
      const level = A.el('span', { class: 'lightbox-level', text: '', 'aria-live': 'polite' });
      const zoomIn = A.el('button', {
        class: 'lightbox-zoom-in', type: 'button', 'aria-label': 'Zoom in', title: 'Zoom in (+)',
      }, '+');
      const fitBtn = A.el('button', {
        class: 'lightbox-fit', type: 'button', title: 'Fit to the window (0)',
      }, 'Fit');
      const markBtn = editable ? A.el('button', {
        class: 'lightbox-mark', type: 'button', 'aria-pressed': 'false', title: 'Mark up the picture',
      }, 'Mark up') : null;
      if (markBtn) markBtn.disabled = true;   // until the picture has loaded
      const sharpNote = A.el('span', { class: 'lightbox-sharp hidden', text: 'Full resolution' });
      const caption = A.el('p', { class: 'lightbox-caption', text: captionText });
      caption.classList.toggle('hidden', !captionText);
      const msg = A.el('p', { class: 'lightbox-msg hidden', 'aria-live': 'polite' });
      const tools = A.el('div', { class: 'lightbox-tools' }, zoomOut, level, zoomIn, fitBtn);
      if (markBtn) tools.append(markBtn);
      // The mark tools: shown only in markup mode. Built here; their behaviour is wired further down.
      let markRow = null;
      let toolBtns = [];
      let swatchBtns = [];
      let widthIn = null;
      let undoBtn = null;
      let redoBtn = null;
      let clearBtn = null;
      let saveBtn = null;
      let cancelBtn = null;
      if (editable) {
        const makeBtn = (label, cls, title) => A.el('button', { class: cls, type: 'button', title }, label);
        markRow = A.el('div', { class: 'lightbox-markrow hidden', role: 'toolbar', 'aria-label': 'Mark up tools' });
        toolBtns = MARK_TOOLS.map(([key, label]) => A.el('button', {
          class: 'lightbox-tool', type: 'button', 'data-tool': key, 'aria-pressed': 'false', title: label,
        }, label));
        swatchBtns = lib.COLOURS.map((c, i) => {
          const b = A.el('button', {
            class: 'lightbox-swatch', type: 'button', 'data-colour': c, 'aria-label': lib.COLOUR_NAMES[i],
            'aria-pressed': 'false', title: lib.COLOUR_NAMES[i],
          });
          b.style.background = c;
          return b;
        });
        widthIn = A.el('input', {
          class: 'lightbox-width', type: 'range', min: String(WIDTH_MIN), max: String(WIDTH_MAX), step: String(WIDTH_STEP),
          value: String(lib.DEFAULT_WIDTH), 'aria-label': 'Mark width', title: 'Mark width',
        });
        undoBtn = makeBtn('Undo', 'lightbox-undo', 'Undo (Ctrl+Z)');
        redoBtn = makeBtn('Redo', 'lightbox-redo', 'Redo (Ctrl+Shift+Z)');
        clearBtn = makeBtn('Clear', 'lightbox-clear', 'Remove all the marks (Undo brings them back)');
        saveBtn = makeBtn('Save', 'lightbox-save', 'Save the marks to the doc');
        cancelBtn = makeBtn('Cancel', 'lightbox-cancel', 'Leave without saving (Esc)');
        markRow.append(...toolBtns, ...swatchBtns, widthIn, undoBtn, redoBtn, clearBtn, saveBtn, cancelBtn);
      }
      const bar = A.el('div', { class: 'lightbox-bar' }, caption, msg, tools);
      if (markRow) bar.append(markRow);
      const root = A.el('div', {
        class: 'lightbox' + (opts.parent ? ' in-parent' : ''), role: 'dialog', 'aria-modal': 'true',
        'aria-label': captionText || 'Picture',
      }, closeBtn, stage, note, sharpNote, bar);

      // The state. Sizes are in pixels: nw x nh is the display copy's size (the file's own size, as it loaded); scale is screen
      // pixels per picture pixel; x and y are the picture's top-left corner on the stage. ready is false until the picture
      // has loaded.
      let closed = false;
      let ready = false;
      let nw = 0;
      let nh = 0;
      let fit = REAL;
      let scale = REAL;
      let x = 0;
      let y = 0;
      const pointers = new Map();   // pointer id -> { x, y } in screen pixels
      let press = null;             // the first pointer of a press: where it went down, and whether it moved
      let pinch = null;             // while two pointers are down: their distance and midpoint
      let lastTap = null;           // where and when the last tap on the picture was
      let backdropTap = false;      // the last press ended on the dark part; its click decides whether the viewer closes
      // The marks. saved is the doc's list as last saved; hist is the list being marked up (with its undo steps), used only in
      // markup mode. pending is the stroke in progress under one pointer, and previewEl its svg while it is drawn.
      let saved = marks ? lib.normaliseStrokes(marks.strokes) : [];
      let hist = math.history.start(saved);
      let markOn = false;
      let tool = 'pen';
      let colour = marks ? lib.COLOURS[0] : '';
      let width = marks ? lib.DEFAULT_WIDTH : 0;
      let pending = null;
      let previewEl = null;
      let warned = false;           // a leave with unsaved marks has warned once; the next one discards them
      let saving = false;
      // The full-resolution original: sharpSwap marks the next load as the original's, so it keeps the view as it is.
      let sharpSwap = false;
      const origAsk = { asked: false };

      // ---- layout -----------------------------------------------------------------------------

      // The stage size in pixels.
      const size = () => ({ w: stage.clientWidth, h: stage.clientHeight });
      // A screen point (client px) as a point on the stage.
      const toStage = (cx, cy) => {
        const r = stage.getBoundingClientRect();
        return { x: cx - r.left, y: cy - r.top };
      };
      // Puts the picture (and the marks, which sit exactly over it) at the current scale and pan. The level text comes from
      // the same scale, so the two always agree.
      const draw = () => {
        const boxes = layer ? [img, layer] : [img];
        for (const b of boxes) {
          b.style.width = nw * scale + 'px';
          b.style.height = nh * scale + 'px';
          b.style.left = x + 'px';
          b.style.top = y + 'px';
        }
        level.textContent = Math.round(scale * 100) + '%';
      };
      // Keeps the pan inside the stage, then draws, then asks for the original if the zoom needs it.
      const place = () => {
        const s = size();
        const p = math.clampPan(x, y, nw * scale, nh * scale, s.w, s.h);
        x = p.x;
        y = p.y;
        draw();
        askOriginal();
      };
      // Recomputes the fit scale from the stage size.
      const measure = () => {
        const s = size();
        fit = math.fitScale(nw, nh, s.w, s.h);
      };
      // Zooms to want (kept between fit and MAX_SCALE) with the stage point (px, py) fixed on the picture.
      const zoomTo = (want, px, py) => {
        const next = math.clampScale(want, fit);
        const v = math.zoomAbout({ scale, x, y }, next, px, py);
        scale = next;
        x = v.x;
        y = v.y;
        place();
      };
      // Zooms by a factor about the middle of the stage (the keys and the buttons).
      const zoomCentre = (factor) => {
        if (!ready) return;
        const s = size();
        zoomTo(scale * factor, s.w / 2, s.h / 2);
      };
      // Sets the scale and puts the picture in the middle of the stage.
      const centreAt = (want) => {
        scale = math.clampScale(want, fit);
        const s = size();
        x = (s.w - nw * scale) / 2;
        y = (s.h - nh * scale) / 2;
        place();
      };
      // The stage stops above the bar. The bar grows while the mark tools or a message show, so the stage follows its height.
      // Then the picture is fitted again if it was at fit, or has its pan kept (the window resized, or the bar changed).
      const relayout = () => {
        const grows = markOn || !msg.classList.contains('hidden');
        stage.style.bottom = grows ? bar.offsetHeight + 'px' : '';
        if (!ready) return;
        const atFit = Math.abs(scale - fit) < 1e-6;
        measure();
        if (atFit) centreAt(fit);
        else {
          scale = math.clampScale(scale, fit);
          place();
        }
      };
      // Shows a line in the bar (or hides it when the text is empty).
      const setMsg = (text) => {
        msg.textContent = text || '';
        msg.classList.toggle('hidden', !text);
        relayout();
      };

      // ---- the picture loading --------------------------------------------------------------------

      // The picture has loaded: it gets its size, opens at fit, and the loading note goes. The original's load (see
      // askOriginal) keeps the view as it is.
      img.addEventListener('load', () => {
        if (closed) return;
        if (sharpSwap) {
          sharpSwap = false;
          sharpNote.classList.remove('hidden');
          return;
        }
        nw = img.naturalWidth;
        nh = img.naturalHeight;
        ready = true;
        img.classList.remove('hidden');
        note.remove();
        if (markBtn) markBtn.disabled = false;
        measure();
        centreAt(fit);
        redraw();
      });
      // A picture that fails to load says so. Once it is showing, a later failure keeps what is on screen: the original
      // was checked before it replaced the display copy.
      img.addEventListener('error', () => {
        if (closed || ready) return;
        note.textContent = "Couldn't load the picture. Try again.";
      });
      // opts.load gives a data: URL, or null when the picture is gone. A rejection says it could not be loaded.
      Promise.resolve().then(() => opts.load()).then((url) => {
        if (closed) return;
        if (!url) { note.textContent = 'This image is no longer stored.'; return; }
        img.src = url;
      }, () => {
        if (!closed) note.textContent = "Couldn't load the picture. Try again.";
      });
      // Asks for the full-resolution original once the view is zoomed past the display copy's own pixels. The original's
      // shape must match the copy's, or it is ignored. A null or a failed answer keeps the display copy, with no message.
      const askOriginal = () => {
        if (!ready || !math.wantsOriginal(scale, window.devicePixelRatio || 1, Boolean(opts.loadOriginal), origAsk)) return;
        origAsk.asked = true;
        Promise.resolve().then(() => opts.loadOriginal()).then((url) => {
          if (closed || !url) return;
          const pre = new Image();
          pre.addEventListener('load', () => {
            if (closed || !math.sameShape(pre.naturalWidth, pre.naturalHeight, nw, nh)) return;
            sharpSwap = true;
            img.src = url;
          });
          pre.src = url;
        }, () => {});
      };

      // ---- the marks -------------------------------------------------------------------------------

      // The mark shown for a stroke list, as svg, on the picture. Shows the marks being made in markup mode, else the saved ones.
      const redraw = () => {
        if (!layer) return;
        while (layer.firstChild) layer.removeChild(layer.firstChild);
        for (const s of markOn ? hist.list : saved) {
          const e = lib.strokeElement(s, aspect);
          if (e) layer.append(e);
        }
        if (previewEl) layer.append(previewEl);
      };
      // The stroke as it is now: a pen stroke is its points (and the end point), an arrow runs from its start to the end, and a
      // box spans its two corners.
      const draftOf = (p, end) => {
        const base = { c: colour, w: width };
        const to = end || p.start;
        if (p.tool === 'pen') return Object.assign({ k: 'pen', p: end ? p.pts.concat([end]) : p.pts.slice() }, base);
        if (p.tool === 'arrow') return Object.assign({ k: 'arrow', a: [p.start[0], p.start[1], to[0], to[1]] }, base);
        return Object.assign({ k: 'box', r: math.boxFrom(p.start, to) }, base);
      };
      // Draws the stroke in progress at the end of the marks.
      const showPreview = () => {
        previewEl = lib.strokeElement(draftOf(pending, pending.last), aspect);
        redraw();
      };
      // A point on the picture from a pointer event, in 0..1 picture units. Null when the picture has no box yet.
      const pointOf = (e) => lib.normalisePoint(e.clientX, e.clientY, img.getBoundingClientRect());
      // Starts a stroke under this pointer, at its point on the picture.
      const startStroke = (e) => {
        const pt = pointOf(e);
        if (!pt) return;
        pending = { pointerId: e.pointerId, tool, start: pt, pts: [pt], last: pt };
        showPreview();
      };
      // Drops the stroke in progress without saving it (a second finger landed, so it is a pinch now).
      const dropStroke = () => {
        if (!pending) return;
        pending = null;
        previewEl = null;
        redraw();
      };
      // Ends the stroke in progress. e is the pointer up; with no event (a cancel) the stroke is dropped. A stroke that
      // passes the checks is added.
      const finishStroke = (e) => {
        const p = pending;
        pending = null;
        previewEl = null;
        const end = e ? pointOf(e) || p.last : null;
        if (end) {
          const stroke = lib.normaliseStroke(draftOf(p, end));
          if (stroke) {
            addStroke(stroke);
            return;
          }
        }
        redraw();
      };
      // Makes a new state of the marks: the history takes the old one, and any warning or message goes.
      const setMarks = (next) => {
        hist = next;
        warned = false;
        setMsg('');
        redraw();
        syncMarkRow();
      };
      // Adds one stroke to the marks, as one step of the history. The most marks a picture takes is MAX_STROKES.
      const addStroke = (stroke) => {
        if (hist.list.length >= lib.MAX_STROKES) {
          setMsg(`This picture has ${lib.MAX_STROKES} marks, the most it can take.`);
          redraw();
          return;
        }
        setMarks(math.history.push(hist, hist.list.concat([stroke])));
      };
      const undo = () => {
        if (markOn && math.history.canUndo(hist)) setMarks(math.history.undo(hist));
      };
      const redo = () => {
        if (markOn && math.history.canRedo(hist)) setMarks(math.history.redo(hist));
      };
      const clearMarks = () => {
        if (markOn && hist.list.length) setMarks(math.history.clear(hist));
      };
      // Shows which tool, colour and history steps are available.
      const syncMarkRow = () => {
        if (!markRow) return;
        for (const b of toolBtns) b.setAttribute('aria-pressed', String(b.dataset.tool === tool));
        for (const b of swatchBtns) b.setAttribute('aria-pressed', String(b.dataset.colour === colour));
        undoBtn.disabled = !math.history.canUndo(hist);
        redoBtn.disabled = !math.history.canRedo(hist);
        clearBtn.disabled = !hist.list.length;
        saveBtn.disabled = saving;
      };
      // Enters markup mode, working on the saved marks. The tool, colour and width chosen last time stay.
      const enterMarkup = () => {
        if (!editable || markOn || !ready) return;
        markOn = true;
        hist = math.history.start(saved);
        warned = false;
        root.classList.add('marking');
        markRow.classList.remove('hidden');
        markBtn.setAttribute('aria-pressed', 'true');
        setMsg('');
        redraw();
        syncMarkRow();
      };
      // Leaves markup mode. The saved marks show again, and the marks being made are thrown away.
      const leaveMarkup = () => {
        markOn = false;
        pending = null;
        previewEl = null;
        warned = false;
        hist = math.history.start(saved);
        root.classList.remove('marking');
        markRow.classList.add('hidden');
        markBtn.setAttribute('aria-pressed', 'false');
        setMsg('');
        redraw();
        syncMarkRow();
      };
      // Whether the marks being made differ from the saved ones.
      const unsaved = () => markOn && !math.sameStrokes(hist.list, saved);
      // The Save button flashes for a moment, to show where to go.
      const flash = (b) => {
        b.classList.add('lightbox-flash');
        setTimeout(() => b.classList.remove('lightbox-flash'), FLASH_MS);
      };
      // The first try to leave with unsaved marks only warns; the next try goes on and discards them.
      const warnUnsaved = () => {
        warned = true;
        setMsg('Unsaved marks - Save, or press Esc again to discard');
        flash(saveBtn);
      };
      // Leaves markup mode (the Mark up button, and Cancel).
      const requestLeave = () => {
        if (!markOn) return;
        if (unsaved() && !warned) {
          warnUnsaved();
          return;
        }
        leaveMarkup();
      };
      // Closes the viewer (the close button). With unsaved marks the first try only warns.
      const requestClose = () => {
        if (unsaved() && !warned) {
          warnUnsaved();
          return;
        }
        close();
      };
      // Escape: in markup mode it leaves markup when nothing is unsaved, and closes the viewer on the second try when
      // something is. Outside markup mode it closes the viewer.
      const escapeKey = () => {
        if (!markOn) {
          close();
          return;
        }
        if (!unsaved()) {
          leaveMarkup();
          return;
        }
        if (warned) close();
        else warnUnsaved();
      };
      // Saves the marks through opts.markup.onSave. The viewer leaves markup mode once the doc has taken them. A refusal
      // (false) or a failure keeps the marks here, with a message.
      const save = () => {
        if (!markOn || saving) return;
        if (!unsaved()) {
          leaveMarkup();
          return;
        }
        const list = hist.list;
        saving = true;
        syncMarkRow();
        const failed = () => {
          saving = false;
          syncMarkRow();
          setMsg("Couldn't save the marks. Try again.");
        };
        Promise.resolve().then(() => marks.onSave(list)).then((ok) => {
          if (closed) return;
          if (ok === false) {
            failed();
            return;
          }
          saving = false;
          saved = list.slice();
          leaveMarkup();
          setMsg('Saved');
        }, () => {
          if (!closed) failed();
        });
      };

      // ---- pointer: drag, pinch, tap and double-tap ---------------------------------------------

      // Two pointers: their distance and their midpoint, in screen pixels.
      const pinchNow = () => {
        const [a, b] = [...pointers.values()];
        return { dist: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
      };
      // In markup mode, a press on the picture draws a stroke when a drawing tool is chosen (Move pans instead).
      const drawsNow = () => markOn && tool !== 'move' && ready;
      const onDown = (e) => {
        if (closed || e.target.closest('.lightbox-bar, .lightbox-x')) return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        backdropTap = false;
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        try { root.setPointerCapture(e.pointerId); } catch { /* the move and up still come, mostly */ }
        if (pointers.size === 1) {
          press = { x: e.clientX, y: e.clientY, onPic: e.target === img, backdrop: e.target === root || e.target === stage, moved: false };
          if (drawsNow() && e.target === img) startStroke(e);
        } else if (pointers.size === 2) {
          // A second finger turns the press into a pinch, so a stroke in progress is dropped rather than saved.
          dropStroke();
          if (press) {
            press.moved = true;       // a pinch is never a tap
            pinch = pinchNow();
          }
        }
      };
      const onMove = (e) => {
        const p = pointers.get(e.pointerId);
        if (!p) return;
        const dx = e.clientX - p.x;
        const dy = e.clientY - p.y;
        p.x = e.clientX;
        p.y = e.clientY;
        if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > DRAG_PX) press.moved = true;
        if (!ready) return;
        if (pointers.size === 1 && pending) {
          const pt = pointOf(e);
          if (pt) {
            pending.last = pt;
            if (pending.tool === 'pen') pending.pts.push(pt);
            showPreview();
          }
        } else if (pointers.size === 1) {
          x += dx;
          y += dy;
          place();
        } else if (pointers.size === 2 && pinch) {
          // Zoom about the old midpoint, then move the picture by how far the midpoint went.
          const now = pinchNow();
          const f = pinch.dist > 0 ? now.dist / pinch.dist : 1;
          const from = toStage(pinch.mid.x, pinch.mid.y);
          const to = toStage(now.mid.x, now.mid.y);
          const next = math.clampScale(scale * f, fit);
          const v = math.zoomAbout({ scale, x, y }, next, from.x, from.y);
          scale = next;
          x = v.x + (to.x - from.x);
          y = v.y + (to.y - from.y);
          place();
          pinch = now;
        }
      };
      const onUp = (e) => {
        if (!pointers.has(e.pointerId)) return;
        pointers.delete(e.pointerId);
        if (pointers.size === 1) pinch = null;
        if (pending && pending.pointerId === e.pointerId) finishStroke(e.type === 'pointerup' ? e : null);
        if (pointers.size > 0) return;
        const pr = press;
        press = null;
        pinch = null;
        // In markup mode a press never zooms or closes the viewer: a stray tap must not lose the marks.
        if (markOn) {
          lastTap = null;
          return;
        }
        if (!pr || pr.moved || e.type !== 'pointerup') { lastTap = null; return; }
        // A press on the dark part is decided by the click that follows it (see onClick), which carries the click count.
        if (pr.backdrop) { backdropTap = true; return; }
        if (!pr.onPic) { lastTap = null; return; }
        // A second tap on the picture within TAP_MS and TAP_PX of the first toggles fit and 100% around that spot.
        const now = Date.now();
        if (lastTap && now - lastTap.t <= TAP_MS && Math.hypot(pr.x - lastTap.x, pr.y - lastTap.y) <= TAP_PX) {
          lastTap = null;
          if (ready) {
            const p = toStage(pr.x, pr.y);
            zoomTo(math.toggleTarget(scale, fit), p.x, p.y);
          }
        } else {
          lastTap = { t: now, x: pr.x, y: pr.y };
        }
      };

      // A click on the dark part closes the viewer. The second click of a double-click has detail 2 and is ignored, which is
      // what keeps a double-click on a selected picture from closing the viewer it has just opened. A plain click or a
      // single tap has detail 1 and closes it at once. The click is read here, not on pointerup, because pointer events
      // carry detail 0.
      const onClick = (e) => {
        if (!backdropTap) return;
        backdropTap = false;
        if (e.detail < 2) requestClose();
      };

      // ---- wheel and keys -------------------------------------------------------------------------

      // The wheel zooms toward the cursor. The page does not scroll.
      stage.addEventListener('wheel', (e) => {
        e.preventDefault();
        if (!ready) return;
        const p = toStage(e.clientX, e.clientY);
        zoomTo(scale * math.wheelFactor(e.deltaY, e.deltaMode, size().h), p.x, p.y);
      }, { passive: false });

      // Every key stops here, so the editor or a dialog behind never sees it. Ctrl, Cmd and Alt combinations are left
      // alone, so the browser's own shortcuts still work, except Ctrl+Z, Ctrl+Shift+Z and Ctrl+Y, which undo and redo the
      // marks in markup mode.
      const onKey = (e) => {
        e.stopPropagation();
        if ((e.ctrlKey || e.metaKey) && !e.altKey && markOn) {
          const c = String(e.key).toLowerCase();
          if (c === 'z' || c === 'y') {
            e.preventDefault();
            if (c === 'y' || e.shiftKey) redo();
            else undo();
          }
          return;
        }
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const k = e.key;
        if (k === 'Escape') { e.preventDefault(); escapeKey(); return; }
        if (!ready) return;
        // A key typed into the bar (the width slider) belongs to that control.
        if (e.target && e.target.tagName === 'INPUT') return;
        let handled = true;
        if (k === '+' || k === '=') zoomCentre(STEP);
        else if (k === '-' || k === '_') zoomCentre(1 / STEP);
        else if (k === '0') centreAt(fit);
        else if (k === '1') centreAt(REAL);
        else if (PAN_KEYS[k]) {
          x += PAN_KEYS[k][0];
          y += PAN_KEYS[k][1];
          place();
        } else handled = false;
        if (handled) e.preventDefault();
      };

      // ---- closing ----------------------------------------------------------------------------

      // Closes the overlay once: removes it and its listeners, gives focus back, and tells the host.
      const close = () => {
        if (closed) return;
        closed = true;
        window.removeEventListener('keydown', onKey, true);
        window.removeEventListener('resize', relayout);
        root.remove();
        if (prev && prev.focus) try { prev.focus(); } catch { /* the element is gone */ }
        if (opts.onClose) opts.onClose();
      };

      // ---- wiring -----------------------------------------------------------------------------

      closeBtn.addEventListener('click', requestClose);
      zoomOut.addEventListener('click', () => zoomCentre(1 / STEP));
      zoomIn.addEventListener('click', () => zoomCentre(STEP));
      fitBtn.addEventListener('click', () => { if (ready) centreAt(fit); });
      if (markBtn) markBtn.addEventListener('click', () => (markOn ? requestLeave() : enterMarkup()));
      if (markRow) {
        for (const b of toolBtns) b.addEventListener('click', () => { tool = b.dataset.tool; syncMarkRow(); });
        for (const b of swatchBtns) b.addEventListener('click', () => { colour = b.dataset.colour; syncMarkRow(); });
        widthIn.addEventListener('input', () => { width = Number(widthIn.value) || lib.DEFAULT_WIDTH; });
        undoBtn.addEventListener('click', undo);
        redoBtn.addEventListener('click', redo);
        clearBtn.addEventListener('click', clearMarks);
        saveBtn.addEventListener('click', save);
        cancelBtn.addEventListener('click', requestLeave);
      }
      root.addEventListener('pointerdown', onDown);
      root.addEventListener('pointermove', onMove);
      root.addEventListener('pointerup', onUp);
      root.addEventListener('pointercancel', onUp);
      root.addEventListener('click', onClick);
      window.addEventListener('keydown', onKey, true);
      window.addEventListener('resize', relayout);
      const host = opts.parent || document.getElementById('modal-root') || document.body;
      host.append(root);
      closeBtn.focus();
      return { el: root, close };
    },
  };
})(window.A);
