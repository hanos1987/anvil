'use strict';
// The entry point of the shared doc editor. The bundle (app/renderer/doc-editor.js) exposes this file as window.AnvilDocEditor.
// create() mounts a TipTap editor in one element and returns a handle the UI drives: read and replace the blocks, apply
// remote ops without losing the cursor, run formatting commands, and report selection and local changes. The pure parts
// (blocks, strokes) live in their own files so the tests can load them without a browser. The full-size picture viewer
// (app/renderer/viewer.js) uses the stroke helpers from the bundle's `strokes` export, so its marks match the doc's.

const { Editor } = require('@tiptap/core');
const { createTable } = require('@tiptap/extension-table');
const { EditorState, TextSelection } = require('@tiptap/pm/state');
const { Fragment, Slice } = require('@tiptap/pm/model');
const blocks = require('./blocks.js');
const strokesLib = require('./strokes.js');
const pins = require('./pins.js');
const { buildExtensions, HIGHLIGHT_COLOURS, TOP_LEVEL, trailingParagraph } = require('./extensions.js');
const { startDrawOn, endActiveDraw, strokeElement, pictureAspect } = require('./image-node.js');
const { refreshFolderCards } = require('./folder-node.js');
const { CSS } = require('./style.js');
const { version } = require('../../package.json');

const STYLE_ID = 'anvil-doc-editor-style';
const BID_RE = /^[A-Za-z0-9_-]{1,24}$/;

/**
 * Puts the editor stylesheet into the page once. A page that has no document to add it to just goes without.
 */
function injectStyle() {
  try {
    if (document.getElementById(STYLE_ID)) return;
    const s = document.createElement('style');
    s.id = STYLE_ID;
    s.textContent = CSS;
    document.head.appendChild(s);
  } catch (e) {
    // The editor still works without the extra styles.
  }
}

/**
 * The ProseMirror node for a JSON node, or null when the JSON is not valid for the schema.
 */
function nodeOf(schema, json) {
  try {
    const node = schema.nodeFromJSON(json);
    node.check();
    return node;
  } catch (e) {
    return null;
  }
}

/**
 * The block list as the doc is given to the editor: every block has an id that is unique, and invalid nodes are dropped.
 * An id that is missing or used before gets a fresh one. Returns the ProseMirror node for each block too.
 */
function prepareBlocks(schema, list) {
  const used = new Set();
  for (const b of list || []) {
    if (b && BID_RE.test(b.id || '')) used.add(b.id);
  }
  const seen = new Set();
  const out = [];
  for (const b of list || []) {
    if (!b || !b.node) continue;
    let id = BID_RE.test(b.id || '') ? b.id : null;
    if (!id || seen.has(id)) id = blocks.freshBlockId(used);
    const json = blocks.withBid(b.node, id);
    const node = nodeOf(schema, json);
    if (!node) continue;
    seen.add(id);
    out.push({ id, json, node });
  }
  return out;
}

/**
 * The top-level block with this id: its position in the doc and its node. Null when no block has the id.
 */
function findTop(doc, id) {
  let found = null;
  doc.forEach((node, pos) => {
    if (!found && node.attrs.bid === id) found = { pos, node };
  });
  return found;
}

/**
 * Where a put with `after` goes in the doc, as a position. Null means the block keeps its place: its own id, or an
 * unknown `after` for a block that already exists. An unknown `after` for a new block means the end of the doc.
 */
function placeAfter(doc, after, selfId, exists) {
  if (after === null) return 0;
  if (after === selfId) return null;
  const target = findTop(doc, after);
  if (target) return target.pos + target.node.nodeSize;
  return exists ? null : doc.content.size;
}

/**
 * Turns a selection into the info the UI shows its toolbar from. It is a small object, made on every change.
 */
function selectionInfo(editor) {
  const state = editor.state;
  const sel = state.selection;
  let heading = 0;
  for (let l = 1; l <= 3; l += 1) {
    if (editor.isActive('heading', { level: l })) heading = l;
  }
  const imageBid = sel.node && sel.node.type.name === 'docImage' ? sel.node.attrs.bid : null;
  return {
    empty: sel.empty,
    bold: editor.isActive('bold'),
    italic: editor.isActive('italic'),
    strike: editor.isActive('strike'),
    highlight: editor.getAttributes('highlight').color || null,
    comment: editor.getAttributes('comment').cid || null,
    heading,
    bullet: editor.isActive('bulletList'),
    ordered: editor.isActive('orderedList'),
    task: editor.isActive('taskList'),
    table: editor.isActive('table'),
    tableCell: editor.isActive('tableCell') || editor.isActive('tableHeader'),
    imageBid,
    canUndo: editor.can().undo(),
    canRedo: editor.can().redo(),
    text: sel.empty ? '' : state.doc.textBetween(sel.from, sel.to, '\n'),
  };
}

/**
 * Reads the selection the browser shows into the editor's state, now. ProseMirror learns of a selection move only from the
 * browser's selectionchange event, which can come after the next key or click. A key or a command that ran in that gap
 * worked on the old range: Enter after a toolbar Bold, End and Enter deleted the words that were no longer selected. Typed
 * text the browser has not reported yet is read in the same go. Does nothing while the editor has no focus or is composing.
 * The domObserver is ProseMirror's own reader of the DOM; it is not in its public types, so the call is checked first.
 */
function syncLiveSelection(view) {
  const observer = view && view.domObserver;
  if (!observer || typeof observer.flush !== 'function' || view.composing) return;
  observer.forceFlush();
  observer.flush();
}

/**
 * Copies text to the clipboard with the browser's own clipboard API. Does nothing when the API is not there.
 */
function copyText(text) {
  if (!text || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return;
  navigator.clipboard.writeText(text).catch(() => {});
}

/**
 * A PNG blob of a picture, drawn through a canvas. The picture is not changed.
 */
function toPngBlob(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('Picture could not be drawn'));
        return;
      }
      ctx.drawImage(img, 0, 0);
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Picture could not be encoded'))), 'image/png');
    };
    img.onerror = () => reject(new Error('Picture could not be read'));
    img.src = url;
  });
}

/**
 * Creates the editor in options.element and returns its handle. Options: blocks and comments (the doc at load), getAssetUrl
 * (asset id to a URL), onChange(blocks, ops) after each local change, onSelection(info) after each transaction,
 * onImageAction(name, bid) for 'draw-start' and 'draw-end', onImageOpen({ asset, alt, bid, w, h, strokes }) when a picture
 * is opened full size (its corner button, or a second click on it), onImageFiles(files, pos) for pictures
 * pasted or dropped in, getFolder(folderId) for a folder block (a promise of { id, label, path, count }, or null when the
 * doc no longer has the folder), and onFolderOpen(folder) when a folder block is clicked. getVideoUrl(asset) gives the
 * address a video block plays from (synchronous). onPictureComment(bid, pin) when the owner asks for a comment on a picture or video:
 * the whole picture (pin null), or a pin at pin ({ x, y }, 0 to 1 of the picture), from the picture's own tools or its menu.
 */
function create(options) {
  const o = options || {};
  injectStyle();
  const commentsRef = { comments: o.comments || {} };
  // The ids of the empty paragraphs the editor added at the end of the doc that the owner has not typed in yet. They are kept out
  // of the changes sent to the server (see syncableBlocks in blocks.js).
  const placeholders = new Set();
  const editor = new Editor({
    element: o.element,
    extensions: buildExtensions({
      getAssetUrl: o.getAssetUrl,
      onImageAction: o.onImageAction,
      onImageOpen: o.onImageOpen,
      onImageFiles: o.onImageFiles,
      onTrailingAdd: (bid) => placeholders.add(bid),
      getComments: () => commentsRef.comments,
      getFolder: o.getFolder,
      onFolderOpen: o.onFolderOpen,
      getVideoUrl: o.getVideoUrl,
      onPictureComment: o.onPictureComment,
    }),
    content: '',
    editorProps: { attributes: { 'aria-label': 'Shared doc', role: 'textbox' } },
  });
  const schema = editor.state.schema;
  let baseline = [];
  let destroyed = false;

  // A key press reads the live selection first, before ProseMirror handles the key (see syncLiveSelection).
  editor.view.dom.addEventListener('keydown', () => syncLiveSelection(editor.view), true);

  /**
   * The current doc as a list of blocks: { id, node, by }, with node as ProseMirror JSON.
   */
  function getBlocks() {
    const out = [];
    editor.state.doc.forEach((node) => {
      out.push({ id: node.attrs.bid, node: node.toJSON(), by: node.attrs.by || blocks.DEFAULT_BY });
    });
    return out;
  }

  /**
   * Shows the selection info to the UI.
   */
  function emitSelection() {
    if (destroyed || typeof o.onSelection !== 'function') return;
    o.onSelection(selectionInfo(editor));
  }

  /**
   * Replaces the whole doc with the given blocks. The undo history starts again, and no change is reported as local.
   */
  function setBlocks(list) {
    let prepared = prepareBlocks(schema, list);
    if (!prepared.length) prepared = prepareBlocks(schema, [{ node: { type: 'paragraph' } }]);
    const doc = schema.topNodeType.create(null, prepared.map((p) => p.node));
    placeholders.clear();
    editor.view.updateState(EditorState.create({ doc, plugins: editor.state.plugins }));
    baseline = getBlocks();
    emitSelection();
  }

  /**
   * Applies remote put and del ops to the doc in one remote transaction. Only the blocks the ops name are touched, the
   * selection is mapped as usual, and skipIds keeps the local copy of any block the user is typing in.
   */
  function applyRemote(ops, opts) {
    const skip = new Set((opts && opts.skipIds) || []);
    const tr = editor.state.tr;
    for (const op of ops || []) {
      if (!op || !op.id) continue;
      if (op.op === 'del') {
        const f = findTop(tr.doc, op.id);
        if (f) tr.delete(f.pos, f.pos + f.node.nodeSize);
        continue;
      }
      if (op.op !== 'put' || !op.node || skip.has(op.id)) continue;
      const node = nodeOf(schema, blocks.withBid(op.node, op.id));
      if (!node) continue;
      const found = findTop(tr.doc, op.id);
      const at = 'after' in op ? placeAfter(tr.doc, op.after, op.id, !!found) : (found ? null : tr.doc.content.size);
      if (found) {
        const size = found.node.nodeSize;
        if (at === null || (at >= found.pos && at <= found.pos + size)) {
          tr.replaceWith(found.pos, found.pos + size, node);
        } else {
          // The block moves: 'at' is outside its old span, so it only shifts when the old span is cut out.
          const dest = at > found.pos ? at - size : at;
          tr.delete(found.pos, found.pos + size);
          tr.insert(dest, node);
        }
      } else {
        tr.insert(at, node);
      }
    }
    if (tr.doc.childCount === 0) tr.insert(0, schema.nodes.paragraph.create());
    tr.setMeta('remote', true);
    tr.setMeta('addToHistory', false);
    editor.view.dispatch(tr);
    baseline = blocks.syncableBlocks(getBlocks(), placeholders);
  }

  /**
   * Runs a command on the selection, in a chain that first gives the editor focus.
   */
  function chain() {
    return editor.chain().focus();
  }

  /**
   * Puts a new top-level block at a position of the doc. When it lands at the end of the doc, an empty paragraph follows
   * it so the user can keep typing; that paragraph is a placeholder, like the one TrailingBlock keeps, and is not sent until
   * The owner types in it. caretInside (a position inside the new block) moves the cursor there. Returns the new block's id.
   */
  function insertAt(at, block, caretInside) {
    const state = editor.state;
    const tr = state.tr.insert(at, block);
    let caret = caretInside === undefined ? null : at + caretInside;
    if (at >= state.doc.content.size) {
      const filler = trailingParagraph(schema, tr.doc);
      tr.insert(at + block.nodeSize, filler);
      placeholders.add(filler.attrs.bid);
      caret = at + block.nodeSize + 1;
    }
    if (caret !== null) tr.setSelection(TextSelection.create(tr.doc, caret));
    editor.view.dispatch(tr);
    const node = editor.state.doc.nodeAt(at);
    return node && node.attrs.bid ? node.attrs.bid : null;
  }

  /**
   * Puts a new top-level block after the current one (or after the selected picture), as insertAt does for that place.
   * Returns the new block's id.
   */
  function insertAfterCurrent(block, caretInside) {
    const sel = editor.state.selection;
    let at;
    if (sel.node) at = sel.to;
    else at = sel.$from.depth >= 1 ? sel.$from.after(1) : sel.$from.pos;
    return insertAt(at, block, caretInside);
  }

  /**
   * A new picture block from the asset info the UI gives. Strokes start empty. An animated picture is marked so.
   */
  function imageNode(info) {
    return schema.nodes.docImage.create({
      asset: info.asset,
      w: info.w,
      h: info.h,
      alt: info.alt || '',
      animated: !!info.animated,
      strokes: [],
    });
  }

  /**
   * A new video block from the asset the UI uploaded: no caption, and autoplay off.
   */
  function videoNode(info) {
    return schema.nodes.video.create({ asset: info.asset, caption: '', autoplay: false });
  }

  /**
   * The docImage block with this id: its position and node. Null when the id is not a picture in the doc.
   */
  function imageBlock(bid) {
    const f = findTop(editor.state.doc, bid);
    return f && f.node.type.name === 'docImage' ? f : null;
  }

  const commands = {
    bold: () => chain().toggleBold().run(),
    italic: () => chain().toggleItalic().run(),
    strike: () => chain().toggleStrike().run(),
    heading: (level) => (level ? chain().setHeading({ level }).run() : chain().setParagraph().run()),
    bullet: () => chain().toggleBulletList().run(),
    ordered: () => chain().toggleOrderedList().run(),
    task: () => chain().toggleTaskList().run(),
    highlight: (color) => {
      if (color === null || color === undefined) return chain().unsetHighlight().run();
      if (!HIGHLIGHT_COLOURS.includes(color)) return false;
      return chain().setHighlight({ color }).run();
    },
    // A comment on the selection. On words it marks them: the result is { bid: null, text }. On a picture or a video that is
    // selected as a whole, it marks nothing (a picture has no words): the result is { bid, text: '' }, and the caller makes the
    // record with the picture as its place. False when there is nothing to comment on.
    comment: (cid) => {
      const sel = editor.state.selection;
      if (!cid) return false;
      const target = pins.pictureTarget(sel);
      if (target) return { bid: target.bid, text: '' };
      if (sel.empty) return false;
      const text = editor.state.doc.textBetween(sel.from, sel.to, '\n');
      chain().setMark('comment', { cid }).run();
      return { bid: null, text };
    },
    uncomment: (cid) => {
      const markType = schema.marks.comment;
      const tr = editor.state.tr;
      const hits = [];
      editor.state.doc.descendants((node, pos) => {
        if (!node.isText) return;
        const m = node.marks.find((x) => x.type === markType && x.attrs.cid === cid);
        if (m) hits.push({ from: pos, to: pos + node.nodeSize, mark: m });
      });
      for (const h of hits) tr.removeMark(h.from, h.to, h.mark);
      if (hits.length) editor.view.dispatch(tr);
    },
    table: (rows, cols) => {
      const r = Math.max(1, Math.min(20, Math.floor(Number(rows)) || 3));
      const c = Math.max(1, Math.min(10, Math.floor(Number(cols)) || 3));
      // The cursor goes into the first cell: table, row, cell, then the paragraph in it.
      return insertAfterCurrent(createTable(schema, r, c, true), 4);
    },
    image: (info) => insertAfterCurrent(imageNode(info || {})),
    // A blank sketch picture (info: its asset, w and h, as the UI uploaded it). It goes in after the block with afterBid, or
    // after the caret's block when afterBid is null, and opens in draw mode at once. Returns the new block's id, or null.
    canvas: (info, afterBid) => {
      const block = imageNode(info || {});
      const f = afterBid ? findTop(editor.state.doc, afterBid) : null;
      const bid = f ? insertAt(f.pos + f.node.nodeSize, block) : insertAfterCurrent(block);
      if (bid) commands.drawImage(bid);
      return bid;
    },
    video: (info) => insertAfterCurrent(videoNode(info || {})),
    // A folder block that names a linked folder. atEnd puts it at the end of the doc (for a doc the caret never was in).
    folder: (folderId, atEnd) => {
      const block = schema.nodes.folderLink.create({ folderId });
      if (atEnd) return insertAt(editor.state.doc.content.size, block);
      return insertAfterCurrent(block);
    },
    undo: () => editor.commands.undo(),
    redo: () => editor.commands.redo(),
    selectAll: () => editor.commands.selectAll(),
    cutSelection: () => {
      editor.commands.focus();
      let ok = false;
      try {
        ok = document.execCommand('cut');
      } catch (e) {
        ok = false;
      }
      if (!ok && !editor.state.selection.empty) {
        const sel = editor.state.selection;
        copyText(editor.state.doc.textBetween(sel.from, sel.to, '\n'));
        editor.commands.deleteSelection();
      }
    },
    copySelection: () => {
      editor.commands.focus();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch (e) {
        ok = false;
      }
      if (!ok && !editor.state.selection.empty) {
        const sel = editor.state.selection;
        copyText(editor.state.doc.textBetween(sel.from, sel.to, '\n'));
      }
    },
    pastePlain: (text) => {
      const s = text === null || text === undefined ? '' : String(text);
      if (!s) return;
      const paras = s.split(/\r?\n/).map((line) => schema.nodes.paragraph.create(null, line ? schema.text(line) : null));
      // Open at both ends, so the first and last lines join the text around the cursor and nothing picks up a format.
      const tr = editor.state.tr.replaceSelection(new Slice(Fragment.fromArray(paras), 1, 1));
      editor.view.dispatch(tr);
    },
    drawImage: (bid) => {
      const f = imageBlock(bid);
      if (!f) return false;
      const dom = editor.view.nodeDOM(f.pos);
      return startDrawOn(dom);
    },
    endDraw: () => endActiveDraw(),
    // Sets the strokes of a picture in one transaction (the full-size viewer saves its marks this way). The list is checked
    // and tidied first. Returns false when the block is not a picture in the doc any more.
    setStrokes: (bid, list) => {
      const f = imageBlock(bid);
      if (!f || !editor.isEditable) return false;
      const strokes = strokesLib.normaliseStrokes(list);
      editor.view.dispatch(editor.state.tr.setNodeMarkup(f.pos, undefined, Object.assign({}, f.node.attrs, { strokes })));
      return true;
    },
    replaceImage: (bid, info) => {
      const f = imageBlock(bid);
      if (!f || !info) return;
      const attrs = Object.assign({}, f.node.attrs, { asset: info.asset, w: info.w, h: info.h, animated: !!info.animated, strokes: [] });
      editor.view.dispatch(editor.state.tr.setNodeMarkup(f.pos, undefined, attrs));
    },
    deleteBlock: (bid) => {
      const f = findTop(editor.state.doc, bid);
      if (!f) return;
      const tr = editor.state.tr.delete(f.pos, f.pos + f.node.nodeSize);
      if (tr.doc.childCount === 0) tr.insert(0, schema.nodes.paragraph.create());
      editor.view.dispatch(tr);
    },
    copyImage: async (bid) => {
      const f = imageBlock(bid);
      if (!f) throw new Error('No picture with that id');
      const clip = navigator.clipboard;
      if (!clip || typeof clip.write !== 'function' || typeof ClipboardItem === 'undefined') {
        throw new Error('Copying pictures is not available here');
      }
      if (typeof o.getAssetUrl !== 'function') throw new Error('Pictures cannot be loaded here');
      const url = await o.getAssetUrl(f.node.attrs.asset);
      const png = await toPngBlob(url);
      await clip.write([new ClipboardItem({ 'image/png': png })]);
    },
    focus: () => editor.commands.focus(),
  };
  // Every command runs on the live selection: the browser's selection is read into the editor first (see syncLiveSelection),
  // so a toolbar button or a menu item acts on the words the user sees.
  const cmd = {};
  for (const name of Object.keys(commands)) {
    cmd[name] = (...args) => {
      syncLiveSelection(editor.view);
      return commands[name](...args);
    };
  }

  // Blocks loaded at create time: the first setBlocks gives the doc its ids and the undo history starts empty.
  setBlocks(o.blocks || []);
  editor.on('update', ({ transaction }) => {
    if (destroyed || !transaction.docChanged || transaction.getMeta('remote')) return;
    const now = getBlocks();
    const synced = blocks.syncableBlocks(now, placeholders);
    const ops = blocks.diffBlocks(baseline, synced);
    if (!ops.length) return;
    baseline = synced;
    if (typeof o.onChange === 'function') o.onChange(now, ops);
  });
  editor.on('transaction', () => emitSelection());

  return {
    editor,
    getBlocks,
    setBlocks,
    applyRemote,
    cmd,
    /**
     * The block under a screen point: { bid, type, animated, pin }, or null when there is none (for the right-click menu).
     * animated is true for a moving picture. pin is the point on a picture or video ({ x, y }, 0 to 1 of it) under the
     * point, or null when the point is off the picture, or on a video's controls.
     */
    blockAtPoint(x, y) {
      const hit = editor.view.posAtCoords({ left: x, top: y });
      if (!hit) return null;
      const $p = editor.state.doc.resolve(hit.inside >= 0 ? hit.inside : hit.pos);
      const node = $p.depth >= 1 ? $p.node(1) : $p.nodeAfter;
      if (!node || !node.attrs || !node.attrs.bid) return null;
      const out = { bid: node.attrs.bid, type: node.type.name, animated: !!node.attrs.animated, pin: null };
      if (pins.PICTURE_TYPES.includes(node.type.name)) {
        const dom = editor.view.nodeDOM($p.depth >= 1 ? $p.before(1) : $p.pos);
        const frame = dom && dom.querySelector ? dom.querySelector('.doc-img-frame, .doc-video-frame') : null;
        const surface = frame ? frame.querySelector('img, video') : null;
        const strip = node.type.name === 'video' ? pins.CONTROLS_PX : 0;
        out.pin = surface ? pins.pinPoint({ clientX: x, clientY: y }, surface, strip) : null;
      }
      return out;
    },
    /**
     * Replaces the comment records the spans are checked against, so resolved comments look resolved.
     */
    setComments(map) {
      commentsRef.comments = map || {};
      editor.view.dispatch(editor.state.tr);
    },
    /**
     * Asks the folder blocks to look their folders up again (after a folder was linked or unlinked).
     */
    refreshFolders() {
      if (!destroyed) refreshFolderCards();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      endActiveDraw();
      editor.destroy();
    },
  };
}

module.exports = {
  create,
  pinNumbers: pins.pinNumbers,
  setOwnerLabel: pins.setOwnerLabel,
  diffBlocks: blocks.diffBlocks,
  applyOps: blocks.applyOps,
  blockText: blocks.blockText,
  css: CSS,
  version,
  highlightColours: HIGHLIGHT_COLOURS,
  strokeColours: strokesLib.COLOURS,
  topLevelTypes: TOP_LEVEL,
  // The stroke helpers the full-size viewer uses: the same checks, colours and drawing as the draw bar in the doc.
  strokes: {
    COLOURS: strokesLib.COLOURS,
    COLOUR_NAMES: strokesLib.COLOUR_NAMES,
    KINDS: strokesLib.KINDS,
    DEFAULT_WIDTH: strokesLib.DEFAULT_WIDTH,
    MAX_STROKES: strokesLib.MAX_STROKES,
    normaliseStroke: strokesLib.normaliseStroke,
    normaliseStrokes: strokesLib.normaliseStrokes,
    normalisePoint: strokesLib.normalisePoint,
    strokeElement,
    pictureAspect,
  },
};
