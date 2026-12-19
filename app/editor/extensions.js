'use strict';
// The TipTap set-up for the shared doc: which blocks and marks exist, and the rules that go with them. Every top-level
// block carries a bid (its block id) and a by ('owner' or 'pm'); a plugin keeps the ids unique and sets by when the owner changes
// a block. Remote changes never get by 'owner' and never go into the undo history. Pictures live in image-node.js, videos
// in video-node.js, and folder blocks (a link to a linked folder) in folder-node.js. The comment marks on pictures (their
// dots and numbered pins) are drawn by the picture views from the comments record (pins.js, PictureMarks below).

const { Extension, Mark, Node, mergeAttributes } = require('@tiptap/core');
const { StarterKit } = require('@tiptap/starter-kit');
const { TaskList } = require('@tiptap/extension-task-list');
const { TaskItem } = require('@tiptap/extension-task-item');
const { Highlight } = require('@tiptap/extension-highlight');
const { Table } = require('@tiptap/extension-table');
const { TableRow } = require('@tiptap/extension-table-row');
const { TableHeader } = require('@tiptap/extension-table-header');
const { TableCell } = require('@tiptap/extension-table-cell');
const { Placeholder } = require('@tiptap/extension-placeholder');
const { Plugin, PluginKey } = require('@tiptap/pm/state');
const { Decoration, DecorationSet } = require('@tiptap/pm/view');
const { Mapping } = require('@tiptap/pm/transform');
const { DEFAULT_BY, freshBlockId } = require('./blocks.js');
const { DocImage } = require('./image-node.js');
const { VideoBlock } = require('./video-node.js');
const { FolderLink } = require('./folder-node.js');
const pins = require('./pins.js');
const AnvilLinkRules = require('../renderer/link-rules.js');

// Node types that are top-level blocks in the shared doc. Each one gets the bid and by attributes.
const TOP_LEVEL = ['paragraph', 'heading', 'bulletList', 'orderedList', 'taskList', 'blockquote', 'codeBlock',
  'horizontalRule', 'table', 'docImage', 'video', 'folderLink'];
// The highlight colours offered in the editor.
const HIGHLIGHT_COLOURS = ['#ffe066', '#b9f3a1', '#a5d8ff', '#ffc9de'];

/**
 * The top-level block positions in the new doc that a set of transactions touched. Each change range is mapped through the
 * changes that follow it, so the positions are right for the final doc.
 */
function changedTopLevel(transactions, doc) {
  const combined = new Mapping();
  for (const t of transactions) combined.appendMapping(t.mapping);
  const out = new Set();
  combined.maps.forEach((map, k) => {
    const rest = combined.slice(k + 1);
    map.forEach((oldStart, oldEnd, newStart, newEnd) => {
      const from = rest.map(newStart, -1);
      const to = rest.map(newEnd, 1);
      doc.nodesBetween(from, to, (node, pos, parent) => {
        if (parent === doc) out.add(pos);
        return false;
      });
    });
  });
  return out;
}

/**
 * The plugin that keeps block ids unique and sets by. It runs after every transaction. A top-level block with no bid, or
 * with a bid another block already has, gets a fresh one. A block with no by gets 'owner'. A block that a local change touched
 * gets by 'owner'. A remote transaction (meta 'remote') never sets 'owner', and its id fixes stay out of the undo history.
 */
function blockIdPlugin() {
  return new Plugin({
    key: new PluginKey('blockIds'),
    props: {
      // The bid and by of each top-level block, so a node view (a table, a picture) carries them on its element too.
      decorations(state) {
        const decos = [];
        state.doc.forEach((node, offset) => {
          if (!node.attrs.bid) return;
          const attrs = { 'data-bid': node.attrs.bid };
          if (node.attrs.by) attrs['data-by'] = node.attrs.by;
          decos.push(Decoration.node(offset, offset + node.nodeSize, attrs));
        });
        return DecorationSet.create(state.doc, decos);
      },
    },
    appendTransaction(transactions, oldState, newState) {
      const remote = transactions.some((t) => t.getMeta('remote'));
      const doc = newState.doc;
      const changed = !remote && transactions.some((t) => t.docChanged)
        ? changedTopLevel(transactions, doc) : new Set();
      // The ids in use now. A block that turns into another type (a paragraph made into a task list) comes out as a new
      // node, so it inherits the id of the block that stood at the same place before, if that id is gone now.
      const used = new Set();
      doc.forEach((node) => {
        if (node.attrs.bid) used.add(node.attrs.bid);
      });
      const seen = new Set();
      const fixes = [];
      let index = 0;
      doc.forEach((node, offset) => {
        const attrs = node.attrs;
        const fix = {};
        if (!attrs.bid || seen.has(attrs.bid)) {
          const before = index < oldState.doc.childCount ? oldState.doc.child(index).attrs.bid : null;
          fix.bid = before && !used.has(before) ? before : freshBlockId(used);
          used.add(fix.bid);
        }
        index += 1;
        seen.add(fix.bid || attrs.bid);
        if (!attrs.by) fix.by = DEFAULT_BY;
        else if (changed.has(offset) && attrs.by !== DEFAULT_BY) fix.by = DEFAULT_BY;
        if (Object.keys(fix).length) fixes.push({ offset, attrs, fix });
      });
      // Blocks nested inside another block (a paragraph in a list item) are not top-level, so they carry no id. A wrap
      // or a type change copies the id onto them, so it is cleared here.
      const nested = [];
      doc.descendants((node, pos, parent) => {
        if (parent !== doc && node.attrs && (node.attrs.bid || node.attrs.by)) nested.push({ pos, node });
        return true;
      });
      if (!fixes.length && !nested.length) return null;
      const tr = newState.tr;
      for (const n of nested) tr.setNodeMarkup(n.pos, undefined, Object.assign({}, n.node.attrs, { bid: null, by: null }));
      for (const f of fixes) tr.setNodeMarkup(f.offset, undefined, Object.assign({}, f.attrs, f.fix));
      if (remote) tr.setMeta('addToHistory', false);
      return tr;
    },
  });
}

// The block id and the author of each top-level block. The HTML attributes are for copy and paste; the decorations in
// the plugin above keep them on the screen element too.
const BlockIds = Extension.create({
  name: 'blockIds',
  addGlobalAttributes() {
    return [{
      types: TOP_LEVEL,
      attributes: {
        bid: {
          default: null,
          parseHTML: (el) => el.getAttribute('data-bid'),
          renderHTML: (attrs) => (attrs.bid ? { 'data-bid': attrs.bid } : {}),
        },
        by: {
          default: null,
          parseHTML: (el) => el.getAttribute('data-by'),
          renderHTML: (attrs) => (attrs.by ? { 'data-by': attrs.by } : {}),
        },
      },
    }];
  },
  addProseMirrorPlugins() {
    return [blockIdPlugin()];
  },
});

/**
 * The decorations for the comments: a dot in front of each comment's words (or on the first line of the doc, for a comment
 * that is on no words), and a mark on the resolved ones. A dot is a widget, so the text is not changed and the caret cannot
 * land on it; the page reads its clicks and hovers. The comments record says who wrote each comment and whether it is
 * resolved. A comment on a picture or a video has no words: its dots are drawn by the picture (see PictureMarks), so it gets
 * no dot here, unless its picture is gone. Then it is an orphan, on the first line.
 */
function commentDecorations(state, getComments) {
  const comments = (typeof getComments === 'function' && getComments()) || {};
  const decos = [];
  const first = new Map();  // comment id -> the position of its first marked word
  const pictures = new Set(); // the ids of the pictures and videos in the doc
  let firstLine = -1;       // the position at the start of the first line of text
  state.doc.descendants((node, pos) => {
    if (firstLine < 0 && node.isTextblock) firstLine = pos + 1;
    if (node.attrs && node.attrs.bid && pins.PICTURE_TYPES.includes(node.type.name)) pictures.add(node.attrs.bid);
    if (!node.isText) return;
    for (const m of node.marks) {
      if (m.type.name !== 'comment') continue;
      const cid = m.attrs.cid;
      if (!first.has(cid)) first.set(cid, pos);
      if (comments[cid] && comments[cid].resolved) {
        decos.push(Decoration.inline(pos, pos + node.nodeSize, { class: 'doc-comment-resolved' }));
      }
    }
  });
  for (const [cid, pos] of first) decos.push(dotDecoration(cid, pos, comments[cid], false));
  if (firstLine >= 0) {
    for (const cid of Object.keys(comments)) {
      if (first.has(cid)) continue;
      const anchor = comments[cid] && comments[cid].anchor;
      if (anchor && pictures.has(anchor.block)) continue;
      decos.push(dotDecoration(cid, firstLine, comments[cid], true));
    }
  }
  return DecorationSet.create(state.doc, decos);
}

/**
 * The dot of one comment at a position. The key holds who wrote it and its state, so a dot is drawn again when either
 * changes.
 */
function dotDecoration(cid, pos, comment, orphan) {
  const by = comment && comment.by === 'pm' ? 'pm' : 'owner';
  const resolved = !!(comment && comment.resolved);
  const key = `comment-dot:${cid}:${by}:${resolved ? 1 : 0}:${orphan ? 1 : 0}`;
  return Decoration.widget(pos, () => pins.dotElement(cid, by, resolved, orphan), {
    side: -1,
    key,
    ignoreSelection: true,
    stopEvent: () => true,
  });
}

// A comment: an inline mark with the id of its comment record. Overlapping comments are allowed. The mark only marks the
// words; the dot (see commentDecorations) is what the reader sees and presses.
const CommentMark = Mark.create({
  name: 'comment',
  inclusive: false,
  excludes: '',
  addOptions() {
    // A function, not the record itself: TipTap copies plain objects when it configures an extension, so a copy of the
    // record would not see the comments that come later.
    return { getComments: () => ({}) };
  },
  addAttributes() {
    return {
      cid: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-cid'),
        renderHTML: (attrs) => (attrs.cid ? { 'data-cid': attrs.cid } : {}),
      },
    };
  },
  parseHTML() {
    return [{ tag: 'span.doc-comment[data-cid]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes({ class: 'doc-comment' }, HTMLAttributes), 0];
  },
  addProseMirrorPlugins() {
    const options = this.options;
    return [new Plugin({
      key: new PluginKey('commentMark'),
      props: {
        decorations(state) {
          return commentDecorations(state, options.getComments);
        },
      },
    })];
  },
});

/**
 * Gives each picture and video in the doc its comment marks: its dots, and its numbered pins. Runs after every change of the
 * editor, so a new comment, a resolve, a PM comment or a moved picture shows at once. The marks are drawn by the picture's
 * own view (image-node.js, video-node.js); the doc itself is not changed.
 */
function syncPictureMarks(view, getComments) {
  const comments = (typeof getComments === 'function' && getComments()) || {};
  const nums = pins.pinNumbers(comments);
  view.state.doc.descendants((node, pos) => {
    if (node.isTextblock) return false;
    if (!pins.PICTURE_TYPES.includes(node.type.name)) return true;
    if (node.attrs.bid) pins.syncMarks(view.nodeDOM(pos), pins.marksFor(node.attrs.bid, comments, nums));
    return false;
  });
}

// The comment marks on the pictures and videos. The comments record is read through getComments, as the comment marks are.
const PictureMarks = Extension.create({
  name: 'pictureMarks',
  addOptions() {
    return { getComments: () => ({}) };
  },
  addProseMirrorPlugins() {
    const options = this.options;
    return [new Plugin({
      key: new PluginKey('pictureMarks'),
      view(view) {
        syncPictureMarks(view, options.getComments);
        return {
          update(v) {
            syncPictureMarks(v, options.getComments);
          },
        };
      },
    })];
  },
});

/**
 * The decorations for the plain web addresses in the doc's text: each address gets an inline decoration that the page
 * draws as a link. Nothing is written into the doc, so the saved text never gets a link mark. Text with the code mark, and
 * text inside a code block, is left alone.
 */
function autoLinkDecorations(state) {
  const decos = [];
  state.doc.descendants((node, pos, parent) => {
    if (!node.isText) return true;
    if (parent && parent.type.spec.code) return false;
    if (node.marks.some((m) => m.type.name === 'code')) return false;
    for (const link of AnvilLinkRules.findUrls(node.text)) {
      decos.push(Decoration.inline(pos + link.start, pos + link.end, {
        class: 'doc-autolink',
        'data-link-href': link.url,
        title: link.url,
      }));
    }
    return false;
  });
  return DecorationSet.create(state.doc, decos);
}

// The plain web addresses in the doc's text, shown as clickable links. They are decorations only (see autoLinkDecorations),
// so the doc stores the same words as before, and the server needs no link mark.
const AutoLinks = Extension.create({
  name: 'autoLinks',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: new PluginKey('autoLinks'),
      props: {
        decorations(state) {
          return autoLinkDecorations(state);
        },
      },
    })];
  },
});

/**
 * A new empty paragraph for the end of the doc, with a block id that no block in the doc has.
 */
function trailingParagraph(schema, doc) {
  const used = new Set();
  doc.forEach((node) => {
    if (node.attrs.bid) used.add(node.attrs.bid);
  });
  return schema.nodes.paragraph.create({ bid: freshBlockId(used), by: DEFAULT_BY });
}

// An empty paragraph at the end of the doc, whenever the last block is a list, a table or a picture, so the caret can always
// go below it. TipTap's own trailing node is switched off (see buildExtensions) because its paragraph went out as a change
// The owner made. This one is added outside the undo history, and onAdd(bid) tells the editor its id: the editor keeps it out
// of the changes sent to the server until the owner types in it.
const TrailingBlock = Extension.create({
  name: 'trailingBlock',
  addOptions() {
    return { onAdd: null };
  },
  addProseMirrorPlugins() {
    const options = this.options;
    return [new Plugin({
      key: new PluginKey('trailingBlock'),
      appendTransaction(transactions, oldState, newState) {
        if (!transactions.some((t) => t.docChanged)) return null;
        const doc = newState.doc;
        if (!doc.lastChild || doc.lastChild.type === newState.schema.nodes.paragraph) return null;
        const node = trailingParagraph(newState.schema, doc);
        const tr = newState.tr.insert(doc.content.size, node);
        tr.setMeta('addToHistory', false);
        if (options.onAdd) options.onAdd(node.attrs.bid);
        return tr;
      },
    })];
  },
});

// Pictures and videos pasted or dropped into the doc go to the UI layer, which uploads them (a video of another type is
// passed on too, so the UI can say why it is refused). The default paste or drop is stopped so no picture is ever pasted in
// as base64 text.
const PasteImages = Extension.create({
  name: 'pasteImages',
  addOptions() {
    return { onImageFiles: null };
  },
  addProseMirrorPlugins() {
    const options = this.options;
    const imageFiles = (list) => Array.from(list || []).filter((f) => f && typeof f.type === 'string'
      && (f.type.startsWith('image/') || f.type.startsWith('video/')));
    return [new Plugin({
      key: new PluginKey('pasteImages'),
      props: {
        handlePaste(view, event) {
          const files = imageFiles(event.clipboardData && event.clipboardData.files);
          if (!files.length) return false;
          event.preventDefault();
          if (options.onImageFiles) options.onImageFiles(files, view.state.selection.from);
          return true;
        },
        handleDrop(view, event, slice, moved) {
          if (moved) return false;
          const files = imageFiles(event.dataTransfer && event.dataTransfer.files);
          if (!files.length) return false;
          event.preventDefault();
          const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
          if (options.onImageFiles) options.onImageFiles(files, hit ? hit.pos : view.state.selection.from);
          return true;
        },
      },
    })];
  },
});

/**
 * The full extension list for one editor. The options are the callbacks the UI layer gives in create().
 */
function buildExtensions(opts) {
  return [
    StarterKit.configure({ link: false, underline: false, heading: { levels: [1, 2, 3] }, trailingNode: false }),
    TaskList,
    TaskItem.configure({ nested: true }),
    Highlight.configure({ multicolor: true }),
    Table.configure({ resizable: false }),
    TableRow,
    TableHeader,
    TableCell,
    Placeholder.configure({ placeholder: 'Type, or paste a screenshot…' }),
    BlockIds,
    TrailingBlock.configure({ onAdd: opts.onTrailingAdd }),
    CommentMark.configure({ getComments: opts.getComments }),
    PictureMarks.configure({ getComments: opts.getComments }),
    AutoLinks,
    PasteImages.configure({ onImageFiles: opts.onImageFiles }),
    DocImage.configure({
      getAssetUrl: opts.getAssetUrl,
      onImageAction: opts.onImageAction,
      onImageOpen: opts.onImageOpen,
      onPictureComment: opts.onPictureComment,
    }),
    VideoBlock.configure({ getVideoUrl: opts.getVideoUrl, onPictureComment: opts.onPictureComment }),
    FolderLink.configure({ getFolder: opts.getFolder, onFolderOpen: opts.onFolderOpen }),
  ];
}

module.exports = {
  TOP_LEVEL,
  HIGHLIGHT_COLOURS,
  autoLinkDecorations,
  commentDecorations,
  buildExtensions,
  changedTopLevel,
  trailingParagraph,
};
