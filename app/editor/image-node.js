'use strict';
// The picture block for the shared doc (docImage). The picture itself is never changed. Pen, arrow and box marks sit on
// top of it as strokes: data in attrs.strokes, drawn as one svg element per stroke. Double-click a picture to draw on it;
// the draw bar under it has the tools, five colours, a width slider, Undo, Redo and Done. Each stroke is one transaction, so Ctrl+Z undoes it.
// A small button in the picture's top-right corner, or a second click on a selected picture, opens it full size. The
// full-size viewer (app/renderer/viewer.js) shows the same strokes and can mark them up; it saves through cmd.setStrokes.
// An animated GIF or WebP (attrs.animated) moves in the doc and in the viewer, and cannot be drawn on: its marks are off.
// Comments on a picture: a small Comment and Pin tool sit in its bottom-left corner. Comment makes a comment on the whole
// picture; Pin makes the next click on the picture a pin at that spot. The comment marks (its dots, and the numbered pins
// on it) are drawn by pins.js and the marks plugin in extensions.js; a press on a mark or a tool is not a stroke or a pin.

const { Node, mergeAttributes } = require('@tiptap/core');
const strokesLib = require('./strokes.js');
const pins = require('./pins.js');

const SVG_NS = 'http://www.w3.org/2000/svg';
// Arrow head: how long each wing is, and how far each wing is turned from the arrow line (radians).
const HEAD_LEN = 0.03;
const HEAD_ANGLE = 0.45;
const TOOLS = [['pen', 'Pen'], ['arrow', 'Arrow'], ['box', 'Box']];
// The picture view that is in draw mode now, if any. Only one picture is drawn on at a time.
let drawing = null;
// The view of each picture, keyed by its figure element, so the editor can start drawing on a given picture.
const views = new WeakMap();

/**
 * A new element, with a class if one is given.
 */
function el(tag, cls) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  return e;
}

/**
 * A new svg element with its attributes set.
 */
function svgEl(tag, attrs) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const k of Object.keys(attrs)) e.setAttribute(k, String(attrs[k]));
  return e;
}

/**
 * A positive number, or the fallback when the value is not one.
 */
function positive(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * The height over width of a picture, as the stroke layer uses it. A picture with no size counts as square.
 */
function pictureAspect(w, h) {
  return positive(h, 1) / positive(w, 1);
}

/**
 * Whether a picture can be drawn on (marks in the doc, and Mark up in the viewer). An animated picture cannot: its frames
 * change, so its marks would not sit on anything.
 */
function canMarkUp(attrs) {
  return !(attrs && attrs.animated);
}

/**
 * What the full-size viewer is given for a picture: its asset, alt text, block id, size, current strokes, and whether it
 * can be marked up (markable) and moves (animated).
 */
function pictureInfo(attrs) {
  return {
    asset: attrs.asset,
    alt: attrs.alt || '',
    bid: attrs.bid,
    w: positive(attrs.w, 1),
    h: positive(attrs.h, 1),
    strokes: Array.isArray(attrs.strokes) ? attrs.strokes : [],
    animated: Boolean(attrs.animated),
    markable: canMarkUp(attrs),
  };
}

/**
 * The svg path data for a pen stroke. The y values are scaled by aspect (height over width), so one unit of width and
 * one unit of height look the same on screen.
 */
function penPath(pts, aspect) {
  return pts.map((p, i) => `${i ? 'L' : 'M'}${p[0]} ${p[1] * aspect}`).join(' ');
}

/**
 * The svg path data for an arrow: the line, and two short wings at its head.
 */
function arrowPath(a, aspect) {
  const x1 = a[0];
  const y1 = a[1] * aspect;
  const x2 = a[2];
  const y2 = a[3] * aspect;
  const ang = Math.atan2(y2 - y1, x2 - x1);
  const wing = (d) => [x2 - HEAD_LEN * Math.cos(ang + d), y2 - HEAD_LEN * Math.sin(ang + d)];
  const [ax, ay] = wing(HEAD_ANGLE);
  const [bx, by] = wing(-HEAD_ANGLE);
  return `M${x1} ${y1}L${x2} ${y2}M${ax} ${ay}L${x2} ${y2}L${bx} ${by}`;
}

/**
 * The box as x, y, width and height, from two corners in any order.
 */
function rectFrom(p, q) {
  return [Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1])];
}

/**
 * The button that opens the picture full size: a small svg of four corner arrows. It is a normal button, so Enter and
 * Space work on it.
 */
function openButton() {
  const b = el('button', 'doc-img-open');
  b.type = 'button';
  b.setAttribute('aria-label', 'Open picture full size');
  b.title = 'Open full size';
  const icon = svgEl('svg', {
    viewBox: '0 0 16 16',
    width: 14,
    height: 14,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.8,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  // Each corner has a bracket and a diagonal pointing out to it.
  const paths = ['M2 6V2h4', 'M10 2h4v4', 'M14 10v4h-4', 'M6 14H2v-4', 'M2 2l4 4', 'M14 2l-4 4', 'M14 14l-4-4', 'M2 14l4-4'];
  for (const d of paths) {
    icon.append(svgEl('path', { d }));
  }
  b.append(icon);
  return b;
}

/**
 * The svg element for one stroke, or null for an unknown kind. The element carries data-stroke-id.
 */
function strokeElement(s, aspect) {
  const common = {
    fill: 'none',
    stroke: s.c,
    'stroke-width': s.w,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'data-stroke-id': s.id || '',
  };
  if (s.k === 'pen') return svgEl('path', Object.assign({ d: penPath(s.p, aspect) }, common));
  if (s.k === 'arrow') return svgEl('path', Object.assign({ d: arrowPath(s.a, aspect) }, common));
  if (s.k === 'box') {
    const [x, y, w, h] = s.r;
    return svgEl('rect', Object.assign({ x, y: y * aspect, width: w, height: h * aspect }, common));
  }
  return null;
}

/**
 * The on-screen view of one picture: the figure, the picture, the stroke layer and the draw bar. It draws strokes on
 * pointer input and commits each one as one transaction.
 */
class ImageView {
  constructor({ node, getPos, editor, options }) {
    this.node = node;
    this.getPos = getPos;
    this.editor = editor;
    this.options = options;
    this.tool = 'pen';
    this.color = strokesLib.COLOURS[0];
    this.width = strokesLib.DEFAULT_WIDTH;
    // The strokes Undo took off, the last one taken last, so Redo can put them back. A new stroke clears it.
    this.redone = [];
    this.isDrawing = false;
    this.pending = null;
    this.previewEl = null;
    this.loadedAsset = undefined;
    this.loadToken = 0;

    this.dom = el('figure', 'doc-img');
    this.dom.contentEditable = 'false';
    this.frame = el('div', 'doc-img-frame');
    this.img = el('img');
    this.img.draggable = false;
    this.img.addEventListener('dblclick', () => this.startDraw());
    this.svg = svgEl('svg', { class: 'doc-strokes', preserveAspectRatio: 'none' });
    this.svg.addEventListener('pointerdown', (e) => this.onDown(e));
    this.svg.addEventListener('pointermove', (e) => this.onMove(e));
    this.svg.addEventListener('pointerup', (e) => this.onUp(e, false));
    this.svg.addEventListener('pointercancel', (e) => this.onUp(e, true));
    // Whether the picture was selected when the current press started. Set on mousedown, read on click.
    this.wasSelected = false;
    // The pointer type of the last press on the frame ('mouse', 'touch' or 'pen'). pointerdown comes before mousedown and
    // click, so it is known when the click is handled. A phone's second tap comes as click detail 2, and only a touch may open on that.
    this.pointerType = '';
    this.frame.addEventListener('pointerdown', (e) => { this.pointerType = e.pointerType; });
    this.frame.addEventListener('mousedown', (e) => this.onFrameDown(e));
    this.frame.addEventListener('click', (e) => this.onFrameClick(e));
    this.openBtn = openButton();
    this.openBtn.addEventListener('click', (e) => {
      // The button's own click: it opens the picture and goes no further, so the frame and the editor do not see it.
      e.preventDefault();
      e.stopPropagation();
      this.open();
    });
    // The comment marks: the dots in the top-left corner, the pins on the picture, and the tools in the bottom-left corner.
    this.marksKey = '';
    this.dots = el('div', 'doc-pic-dots');
    this.pinLayer = el('div', 'doc-pic-pins');
    this.pinMode = false;
    // Set when the press that placed a pin is going on, so its mousedown and click do not open the picture or select it.
    this.pinPress = false;
    this.outsideDown = (e) => {
      if (!this.dom.contains(e.target)) this.endPin();
    };
    this.tools = el('div', 'doc-pic-tools');
    this.tools.setAttribute('role', 'toolbar');
    this.tools.setAttribute('aria-label', 'Picture comment tools');
    this.commentBtn = pins.toolButton('Comment', 'Comment on this picture');
    this.commentBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.comment(null);
    });
    this.pinBtn = pins.toolButton('Pin', 'Pin a comment');
    this.pinBtn.setAttribute('aria-pressed', 'false');
    this.pinBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.pinMode) this.endPin();
      else this.startPin();
    });
    this.tools.append(this.commentBtn, this.pinBtn);
    this.frame.addEventListener('pointerdown', (e) => this.onPress(e), true);
    this.frame.append(this.img, this.svg, this.openBtn, this.dots, this.pinLayer, this.tools);
    this.bar = this.buildBar();
    this.dom.append(this.frame, this.bar);
    views.set(this.dom, this);
    pins.registerMarks(this.dom, this);
    this.sync();
  }

  /**
   * Draws the comment marks the marks plugin gives this picture: a dot for each comment, and a numbered pin for each pin. A list
   * that is the same as the last one is not drawn again.
   */
  setMarks(list) {
    const key = pins.marksKey(list);
    if (key === this.marksKey) return;
    this.marksKey = key;
    const m = pins.buildMarks(list);
    this.dots.replaceChildren(...m.dots);
    this.pinLayer.replaceChildren(...m.pins);
  }

  /**
   * Asks the UI for a comment on this picture: the whole picture (pt null), or a pin at pt ({ x, y }, 0 to 1 of the picture).
   */
  comment(pt) {
    if (typeof this.options.onPictureComment === 'function') this.options.onPictureComment(this.node.attrs.bid, pt);
  }

  /**
   * Starts pin mode: the next click on the picture places a pin. Not while the picture is being drawn on.
   */
  startPin() {
    if (this.pinMode || this.isDrawing || !this.editor.isEditable) return;
    this.pinMode = true;
    this.dom.classList.add('pinning');
    this.pinBtn.setAttribute('aria-pressed', 'true');
    // A press anywhere else ends pin mode.
    document.addEventListener('pointerdown', this.outsideDown, true);
  }

  /**
   * Ends pin mode, if it is on.
   */
  endPin() {
    if (!this.pinMode) return;
    this.pinMode = false;
    this.dom.classList.remove('pinning');
    this.pinBtn.setAttribute('aria-pressed', 'false');
    document.removeEventListener('pointerdown', this.outsideDown, true);
  }

  /**
   * A press on the picture (captured before the picture's own handlers see it). In pin mode a press on the picture places a
   * pin there; the press goes no further, so it is not a stroke, a selection or a click that opens the picture.
   */
  onPress(e) {
    this.pinPress = false;
    if (!this.pinMode || e.button !== 0 || pins.isControl(e.target)) return;
    const pt = pins.pinPoint(e, this.img, 0);
    if (!pt) return;
    e.preventDefault();
    e.stopPropagation();
    this.pinPress = true;
    this.endPin();
    this.comment(pt);
  }

  /**
   * The draw bar: the tool buttons, the colour swatches, the width slider, Undo and Done. It stays hidden until draw mode starts.
   */
  buildBar() {
    const bar = el('div', 'doc-draw-bar');
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Drawing tools');
    bar.hidden = true;
    this.toolButtons = [];
    this.swatchButtons = [];
    const button = (label, attrs, onClick) => {
      const b = el('button');
      b.type = 'button';
      b.textContent = label;
      for (const k of Object.keys(attrs)) b.setAttribute(k, attrs[k]);
      b.addEventListener('click', (e) => {
        e.preventDefault();
        onClick();
      });
      return b;
    };
    for (const [key, label] of TOOLS) {
      const b = button(label, { 'data-tool': key }, () => {
        this.tool = key;
        this.syncBar();
      });
      this.toolButtons.push(b);
      bar.append(b);
    }
    strokesLib.COLOURS.forEach((c, i) => {
      const b = button('', { 'data-color': c, 'aria-label': strokesLib.COLOUR_NAMES[i] }, () => {
        this.color = c;
        this.syncBar();
      });
      b.style.background = c;
      this.swatchButtons.push(b);
      bar.append(b);
    });
    // The width of the next stroke (the same range as the full-size viewer's). It is read when a stroke starts.
    const width = el('input', 'doc-draw-width');
    width.type = 'range';
    width.min = String(strokesLib.WIDTH_MIN);
    width.max = String(strokesLib.WIDTH_MAX);
    width.step = String(strokesLib.WIDTH_STEP);
    width.value = String(this.width);
    width.setAttribute('aria-label', 'Pen width');
    width.title = 'Pen width';
    width.addEventListener('input', () => {
      this.width = Number(width.value) || strokesLib.DEFAULT_WIDTH;
    });
    bar.append(width);
    bar.append(button('Undo', { 'data-act': 'undo' }, () => this.undo()));
    bar.append(button('Redo', { 'data-act': 'redo' }, () => this.redo()));
    bar.append(button('Done', { 'data-act': 'done' }, () => this.endDraw()));
    return bar;
  }

  /**
   * Shows which tool and colour are chosen.
   */
  syncBar() {
    for (const b of this.toolButtons) b.setAttribute('aria-pressed', String(b.getAttribute('data-tool') === this.tool));
    for (const b of this.swatchButtons) {
      b.setAttribute('aria-pressed', String(b.getAttribute('data-color') === this.color));
    }
  }

  /**
   * Brings the screen in line with the node: the picture, its size, its strokes and draw mode.
   */
  sync() {
    const a = this.node.attrs;
    const w = positive(a.w, 1);
    const h = positive(a.h, 1);
    const aspect = h / w;
    if (a.bid) this.dom.setAttribute('data-bid', a.bid);
    else this.dom.removeAttribute('data-bid');
    if (a.by) this.dom.setAttribute('data-by', a.by);
    else this.dom.removeAttribute('data-by');
    this.img.width = w;
    this.img.height = h;
    this.img.alt = a.alt || '';
    this.dom.classList.toggle('doc-img-animated', Boolean(a.animated));
    if (a.asset !== this.loadedAsset) this.loadImage(a.asset);
    this.svg.setAttribute('viewBox', `0 0 1 ${aspect}`);
    this.drawStrokes(Array.isArray(a.strokes) ? a.strokes : [], aspect);
    this.syncDrawState();
  }

  /**
   * Redraws the stroke layer: one element per stroke, and the stroke being drawn at the end, if there is one.
   */
  drawStrokes(list, aspect) {
    while (this.svg.firstChild) this.svg.removeChild(this.svg.firstChild);
    for (const s of list) {
      const e = strokeElement(s, aspect);
      if (e) this.svg.append(e);
    }
    if (this.previewEl) this.svg.append(this.previewEl);
  }

  /**
   * Shows draw mode or hides it: the class on the figure, the bar, and the pointer handling on the stroke layer.
   */
  syncDrawState() {
    this.dom.classList.toggle('drawing', this.isDrawing);
    this.bar.hidden = !this.isDrawing;
    this.syncBar();
  }

  /**
   * Loads the picture from its asset id. The src is set once the URL comes back, and only if this asset is still the one
   * the node has, so a late answer never puts an old picture in.
   */
  loadImage(asset) {
    this.loadedAsset = asset;
    const token = ++this.loadToken;
    this.img.removeAttribute('src');
    this.dom.classList.toggle('doc-img-missing', !asset);
    const getUrl = this.options.getAssetUrl;
    if (!asset || typeof getUrl !== 'function') return;
    let p;
    try {
      p = Promise.resolve(getUrl(asset));
    } catch (e) {
      p = Promise.reject(e);
    }
    p.then((url) => {
      if (token !== this.loadToken || !url) return;
      this.img.src = url;
      this.dom.classList.remove('doc-img-missing');
    }).catch(() => {
      if (token === this.loadToken) this.dom.classList.add('doc-img-missing');
    });
  }

  /**
   * Tells the UI that draw mode started or ended for this picture.
   */
  notify(name) {
    if (this.options.onImageAction) this.options.onImageAction(name, this.node.attrs.bid);
  }

  /**
   * Starts draw mode on this picture. A picture already in draw mode from another view is ended first.
   */
  startDraw() {
    if (this.isDrawing) return true;
    if (!this.editor.isEditable || !canMarkUp(this.node.attrs)) return false;
    this.endPin();
    if (drawing && drawing !== this) drawing.endDraw();
    drawing = this;
    this.isDrawing = true;
    this.syncDrawState();
    this.notify('draw-start');
    return true;
  }

  /**
   * Ends draw mode and drops any stroke still in progress. Nothing is lost: finished strokes are already in the doc.
   */
  endDraw() {
    if (!this.isDrawing) return;
    this.isDrawing = false;
    this.pending = null;
    this.clearPreview();
    if (drawing === this) drawing = null;
    this.syncDrawState();
    this.notify('draw-end');
  }

  /**
   * Takes the stroke being drawn off the screen.
   */
  clearPreview() {
    if (this.previewEl && this.previewEl.parentNode) this.previewEl.parentNode.removeChild(this.previewEl);
    this.previewEl = null;
  }

  /**
   * The strokes the node has now.
   */
  currentStrokes() {
    return Array.isArray(this.node.attrs.strokes) ? this.node.attrs.strokes : [];
  }

  /**
   * Sets the strokes of this picture in one transaction. The node is found again by position, so the change lands
   * on the right block even after other edits.
   */
  commit(list) {
    const pos = this.getPos();
    if (typeof pos !== 'number') return;
    const node = this.editor.state.doc.nodeAt(pos);
    if (!node || node.type.name !== 'docImage') return;
    const tr = this.editor.state.tr.setNodeMarkup(pos, undefined, Object.assign({}, node.attrs, { strokes: list }));
    this.editor.view.dispatch(tr);
  }

  /**
   * Takes off the last stroke, which is what Undo in the draw bar does.
   */
  undo() {
    const now = this.currentStrokes();
    if (!now.length) return;
    this.redone.push(now[now.length - 1]);
    this.commit(strokesLib.withoutLastStroke(now));
  }

  /**
   * Puts back the stroke Undo took off last, which is what Redo in the draw bar does. Nothing happens when there is none.
   */
  redo() {
    const s = this.redone.pop();
    if (!s) return;
    this.commit(strokesLib.withStroke(this.currentStrokes(), s));
  }

  /**
   * A 0..1 point on the picture from a pointer event.
   */
  pointOf(e) {
    return strokesLib.normalisePoint(e.clientX, e.clientY, this.svg.getBoundingClientRect());
  }

  /**
   * The stroke as it is now, before it is checked: what the preview shows and what is committed on pointer up. A pen
   * stroke is its points so far. An arrow runs from its start to the end point, and a box spans the two corners.
   */
  draftOf(p, end) {
    const c = this.color;
    const w = this.width;
    if (p.tool === 'pen') return { k: 'pen', c, w, p: p.pts.slice() };
    const to = end || p.start;
    if (p.tool === 'arrow') return { k: 'arrow', c, w, a: [p.start[0], p.start[1], to[0], to[1]] };
    return { k: 'box', c, w, r: rectFrom(p.start, to) };
  }

  /**
   * Redraws the stroke layer with the preview of the stroke in progress at the end.
   */
  showPreview(p) {
    this.clearPreview();
    this.previewEl = strokeElement(this.draftOf(p, p.last), this.aspect());
    this.drawStrokes(this.currentStrokes(), this.aspect());
  }

  /**
   * Starts a stroke on pointer down. Only the main button starts one.
   */
  onDown(e) {
    if (!this.isDrawing || e.button !== 0) return;
    const p = this.pointOf(e);
    if (!p) return;
    e.preventDefault();
    this.svg.setPointerCapture(e.pointerId);
    this.pending = { pointerId: e.pointerId, tool: this.tool, start: p, pts: [p], last: p };
    this.showPreview(this.pending);
  }

  /**
   * The picture's height over width, as the stroke layer uses it.
   */
  aspect() {
    return pictureAspect(this.node.attrs.w, this.node.attrs.h);
  }

  /**
   * Moves the stroke in progress on pointer move, and redraws its preview.
   */
  onMove(e) {
    const p = this.pending;
    if (!p || e.pointerId !== p.pointerId) return;
    const pt = this.pointOf(e);
    if (!pt) return;
    p.last = pt;
    if (p.tool === 'pen') p.pts.push(pt);
    this.showPreview(p);
  }

  /**
   * Ends the stroke on pointer up (or cancel). The stroke is checked and, if it can be drawn, added in one transaction.
   */
  onUp(e, cancelled) {
    const p = this.pending;
    if (!p || e.pointerId !== p.pointerId) return;
    const end = cancelled ? null : (this.pointOf(e) || p.last);
    this.pending = null;
    this.clearPreview();
    if (this.svg.hasPointerCapture && this.svg.hasPointerCapture(e.pointerId)) {
      this.svg.releasePointerCapture(e.pointerId);
    }
    if (end) {
      const raw = this.draftOf(p, end);
      if (p.tool === 'pen') raw.p = p.pts.concat([end]);
      const stroke = strokesLib.normaliseStroke(raw);
      if (stroke) {
        this.redone = [];
        this.commit(strokesLib.withStroke(this.currentStrokes(), stroke));
        return;
      }
    }
    this.drawStrokes(this.currentStrokes(), this.aspect());
  }

  /**
   * Notes whether this picture is the one selected when a press on it starts. Runs before the editor sees the press, so
   * it still reads the selection from before this click. Only the main button counts, and the open button does not.
   */
  onFrameDown(e) {
    this.wasSelected = e.button === 0 && !this.pinPress && !this.openBtn.contains(e.target) && this.isSelected();
  }

  /**
   * Opens the picture full size on a click that qualifies (see shouldOpenOnClick). The first click only selects the
   * picture, as before; the second one opens it. A click on a mark or a tool, or the click that placed a pin, opens nothing.
   */
  onFrameClick(e) {
    const wasSelected = this.wasSelected;
    this.wasSelected = false;
    const pinned = this.pinPress;
    this.pinPress = false;
    if (pinned || pins.isControl(e.target)) return;
    const touch = this.pointerType === 'touch';
    if (shouldOpenOnClick({ detail: e.detail, wasSelected, drawing: this.isDrawing, touch })) this.open();
  }

  /**
   * True when the editor's selection is this picture as a whole: a node selection on its block.
   */
  isSelected() {
    const sel = this.editor.state.selection;
    const pos = this.getPos();
    return Boolean(sel.node) && sel.node.type.name === 'docImage' && typeof pos === 'number' && sel.from === pos;
  }

  /**
   * Asks the UI to show this picture full size, with its asset id, alt text, block id, size and strokes (see pictureInfo).
   * Nothing happens for a picture with no asset, or when the UI gave no handler.
   */
  open() {
    const a = this.node.attrs;
    if (!a.asset || typeof this.options.onImageOpen !== 'function') return;
    this.options.onImageOpen(pictureInfo(Object.assign({}, a, { strokes: this.currentStrokes() })));
  }

  /**
   * The editor does not treat clicks and drags on the draw bar, on the open button, or on the stroke layer while drawing,
   * as editing.
   */
  stopEvent(event) {
    const t = event.target;
    if (this.pinMode) return true;
    return this.bar.contains(t) || this.openBtn.contains(t) || this.tools.contains(t) || this.dots.contains(t)
      || this.pinLayer.contains(t) || (this.isDrawing && this.svg.contains(t));
  }

  /**
   * The picture has no editable text, so DOM changes inside it are not the editor's business.
   */
  ignoreMutation() {
    return true;
  }

  /**
   * The node was changed by the editor (new strokes, a new picture, a new size). The view follows it.
   */
  update(node) {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.sync();
    return true;
  }

  /**
   * The picture was removed from the doc. Draw mode ends with it.
   */
  destroy() {
    if (this.isDrawing) this.endDraw();
    this.endPin();
    this.loadToken += 1;
    views.delete(this.dom);
  }
}

/**
 * Whether a click opens the picture full size. A plain single click (detail 1) on a picture that was already selected
 * when the press started counts, and never while the picture is in draw mode. A mouse double-click (detail 2) never
 * opens it, so it can still start draw mode. On a touch screen the second quick tap comes as detail 2, so a touch
 * counts that too: the phone's two taps open the picture the same way the desktop's two clicks do.
 */
function shouldOpenOnClick({ detail, wasSelected, drawing, touch }) {
  return (detail === 1 || (Boolean(touch) && detail === 2)) && Boolean(wasSelected) && !drawing;
}

/**
 * Starts draw mode on the picture whose figure element this is. Returns false if there is no such picture.
 */
function startDrawOn(dom) {
  const v = dom ? views.get(dom) : null;
  return v ? v.startDraw() : false;
}

/**
 * Ends draw mode on whichever picture is in it, if any.
 */
function endActiveDraw() {
  if (drawing) drawing.endDraw();
}

const DocImage = Node.create({
  name: 'docImage',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,
  addOptions() {
    return { getAssetUrl: null, onImageAction: null, onImageOpen: null, onPictureComment: null };
  },
  addAttributes() {
    return {
      asset: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-asset'),
        renderHTML: (attrs) => (attrs.asset ? { 'data-asset': attrs.asset } : {}),
      },
      w: {
        default: 1,
        parseHTML: (el) => positive(el.getAttribute('data-w'), 1),
        renderHTML: (attrs) => ({ 'data-w': attrs.w }),
      },
      h: {
        default: 1,
        parseHTML: (el) => positive(el.getAttribute('data-h'), 1),
        renderHTML: (attrs) => ({ 'data-h': attrs.h }),
      },
      alt: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-alt') || '',
        renderHTML: (attrs) => (attrs.alt ? { 'data-alt': attrs.alt } : {}),
      },
      animated: {
        default: false,
        parseHTML: (el) => el.getAttribute('data-animated') === 'true',
        renderHTML: (attrs) => (attrs.animated ? { 'data-animated': 'true' } : {}),
      },
      strokes: {
        default: [],
        parseHTML: (el) => {
          let list = [];
          try {
            list = JSON.parse(el.getAttribute('data-strokes') || '[]');
          } catch (e) {
            list = [];
          }
          return strokesLib.normaliseStrokes(list);
        },
        renderHTML: (attrs) => ({ 'data-strokes': JSON.stringify(attrs.strokes || []) }),
      },
    };
  },
  parseHTML() {
    return [{ tag: 'figure.doc-img[data-asset]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return ['figure', mergeAttributes({ class: 'doc-img' }, HTMLAttributes),
      ['img', { alt: (node.attrs && node.attrs.alt) || '' }]];
  },
  addNodeView() {
    const options = this.options;
    return ({ node, getPos, editor }) => new ImageView({ node, getPos, editor, options });
  },
});

module.exports = {
  DocImage,
  startDrawOn,
  endActiveDraw,
  arrowPath,
  penPath,
  strokeElement,
  pictureAspect,
  pictureInfo,
  canMarkUp,
  shouldOpenOnClick,
};
