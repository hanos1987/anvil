'use strict';
// Shared docs, the pure part: the document model (top-level blocks of ProseMirror-style JSON), the operations that
// change a doc, the refs the PM reads and edits with (b7 for a block, b7.2 for the second item of a list), the plain
// text the PM reads, the change summary for the digest, the standalone HTML export, and the stroke drawing for both.
// A marked-up picture's flattened copy is drawn in docs.js with strokesSvg from here, so the stroke drawing is kept in one place.
// Nothing here touches files or the network, and nothing imports Anvil modules, so it can be reused elsewhere.

const crypto = require('crypto');
const { ownerName, ownerLabel } = require('./local');

// Block ids: letters, digits, dash and underscore, up to 24 characters. Server-made ids look like b7.
const BLOCK_ID_RE = /^[A-Za-z0-9_-]{1,24}$/;
const SERVER_ID_RE = /^b(\d{1,9})$/;
const ASSET_ID_RE = /^asset-[0-9a-f]{12}$/;
const DOC_ID_RE = /^doc-[0-9a-f]{12}$/;
// A linked folder's id, as the doc's links.json makes it: f- and eight hex digits.
const FOLDER_ID_RE = /^f-[0-9a-f]{8}$/;
// A stroke colour: a six-digit hex colour, as the app offers them.
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const BYS = ['owner', 'pm'];
// Block types a top-level block may have, and every type allowed anywhere inside one.
const TOP_TYPES = ['paragraph', 'heading', 'bulletList', 'orderedList', 'taskList', 'blockquote', 'codeBlock', 'horizontalRule', 'table', 'docImage', 'video', 'folderLink'];
const NODE_TYPES = [...TOP_TYPES, 'listItem', 'taskItem', 'tableRow', 'tableCell', 'tableHeader', 'text', 'hardBreak'];
const MARK_TYPES = ['bold', 'italic', 'strike', 'code', 'highlight', 'comment'];
const LIST_TYPES = ['bulletList', 'orderedList', 'taskList'];
// Block types whose children are inline text, so their text runs together with no space.
const INLINE_TYPES = ['paragraph', 'heading', 'codeBlock'];
// The kinds the PM can add, and the block type each one makes.
const KIND_TYPE = { paragraph: 'paragraph', heading: 'heading', bullet: 'bulletList', numbered: 'orderedList', task: 'taskList', quote: 'blockquote' };
// Colour names for the stroke descriptions. Other colours are called "other".
const COLOR_NAMES = { '#d64a1f': 'red', '#e8930f': 'amber', '#3f9a5a': 'green', '#2d8fb0': 'blue', '#1a1d22': 'black' };
// Limits. Bigger input is refused with 400 (413 for pictures).
const MAX_OPS = 1000;
const MAX_NODES = 5000;
const MAX_DEPTH = 12;
const MAX_TEXT = 20000;
const MAX_TITLE = 200;
const MAX_COMMENT = 4000;
const MAX_POINTS = 20000;
const MAX_DIM = 30000;
const MAX_ALT = 500;
// Digest and description lengths.
const LINE_MAX = 120;
const QUOTE_MAX = 60;
// The first bytes of each media type this module knows that a short prefix tells apart. GIF, WebP and MP4 are checked in
// mediaType, since their signature is text at an offset (or two parts).
const MAGIC = [
  ['image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ['image/jpeg', [0xff, 0xd8, 0xff]],
  ['video/webm', [0x1a, 0x45, 0xdf, 0xa3]],
];

/** Error with an HTTP status, the same way the other server modules make them. */
function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

/** True for a plain object (not null, not an array). */
function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** A new doc id: doc- and 12 random hex digits. */
function newDocId() {
  return `doc-${crypto.randomBytes(6).toString('hex')}`;
}

/** A new asset id: asset- and 12 random hex digits. */
function newAssetId() {
  return `asset-${crypto.randomBytes(6).toString('hex')}`;
}

/** A new comment id, for a comment the PM makes: cm- and 8 random hex digits (the owner's page makes its own the same way). */
function newCommentId() {
  return `cm-${crypto.randomBytes(4).toString('hex')}`;
}

/** A new reply id: reply- and 10 random hex digits. A block id, so the same rules apply to it. */
function newReplyId() {
  return `reply-${crypto.randomBytes(5).toString('hex')}`;
}

/** True when the text is a doc id of the right shape. */
function isDocId(id) {
  return typeof id === 'string' && DOC_ID_RE.test(id);
}

/** True when the text is an asset id of the right shape. */
function isAssetId(id) {
  return typeof id === 'string' && ASSET_ID_RE.test(id);
}

/** True when the text is a block id of the right shape. */
function isBlockId(id) {
  return typeof id === 'string' && BLOCK_ID_RE.test(id);
}

/** A title, trimmed. Empty or over 200 characters is a 400. */
function cleanTitle(title) {
  if (typeof title !== 'string') throw fail(400, 'title must be text');
  const t = title.trim();
  if (!t) throw fail(400, 'title is empty');
  if (t.length > MAX_TITLE) throw fail(400, `title is longer than ${MAX_TITLE} characters`);
  return t;
}

/**
 * A new, empty doc: no blocks yet, revision 0, and top-level (parent null: it is a sub-page of that doc id when set). The
 * caller saves it after the first batch of ops.
 */
function newDoc(id, title, by, ts) {
  return { id, title, rev: 0, created: ts, updated: ts, by, nextBlock: 1, blocks: [], comments: {}, parent: null };
}

/** Text lines as inline nodes: text, with a hardBreak between lines. Empty text gives no nodes. */
function inlineNodes(text) {
  const out = [];
  String(text).split('\n').forEach((line, i) => {
    if (i > 0) out.push({ type: 'hardBreak' });
    if (line) out.push({ type: 'text', text: line });
  });
  return out;
}

/** A paragraph node with the text. */
function paragraph(text) {
  return { type: 'paragraph', content: inlineNodes(text) };
}

/** One item for a list kind: a listItem for bullets and numbers, a taskItem (not ticked) for tasks. */
function itemNode(kind, text) {
  if (kind === 'task') return { type: 'taskItem', attrs: { checked: false }, content: [paragraph(text)] };
  return { type: 'listItem', content: [paragraph(text)] };
}

/**
 * A top-level node for one PM kind (paragraph, heading, bullet, numbered, task, quote), with the text. A heading takes
 * opts.level (1 to 3, default 2). The node has no bid or by: applyOps sets those.
 */
function buildNode(kind, text, opts = {}) {
  const t = String(text);
  switch (kind) {
    case 'paragraph':
      return paragraph(t);
    case 'heading':
      return { type: 'heading', attrs: { level: opts.level || 2 }, content: inlineNodes(t) };
    case 'bullet':
      return { type: 'bulletList', content: [itemNode('bullet', t)] };
    case 'numbered':
      return { type: 'orderedList', content: [itemNode('numbered', t)] };
    case 'task':
      return { type: 'taskList', content: [itemNode('task', t)] };
    case 'quote':
      return { type: 'blockquote', content: [paragraph(t)] };
    default:
      throw fail(400, `unknown kind ${JSON.stringify(kind)}`);
  }
}

/** The items of a list block, or [] for anything else. */
function itemsOf(node) {
  return node && LIST_TYPES.includes(node.type) && Array.isArray(node.content) ? node.content : [];
}

/** A list with one more item at the end. */
function joinItem(node, item) {
  return { ...node, content: [...itemsOf(node), item] };
}

/** A list with the item at 1-based position `at` replaced. */
function withItem(node, at, item) {
  return { ...node, content: itemsOf(node).map((x, i) => (i === at - 1 ? item : x)) };
}

/**
 * The same node with its text replaced by plain text (marks are dropped). Works on the blocks and items that have
 * text: paragraph, heading, codeBlock, blockquote, and list items. Anything else is a 400.
 */
function withText(node, text) {
  const t = String(text);
  switch (node.type) {
    case 'paragraph':
      return { type: 'paragraph', content: inlineNodes(t) };
    case 'heading':
      return { type: 'heading', attrs: { ...(node.attrs || {}) }, content: inlineNodes(t) };
    case 'codeBlock':
      return { type: 'codeBlock', attrs: { ...(node.attrs || {}) }, content: t ? [{ type: 'text', text: t }] : [] };
    case 'blockquote':
      return { type: 'blockquote', content: [paragraph(t)] };
    case 'listItem':
      return { type: 'listItem', content: [paragraph(t)] };
    case 'taskItem':
      return { type: 'taskItem', attrs: { checked: !!(node.attrs && node.attrs.checked) }, content: [paragraph(t)] };
    default:
      throw fail(400, `the text of a ${node.type} cannot be changed here`);
  }
}

/**
 * Checks one node and everything inside it, and returns a clean copy: only the known keys, text nodes without empty
 * text, and plain attribute values. Throws 400 with what is wrong. count.n counts nodes across one block.
 */
function cleanNode(node, depth, count) {
  if (!isObj(node)) throw fail(400, 'a block must be an object');
  count.n += 1;
  if (count.n > MAX_NODES) throw fail(400, 'a block has too many parts');
  if (depth > MAX_DEPTH) throw fail(400, 'a block is nested too deeply');
  if (typeof node.type !== 'string' || !NODE_TYPES.includes(node.type)) {
    throw fail(400, `unknown block type ${JSON.stringify(node.type)}`);
  }
  if (node.type === 'text') {
    if (typeof node.text !== 'string') throw fail(400, 'a text node needs text');
    if (node.text.length > MAX_TEXT) throw fail(400, 'text is too long');
    const out = { type: 'text', text: node.text };
    if (node.marks !== undefined) out.marks = cleanMarks(node.marks);
    return out;
  }
  if (node.marks !== undefined) throw fail(400, 'only text can have marks');
  if (node.type === 'docImage' && depth > 0) throw fail(400, 'an image must be a block of its own');
  if (node.type === 'video' && depth > 0) throw fail(400, 'a video must be a block of its own');
  if (node.type === 'folderLink' && depth > 0) throw fail(400, 'a folder block must be a block of its own');
  const out = { type: node.type };
  // A picture's and a video's attributes are checked by cleanTop, since a picture holds stroke lists that cleanAttrs does not allow.
  if (node.attrs !== undefined && node.type !== 'docImage' && node.type !== 'video') out.attrs = cleanAttrs(node.type, node.attrs);
  if (node.type === 'heading' && ![1, 2, 3].includes(out.attrs && out.attrs.level)) {
    throw fail(400, 'a heading level must be 1, 2 or 3');
  }
  if (node.content !== undefined) {
    if (!Array.isArray(node.content)) throw fail(400, `the content of a ${node.type} must be a list`);
    out.content = node.content
      .map((child) => cleanNode(child, depth + 1, count))
      .filter((child) => !(child.type === 'text' && child.text === ''));
  }
  return out;
}

/** Marks on a text node: known types only. Highlights keep a colour, comment anchors a valid comment id. */
function cleanMarks(list) {
  if (!Array.isArray(list)) throw fail(400, 'marks must be a list');
  return list.map((m) => {
    if (!isObj(m) || !MARK_TYPES.includes(m.type)) throw fail(400, `unknown mark ${JSON.stringify(m && m.type)}`);
    if (m.type === 'highlight') {
      const color = isObj(m.attrs) ? m.attrs.color : undefined;
      if (typeof color !== 'string' || color.length > 32) throw fail(400, 'a highlight needs a colour');
      return { type: 'highlight', attrs: { color } };
    }
    if (m.type === 'comment') {
      const cid = isObj(m.attrs) ? m.attrs.cid : undefined;
      if (!isBlockId(cid)) throw fail(400, 'a comment mark needs a comment id');
      return { type: 'comment', attrs: { cid } };
    }
    return { type: m.type };
  });
}

/**
 * Attributes of one node: plain values only (text up to 500 characters, finite numbers, booleans, null and short
 * number lists). A heading needs a level from 1 to 3; a task item is ticked only when checked is true.
 */
function cleanAttrs(type, attrs) {
  if (!isObj(attrs)) throw fail(400, 'attrs must be an object');
  const out = {};
  for (const [key, v] of Object.entries(attrs)) {
    if (typeof v === 'string') {
      if (v.length > MAX_TEXT) throw fail(400, `attribute ${key} is too long`);
      out[key] = v;
    } else if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw fail(400, `attribute ${key} must be a number`);
      out[key] = v;
    } else if (typeof v === 'boolean' || v === null) {
      out[key] = v;
    } else if (Array.isArray(v) && v.length <= 200 && v.every((x) => typeof x === 'number' && Number.isFinite(x))) {
      out[key] = v.slice();
    } else {
      throw fail(400, `attribute ${key} has a value that is not allowed`);
    }
  }
  if (type === 'taskItem') out.checked = out.checked === true;
  return out;
}

/** One stroke as a clean copy. Coordinates are clamped to 0..1; a malformed stroke is a 400. */
function cleanStroke(s) {
  if (!isObj(s)) throw fail(400, 'a stroke must be an object');
  if (!isBlockId(s.id)) throw fail(400, 'a stroke needs an id');
  if (typeof s.c !== 'string' || !COLOR_RE.test(s.c)) throw fail(400, 'a stroke colour must be a hex colour such as #d64a1f');
  if (typeof s.w !== 'number' || !Number.isFinite(s.w) || s.w <= 0 || s.w > 1) throw fail(400, 'a stroke width must be above 0 and at most 1');
  const base = { id: s.id, c: s.c, w: s.w };
  if (s.k === 'pen') {
    if (!Array.isArray(s.p) || s.p.length < 1) throw fail(400, 'a pen stroke needs points');
    return { ...base, k: 'pen', p: s.p.map(point), points: s.p.length };
  }
  if (s.k === 'arrow') {
    return { ...base, k: 'arrow', a: quad(s.a, 'an arrow needs 4 numbers') };
  }
  if (s.k === 'box') {
    return { ...base, k: 'box', r: quad(s.r, 'a box needs 4 numbers') };
  }
  throw fail(400, `unknown stroke kind ${JSON.stringify(s.k)}`);
}

/** A point [x, y] with both numbers clamped to 0..1. */
function point(pt) {
  if (!Array.isArray(pt) || pt.length !== 2 || !pt.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw fail(400, 'a stroke point must be [x, y] numbers');
  }
  return [clamp01(pt[0]), clamp01(pt[1])];
}

/** Four numbers, each clamped to 0..1. */
function quad(list, message) {
  if (!Array.isArray(list) || list.length !== 4 || !list.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw fail(400, message);
  }
  return list.map(clamp01);
}

/** A number kept between 0 and 1. */
function clamp01(n) {
  return Math.min(1, Math.max(0, n));
}

/** The stroke list of an image as clean copies. Too many points in all is a 400. */
function cleanStrokes(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw fail(400, 'strokes must be a list');
  let points = 0;
  return list.map((s) => {
    const clean = cleanStroke(s);
    points += clean.k === 'pen' ? clean.points : 2;
    if (points > MAX_POINTS) throw fail(400, `too many stroke points (at most ${MAX_POINTS})`);
    const { points: _count, ...rest } = clean;
    return rest;
  });
}

/**
 * The attributes of a docImage node, checked. The asset must belong to the doc and be a picture (hasAsset gives its media
 * type, or null when the doc has no such asset). animated is kept only when it is true: a GIF or WebP that moves.
 */
function cleanImageAttrs(attrs, hasAsset) {
  if (!isObj(attrs)) throw fail(400, 'an image needs attrs');
  if (!isAssetId(attrs.asset)) throw fail(400, 'an image needs a valid asset id');
  const type = hasAsset(attrs.asset);
  if (!type) throw fail(400, 'that image is not in this doc');
  if (!type.startsWith('image/')) throw fail(400, 'that is a video: use a video block');
  const dim = (v, what) => {
    if (!Number.isInteger(v) || v < 1 || v > MAX_DIM) throw fail(400, `${what} must be a whole number of pixels`);
    return v;
  };
  const alt = attrs.alt === undefined ? '' : attrs.alt;
  if (typeof alt !== 'string' || alt.length > MAX_ALT) throw fail(400, `alt text must be text of at most ${MAX_ALT} characters`);
  if (attrs.animated !== undefined && typeof attrs.animated !== 'boolean') throw fail(400, 'animated must be true or false');
  const out = { asset: attrs.asset, w: dim(attrs.w, 'width'), h: dim(attrs.h, 'height'), alt, strokes: cleanStrokes(attrs.strokes) };
  if (attrs.animated === true) out.animated = true;
  return out;
}

/**
 * The attributes of a video block: the asset (a video of the doc, as hasAsset gives its media type), a caption (text, '' by
 * default) and autoplay (true or false, false by default). Autoplay is only asked for; the page mutes the video to allow it.
 */
function cleanVideoAttrs(attrs, hasAsset) {
  if (!isObj(attrs)) throw fail(400, 'a video needs attrs');
  if (!isAssetId(attrs.asset)) throw fail(400, 'a video needs a valid asset id');
  const type = hasAsset(attrs.asset);
  if (!type) throw fail(400, 'that video is not in this doc');
  if (!type.startsWith('video/')) throw fail(400, 'that is a picture: use an image block');
  const caption = attrs.caption === undefined ? '' : attrs.caption;
  if (typeof caption !== 'string' || caption.length > MAX_TEXT) throw fail(400, `caption must be text of at most ${MAX_TEXT} characters`);
  if (attrs.autoplay !== undefined && typeof attrs.autoplay !== 'boolean') throw fail(400, 'autoplay must be true or false');
  return { asset: attrs.asset, caption, autoplay: attrs.autoplay === true };
}

/**
 * The attributes of a folder block: the id of a linked folder, and nothing else. Whether this doc has that folder linked
 * is checked by the route that saves the block (server/docs.js), not here.
 */
function cleanFolderAttrs(attrs) {
  if (!isObj(attrs) || !FOLDER_ID_RE.test(attrs.folderId)) throw fail(400, 'a folder block needs a folder id such as f-1a2b3c4d');
  return { folderId: attrs.folderId };
}

/**
 * One top-level block as stored: a clean node with attrs.bid and attrs.by set by the server. Only the listed types are
 * allowed at the top. hasAsset(assetId) gives the media type of an asset of the doc, or null when there is none.
 */
function cleanTop(node, id, by, hasAsset) {
  const count = { n: 0 };
  const out = cleanNode(node, 0, count);
  if (!TOP_TYPES.includes(out.type)) throw fail(400, `${out.type} cannot be a block of its own`);
  if (out.type === 'docImage') {
    if (out.content !== undefined) throw fail(400, 'an image has no content');
    out.attrs = cleanImageAttrs(node.attrs, hasAsset);
  }
  if (out.type === 'video') {
    if (out.content !== undefined) throw fail(400, 'a video has no content');
    out.attrs = cleanVideoAttrs(node.attrs, hasAsset);
  }
  if (out.type === 'folderLink') {
    if (out.content !== undefined) throw fail(400, 'a folder block has no content');
    out.attrs = cleanFolderAttrs(node.attrs);
  }
  out.attrs = { ...(out.attrs || {}), bid: id, by };
  return out;
}

/**
 * Applies one batch of ops to a doc. Atomic: every op is checked in order, and one bad op throws (status 400) with the
 * doc untouched. The input doc is never changed; the result is { doc, applied }, where doc is the new doc and applied
 * is the normalised list of ops that changed something, with server-set ids filled in. The rev goes up by one for the
 * whole batch when anything changed. by is 'owner' or 'pm'; ts is the time, ISO text.
 *
 * Ops: put { id?, node, after? } (no after on a new block means the end; after null means the very start; on an
 * existing block, after moves it), del { id }, title { title }, comment { id, text?, resolved? }, uncomment { id }.
 * reply { id: commentId, text, rid? } adds a reply to a comment (by is the caller, ts now; rid is the reply's id when
 * the app makes it, so a batch sent twice adds it once). A reply to a comment that is not there does nothing, as uncomment.
 * A put without an id makes a new block with the next server id (b<n>). opts.hasAsset(assetId) gives the media type of an
 * asset of the doc (such as 'image/png'), or null when there is none; without it every asset is taken as a PNG picture.
 * opts.keepAuthor keeps the author and time of a block that is already there, for a put that only adds a comment mark.
 */
function applyOps(doc, ops, by, ts, opts = {}) {
  if (!BYS.includes(by)) throw fail(400, 'by must be owner or pm');
  if (!Array.isArray(ops)) throw fail(400, 'ops must be a list');
  if (ops.length > MAX_OPS) throw fail(400, `at most ${MAX_OPS} ops per batch`);
  const hasAsset = typeof opts.hasAsset === 'function' ? opts.hasAsset : () => 'image/png';
  const keepAuthor = opts.keepAuthor === true;
  const next = { ...doc, blocks: doc.blocks.slice(), comments: { ...doc.comments }, nextBlock: doc.nextBlock };
  const applied = [];
  for (const raw of ops) {
    if (!isObj(raw)) throw fail(400, 'each op must be an object');
    if (raw.op === 'put') {
      applied.push(putBlock(next, raw, by, ts, hasAsset, keepAuthor));
    } else if (raw.op === 'del') {
      if (!isBlockId(raw.id)) throw fail(400, `bad block id ${JSON.stringify(raw.id)}`);
      const idx = next.blocks.findIndex((b) => b.id === raw.id);
      if (idx >= 0) {
        next.blocks.splice(idx, 1);
        applied.push({ op: 'del', id: raw.id });
      }
    } else if (raw.op === 'title') {
      next.title = cleanTitle(raw.title);
      applied.push({ op: 'title', title: next.title });
    } else if (raw.op === 'comment') {
      applied.push(putComment(next, raw, by, ts));
    } else if (raw.op === 'uncomment') {
      if (!isBlockId(raw.id)) throw fail(400, `bad comment id ${JSON.stringify(raw.id)}`);
      if (next.comments[raw.id]) {
        delete next.comments[raw.id];
        applied.push({ op: 'uncomment', id: raw.id });
      }
    } else if (raw.op === 'reply') {
      const reply = replyComment(next, raw, by, ts);
      if (reply) applied.push(reply);
    } else {
      throw fail(400, `unknown op ${JSON.stringify(raw.op)}`);
    }
  }
  // Nothing applied: the doc is returned as it was (same rev, same time, same editor).
  if (applied.length === 0) return { doc: { ...doc }, applied };
  return { doc: { ...next, by, updated: ts, rev: doc.rev + 1 }, applied };
}

/** Puts one block into the working doc (next), and returns the normalised put op. */
function putBlock(next, raw, by, ts, hasAsset, keepAuthor) {
  let id;
  if (raw.id === undefined || raw.id === null) {
    id = takeId(next);
  } else {
    if (!isBlockId(raw.id)) throw fail(400, `bad block id ${JSON.stringify(raw.id)}`);
    id = raw.id;
    const m = SERVER_ID_RE.exec(id);
    if (m && Number(m[1]) >= next.nextBlock) next.nextBlock = Number(m[1]) + 1;
  }
  if (raw.after !== undefined && raw.after !== null && typeof raw.after !== 'string') {
    throw fail(400, 'after must be a block id or null');
  }
  // With keepAuthor, a block that is already there keeps its author and time (a comment on the owner's words is not the PM's edit).
  const was = keepAuthor ? next.blocks.find((b) => b.id === id) : undefined;
  const author = was ? was.by : by;
  const node = cleanTop(raw.node, id, author, hasAsset);
  const block = { id, node, by: author, ts: was ? was.ts : ts };
  const idx = next.blocks.findIndex((b) => b.id === id);
  if (idx >= 0) {
    if (raw.after === undefined || raw.after === id) {
      next.blocks[idx] = block;
    } else {
      next.blocks.splice(idx, 1);
      insertAfter(next.blocks, raw.after, block);
    }
  } else {
    insertAfter(next.blocks, raw.after, block);
  }
  const op = { op: 'put', id, node };
  if (raw.after !== undefined) op.after = raw.after;
  return op;
}

/** Puts a block after the block with id `after`: at the start for null, at the end when missing or unknown. */
function insertAfter(blocks, after, block) {
  if (after === null) {
    blocks.unshift(block);
    return;
  }
  const idx = after === undefined ? -1 : blocks.findIndex((b) => b.id === after);
  if (idx < 0) blocks.push(block);
  else blocks.splice(idx + 1, 0, block);
}

/** The next free server id (b<n>), and moves nextBlock past it. */
function takeId(next) {
  let id;
  do {
    id = `b${next.nextBlock}`;
    next.nextBlock += 1;
  } while (next.blocks.some((b) => b.id === id));
  return id;
}

/** `n` server ids that are free right now, in order, without moving nextBlock (applyOps does that when they are used). */
function freeIds(doc, n) {
  const out = [];
  let k = doc.nextBlock;
  while (out.length < n) {
    const id = `b${k}`;
    if (!doc.blocks.some((b) => b.id === id)) out.push(id);
    k += 1;
  }
  return out;
}

/**
 * Puts or upserts one comment record. by and ts are kept from the first save; text and resolved change. A new record
 * starts with no replies.
 */
function putComment(next, raw, by, ts) {
  if (!isBlockId(raw.id)) throw fail(400, `bad comment id ${JSON.stringify(raw.id)}`);
  const old = next.comments[raw.id];
  if (raw.text !== undefined && typeof raw.text !== 'string') throw fail(400, 'comment text must be text');
  if (raw.text !== undefined && raw.text.length > MAX_COMMENT) throw fail(400, `comment is longer than ${MAX_COMMENT} characters`);
  if (raw.resolved !== undefined && typeof raw.resolved !== 'boolean') throw fail(400, 'resolved must be true or false');
  if (!old && typeof raw.text !== 'string') throw fail(400, 'a new comment needs text');
  const text = raw.text !== undefined ? raw.text : old.text;
  const resolved = raw.resolved !== undefined ? raw.resolved : old ? old.resolved : false;
  const rec = old ? { ...old, text, resolved } : { id: raw.id, text, by, ts, resolved, replies: [] };
  // A comment's place on a picture is set when it is made; a later update keeps it, and an anchor sent with one is not read.
  if (!old && raw.anchor !== undefined) rec.anchor = cleanAnchor(raw.anchor, next.blocks);
  next.comments[raw.id] = rec;
  const op = { op: 'comment', id: raw.id, text, resolved, by: rec.by, ts: rec.ts };
  if (rec.anchor) op.anchor = rec.anchor;
  return op;
}

/**
 * The place of a comment on a picture or video: { block, x?, y? }. block must be a picture or video block of the doc (the
 * blocks given). x and y are both given for a point pin (each a number, kept between 0 and 1), or both left out for the
 * whole picture. Anything else is a 400.
 */
function cleanAnchor(anchor, blocks) {
  if (!isObj(anchor)) throw fail(400, 'an anchor needs a block: { block, x?, y? }');
  if (!isBlockId(anchor.block)) throw fail(400, 'an anchor needs a block id');
  const target = blocks.find((b) => b.id === anchor.block);
  if (!target) throw fail(400, `no block ${anchor.block} to put the comment on`);
  if (!isPicture(target.node)) throw fail(400, `${anchor.block} is not a picture or video: only those take a comment by place`);
  const hasX = anchor.x !== undefined;
  if (hasX !== (anchor.y !== undefined)) throw fail(400, 'a pin needs both x and y (0 to 1), or neither for the whole picture');
  if (!hasX) return { block: anchor.block };
  const coord = (v, what) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw fail(400, `${what} must be a number from 0 to 1`);
    return clamp01(v);
  };
  return { block: anchor.block, x: coord(anchor.x, 'x'), y: coord(anchor.y, 'y') };
}

/** True for a block that is a picture or a video (its words are not text). */
function isPicture(node) {
  return node.type === 'docImage' || node.type === 'video';
}

/**
 * The number of a point pin among the pins on its picture: 1 for the first one made, counting by creation time (ts) and then
 * by id. Null when the comment is not a pin (no point, or no picture). The client numbers pins the same way.
 */
function pinNumber(doc, cid) {
  const c = doc.comments[cid];
  if (!c || !c.anchor || c.anchor.x === undefined) return null;
  const pins = Object.keys(doc.comments)
    .filter((id) => doc.comments[id].anchor && doc.comments[id].anchor.block === c.anchor.block && doc.comments[id].anchor.x !== undefined)
    .map((id) => ({ id, ts: doc.comments[id].ts || '' }))
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return pins.findIndex((p) => p.id === cid) + 1;
}

/**
 * Adds one reply to a comment: { id: the comment, text, rid? }. The reply is by the caller, at ts. Its id is rid when
 * given (a valid block id that no reply of this comment has yet), else a new one. A comment that is not there, or a rid
 * already used, adds nothing and gives null. Otherwise gives the applied op, with the reply record in it.
 */
function replyComment(next, raw, by, ts) {
  if (!isBlockId(raw.id)) throw fail(400, `bad comment id ${JSON.stringify(raw.id)}`);
  if (typeof raw.text !== 'string' || !raw.text.trim()) throw fail(400, 'a reply needs text');
  const text = raw.text.trim();
  if (text.length > MAX_COMMENT) throw fail(400, `reply is longer than ${MAX_COMMENT} characters`);
  if (raw.rid !== undefined && !isBlockId(raw.rid)) throw fail(400, `bad reply id ${JSON.stringify(raw.rid)}`);
  const old = next.comments[raw.id];
  if (!old) return null;
  const replies = repliesOf(old);
  const id = raw.rid !== undefined ? raw.rid : newReplyId();
  if (replies.some((r) => r.id === id)) return null;
  const reply = { id, text, by, ts };
  next.comments[raw.id] = { ...old, replies: [...replies, reply] };
  return { op: 'reply', id: raw.id, reply };
}

/** The replies of a comment record, oldest first. A record saved before replies existed has none, so this gives []. */
function repliesOf(c) {
  return c && Array.isArray(c.replies) ? c.replies : [];
}

/** A ref parsed: { id, item } where item is 1-based, or null for the whole block. Null when the text is not a ref. */
function parseRef(ref) {
  const m = /^([A-Za-z0-9_-]{1,24})(?:\.([1-9]\d{0,3}))?$/.exec(String(ref == null ? '' : ref).trim());
  return m ? { id: m[1], item: m[2] ? Number(m[2]) : null } : null;
}

/**
 * A ref looked up in the blocks: { index, block, id, item }. A bad ref is a 400, an unknown block or item a 404, and an
 * item ref on something that is not a list a 400.
 */
function resolveRef(blocks, ref) {
  const r = parseRef(ref);
  if (!r) throw fail(400, `bad ref ${JSON.stringify(String(ref))}: use a block such as b7, or an item such as b7.2`);
  const index = blocks.findIndex((b) => b.id === r.id);
  if (index < 0) throw fail(404, `no block ${r.id}`);
  const block = blocks[index];
  if (r.item !== null) {
    if (!LIST_TYPES.includes(block.node.type)) throw fail(400, `${r.id} is not a list, so ${ref} has no item`);
    const n = itemsOf(block.node).length;
    if (r.item > n) throw fail(404, `${r.id} has ${n} item${n === 1 ? '' : 's'}, not ${r.item}`);
  }
  return { index, block, id: r.id, item: r.item };
}

/** The headings of a doc in order: { index, level, text }. */
function headingsOf(blocks) {
  const out = [];
  blocks.forEach((b, index) => {
    if (b.node.type === 'heading') out.push({ index, level: b.node.attrs.level, text: plainText(b.node) });
  });
  return out;
}

/**
 * The section a name points at: an exact heading text (case-insensitive) first, then the first heading that contains
 * the name. Returns the heading record, or null.
 */
function findSection(blocks, name) {
  const want = String(name).trim().toLowerCase();
  const heads = headingsOf(blocks);
  return heads.find((h) => h.text.trim().toLowerCase() === want) || heads.find((h) => h.text.toLowerCase().includes(want)) || null;
}

/**
 * Where a section ends: the index of the next heading of the same or a higher level after the heading at index h, or
 * the number of blocks when there is none. A new block for the section goes just before this index.
 */
function sectionEnd(blocks, h) {
  const level = blocks[h].node.attrs.level;
  for (let j = h + 1; j < blocks.length; j += 1) {
    const n = blocks[j].node;
    if (n.type === 'heading' && n.attrs.level <= level) return j;
  }
  return blocks.length;
}

/** The section a block is in: the text of the nearest heading above it. A heading itself has no section (null). */
function sectionOf(blocks, index) {
  if (blocks[index].node.type === 'heading') return null;
  for (let j = index - 1; j >= 0; j -= 1) {
    if (blocks[j].node.type === 'heading') return plainText(blocks[j].node) || '(untitled)';
  }
  return null;
}

/**
 * The index of the block a comment is placed on: the block its words are in, else the picture or video it is pinned to
 * (when that block is still there and still a picture or video), else -1 (no place: an orphan).
 */
function placeIndex(doc, cid) {
  const idx = anchorIndex(doc.blocks, cid);
  if (idx >= 0) return idx;
  const c = doc.comments[cid];
  if (!c || !c.anchor) return -1;
  const at = doc.blocks.findIndex((b) => b.id === c.anchor.block);
  return at >= 0 && isPicture(doc.blocks[at].node) ? at : -1;
}

/** A percentage of a 0..1 number, for the PM's text: 0.354 gives 35. */
const pct = (n) => Math.round(n * 100);

/**
 * Where a comment on a picture or video is, for the PM's text and the export: "on picture b4", "on video b4", or with a pin
 * "on picture b4 at pin 2 (35%,60%)". Null when the comment is not on a picture (no anchor, or the picture is gone).
 */
function pictureWhere(doc, cid) {
  const c = doc.comments[cid];
  const at = placeIndex(doc, cid);
  if (!c || !c.anchor || at < 0 || anchorIndex(doc.blocks, cid) >= 0) return null;
  const { id, node } = doc.blocks[at];
  const kind = node.type === 'video' ? 'video' : 'picture';
  if (c.anchor.x === undefined) return `on ${kind} ${id}`;
  return `on ${kind} ${id} at pin ${pinNumber(doc, cid)} (${pct(c.anchor.x)}%,${pct(c.anchor.y)}%)`;
}

/** The index of the first block that carries the comment's anchor mark, or -1. */
function anchorIndex(blocks, cid) {
  return blocks.findIndex((b) => {
    let found = false;
    walkText(b.node, (t) => {
      if (hasMark(t, 'comment', cid)) found = true;
    });
    return found;
  });
}

/** The plain text the comment is anchored to: the marked words of its first block, or '' when there is none. */
function anchorText(blocks, cid) {
  const idx = anchorIndex(blocks, cid);
  if (idx < 0) return '';
  const parts = [];
  walkText(blocks[idx].node, (t) => {
    if (hasMark(t, 'comment', cid)) parts.push(t.text);
  });
  return parts.join('');
}

/**
 * The node (a block or a list item) with the comment mark cid on the words `quote` (the first place they occur in its
 * text). With no quote, the mark goes on the first word. Text that already has marks keeps them. Gives { node, on } with
 * on the words marked, or null when the words are not there (or the node has no words).
 */
function markWords(node, cid, quote) {
  const runs = [];
  let full = '';
  walkText(node, (t) => {
    runs.push({ start: full.length, text: String(t.text || '') });
    full += String(t.text || '');
  });
  let from;
  let to;
  if (quote) {
    from = full.indexOf(quote);
    to = from + quote.length;
  } else {
    const m = /\S+/.exec(full);
    from = m ? m.index : -1;
    to = m ? from + m[0].length : -1;
  }
  if (from < 0) return null;
  let k = 0;
  // Every text node in the same order as walkText, split where the marked words start and end.
  const mapNode = (n) => {
    if (n.type === 'text') {
      const run = runs[k];
      k += 1;
      return splitMarked(n, run.start, from, to, cid);
    }
    return Array.isArray(n.content) ? [{ ...n, content: n.content.flatMap(mapNode) }] : [n];
  };
  const out = mapNode(node)[0];
  return { node: out, on: full.slice(from, to) };
}

/** A text node cut in up to three: the part before the marked words, the marked part with the comment mark, and the rest. */
function splitMarked(n, start, from, to, cid) {
  const text = String(n.text || '');
  const a = Math.max(0, Math.min(text.length, from - start));
  const b = Math.max(0, Math.min(text.length, to - start));
  if (a >= b) return [n];
  const plain = n.marks || [];
  const piece = (s, marks) => (s ? [{ type: 'text', text: s, ...(marks.length ? { marks } : {}) }] : []);
  return [
    ...piece(text.slice(0, a), plain),
    ...piece(text.slice(a, b), [...plain, { type: 'comment', attrs: { cid } }]),
    ...piece(text.slice(b), plain),
  ];
}

/** Calls fn(textNode) for every text node under node, in order. */
function walkText(node, fn) {
  if (node.type === 'text') {
    fn(node);
    return;
  }
  for (const child of node.content || []) walkText(child, fn);
}

/** True when a text node carries the mark of this type (and comment id, when one is given). */
function hasMark(t, type, cid) {
  return (t.marks || []).some((m) => m.type === type && (cid === undefined || (m.attrs && m.attrs.cid === cid)));
}

/** Text of one node. With marks, a highlight shows as ==text== and a comment anchor as {cid}. */
function textOf(node, marks) {
  if (!node) return '';
  if (node.type === 'text') {
    let s = String(node.text || '');
    if (!marks) return s;
    if (hasMark(node, 'highlight')) s = `==${s}==`;
    for (const m of node.marks || []) {
      if (m.type === 'comment') s += `{${m.attrs.cid}}`;
    }
    return s;
  }
  if (node.type === 'hardBreak') return ' ';
  if (node.type === 'docImage' || node.type === 'video' || node.type === 'horizontalRule' || node.type === 'folderLink') return '';
  const kids = Array.isArray(node.content) ? node.content : [];
  let sep = ' ';
  if (node.type === 'tableRow') sep = ' | ';
  else if (LIST_TYPES.includes(node.type)) sep = ' / ';
  else if (INLINE_TYPES.includes(node.type)) sep = '';
  return kids.map((k) => textOf(k, marks)).join(sep);
}

/** Plain text of a node on one line: no marks, runs of spaces collapsed. */
function plainText(node) {
  return textOf(node, false).replace(/\s+/g, ' ').trim();
}

/** Text of a node on one line, with highlights and comment anchors shown. */
function markedText(node) {
  return textOf(node, true).replace(/\s+/g, ' ').trim();
}

/** Shortens text to max characters, with "..." at the end when it is cut. Newlines become spaces. */
function clip(text, max) {
  const one = String(text || '').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 3)}...` : one;
}

/** The words for a list of strokes: "red box, green arrow, amber pen". */
function describeStrokes(strokes) {
  return strokes.map((s) => `${COLOR_NAMES[String(s.c).toLowerCase()] || 'other'} ${s.k}`).join(', ');
}

/**
 * The text of a picture in the PM's view: its size, its file (when given), whether it moves, its markup, and the flattened
 * copy of the markup (marked, when there is one: the picture with its strokes drawn on, which the PM can open to see them).
 */
function describeImage(attrs, file, marked) {
  const parts = [`image ${attrs.w}x${attrs.h}`];
  if (file) parts.push(`file ${file}`);
  if (attrs.animated) parts.push('animated');
  const strokes = Array.isArray(attrs.strokes) ? attrs.strokes : [];
  if (strokes.length > 0) parts.push(`${strokes.length} stroke${strokes.length === 1 ? '' : 's'}: ${describeStrokes(strokes)}`);
  if (strokes.length > 0 && marked) parts.push(`flattened ${marked}`);
  return `(${parts.join(', ')})`;
}

/** The text of a video in the PM's view: its file (when given), whether it plays on its own, and its caption. */
function describeVideo(attrs, file) {
  const parts = ['video'];
  if (file) parts.push(`file ${file}`);
  if (attrs.autoplay) parts.push('autoplay');
  if (attrs.caption) parts.push(`caption "${clip(attrs.caption, QUOTE_MAX)}"`);
  return `(${parts.join(', ')})`;
}

/**
 * The text of a folder block in the PM's view: "folder: Sketches (f-1a2b3c4d)", or "no longer linked" in place of the
 * name when folderLabel gives nothing for the folder.
 */
function describeFolder(attrs, folderLabel) {
  const label = folderLabel(attrs.folderId);
  return `folder: ${label || 'no longer linked'} (${attrs.folderId})`;
}

/**
 * The doc as the PM reads it: a title line, then one line per block with its ref ([b7], items [b7.2]), comments at the
 * bottom. opts.assetPath(assetId) gives the file of a picture, or null when it is not there. opts.markedPath(assetId, strokes)
 * gives the flattened copy of a marked-up picture (the picture with its strokes drawn on), or null when there is none.
 * opts.folderLabel(folderId) gives the name of a linked folder, or null when the doc has no such folder linked.
 */
function renderDoc(doc, opts = {}) {
  const assetPath = typeof opts.assetPath === 'function' ? opts.assetPath : () => null;
  const markedPath = typeof opts.markedPath === 'function' ? opts.markedPath : () => null;
  const folderLabel = typeof opts.folderLabel === 'function' ? opts.folderLabel : () => null;
  const out = [`# ${doc.title}   [${doc.id}, rev ${doc.rev}]`];
  for (const blk of doc.blocks) {
    const n = blk.node;
    const id = blk.id;
    const tag = blk.by === 'pm' ? ' (PM)' : '';
    const text = markedText(n) || '(empty)';
    if (n.type === 'heading') {
      out.push(`${'#'.repeat(n.attrs.level)} ${text}   [${id}]${tag}`);
    } else if (LIST_TYPES.includes(n.type)) {
      itemsOf(n).forEach((item, i) => {
        let mark = '• ';
        if (n.type === 'orderedList') mark = `${i + 1}. `;
        if (n.type === 'taskList') mark = item.attrs && item.attrs.checked ? '[x] ' : '[ ] ';
        out.push(`[${id}.${i + 1}] ${mark}${markedText(item) || '(empty)'}${tag}`);
      });
    } else if (n.type === 'docImage') {
      const strokes = Array.isArray(n.attrs.strokes) ? n.attrs.strokes : [];
      const marked = strokes.length > 0 ? markedPath(n.attrs.asset, strokes) : null;
      out.push(`[${id}] ${describeImage(n.attrs, assetPath(n.attrs.asset), marked)}${tag}`);
    } else if (n.type === 'video') {
      out.push(`[${id}] ${describeVideo(n.attrs, assetPath(n.attrs.asset))}${tag}`);
    } else if (n.type === 'folderLink') {
      out.push(`[${id}] ${describeFolder(n.attrs, folderLabel)}${tag}`);
    } else if (n.type === 'table') {
      const rows = Array.isArray(n.content) ? n.content : [];
      const cols = rows.reduce((max, r) => Math.max(max, (r.content || []).length), 0);
      out.push(`[${id}] table ${rows.length}x${cols}${tag}`);
      for (const r of rows) out.push(`     | ${(r.content || []).map((c) => plainText(c)).join(' | ')} |`);
    } else if (n.type === 'codeBlock') {
      out.push(`[${id}] code${tag}`);
      for (const line of textOf(n, false).split('\n')) out.push(`     ${line}`);
    } else if (n.type === 'blockquote') {
      out.push(`[${id}] > ${text}${tag}`);
    } else if (n.type === 'horizontalRule') {
      out.push(`[${id}] ---${tag}`);
    } else {
      out.push(`[${id}] ${text}${tag}`);
    }
  }
  const lines = commentLines(doc);
  if (lines.length > 0) out.push('Comments:', ...lines);
  return out.join('\n');
}

/**
 * The comments as the PM reads them: one line per comment with its ref, who wrote it, open or resolved, the words it is
 * on and the block they are in (or "not on any words"), then one line per reply under it, with the ref comment.r<n>.
 */
function commentLines(doc) {
  const out = [];
  for (const cid of Object.keys(doc.comments || {})) {
    const c = doc.comments[cid];
    const idx = anchorIndex(doc.blocks, cid);
    const pic = idx < 0 ? pictureWhere(doc, cid) : null;
    let where = 'not on any words';
    if (idx >= 0) where = `on "${clip(anchorText(doc.blocks, cid), QUOTE_MAX)}" in [${doc.blocks[idx].id}]`;
    else if (pic) where = pic;
    out.push(`[${cid}] ${c.by === 'pm' ? 'PM' : ownerLabel()}, ${c.resolved ? 'resolved' : 'open'}, ${where}: ${c.text}`);
    repliesOf(c).forEach((r, i) => out.push(`  [${cid}.r${i + 1}] ${r.by === 'pm' ? 'PM' : ownerLabel()}: ${r.text}`));
  }
  return out;
}

/** A stable JSON text for comparing nodes: keys sorted, so the same content always gives the same text. */
function stableJson(v) {
  return JSON.stringify(v, (k, val) => {
    if (!isObj(val)) return val;
    const sorted = {};
    for (const key of Object.keys(val).sort()) sorted[key] = val[key];
    return sorted;
  });
}

/** A node without the bid and by the server sets, for comparing content. */
function contentOf(node) {
  if (!node || !isObj(node.attrs)) return node;
  const { bid: _bid, by: _by, ...attrs } = node.attrs;
  return { ...node, attrs };
}

/** A copy of a task list with the ticks taken off, for comparing its text. */
function withoutTicks(node) {
  return { ...node, content: itemsOf(node).map((it) => ({ ...it, attrs: undefined })) };
}

/** One change, as the digest keeps it. noun says what kind of thing changed (text, section, image, comment, title). */
function entry(key, verb, noun, what, section) {
  return { key, verb, noun, what, section };
}

/** True for a block that is a picture or a video (its words are not text). */
function isPicture(node) {
  return node.type === 'docImage' || node.type === 'video';
}

/** The noun for a node's change: a section for a heading, an image for a picture, a video, text for anything else. */
function nounOf(node) {
  if (node.type === 'heading') return 'section';
  if (node.type === 'docImage') return 'image';
  if (node.type === 'video') return 'video';
  if (node.type === 'folderLink') return 'folder';
  return 'text';
}

/**
 * The changes one batch made, for the PM digest. before and after are docs (before the batch, and after it), ops the
 * applied ops from applyOps. Each change has a key (the block id, a tick key b7.2, c:<comment id>, or r:<comment id>:<reply
 * id>) so a later change to the same thing can replace it, the verb and noun, what it is about, and the section it is in.
 */
function changesOf(before, after, ops) {
  const out = [];
  const bIdx = new Map(before.blocks.map((b, i) => [b.id, i]));
  const aIdx = new Map(after.blocks.map((b, i) => [b.id, i]));
  for (const op of ops) {
    if (op.op === 'put') {
      putChange(out, before, after, bIdx, aIdx, op.id);
    } else if (op.op === 'del') {
      const bi = bIdx.get(op.id);
      if (bi === undefined) continue;
      const node = before.blocks[bi].node;
      out.push(entry(op.id, 'removed', nounOf(node), isPicture(node) ? null : plainText(node), sectionOf(before.blocks, bi)));
    } else if (op.op === 'title') {
      if (before.title !== after.title) out.push(entry('title', 'renamed', 'title', after.title, null));
    } else if (op.op === 'comment') {
      commentChange(out, before, after, op.id);
    } else if (op.op === 'reply') {
      const ai = placeIndex(after, op.id);
      out.push(entry(`r:${op.id}:${op.reply.id}`, 'reply', 'comment', op.reply.text, ai >= 0 ? sectionOf(after.blocks, ai) : null));
    } else if (op.op === 'uncomment') {
      const bc = before.comments[op.id];
      if (!bc || after.comments[op.id]) continue;
      const bi = placeIndex(before, op.id);
      out.push(entry(`c:${op.id}`, 'deleted', 'comment', null, bi >= 0 ? sectionOf(before.blocks, bi) : null));
    }
  }
  return out;
}

/** The changes of one put op: a new block, an edit, a tick, or a change of picture markup. */
function putChange(out, before, after, bIdx, aIdx, id) {
  const ai = aIdx.get(id);
  if (ai === undefined) return;
  const a = after.blocks[ai].node;
  const sec = sectionOf(after.blocks, ai);
  const bi = bIdx.get(id);
  if (bi === undefined) {
    out.push(entry(id, 'added', nounOf(a), isPicture(a) ? null : plainText(a), sec));
    return;
  }
  const b = before.blocks[bi].node;
  if (stableJson(contentOf(b)) === stableJson(contentOf(a))) return;
  if (a.type === 'docImage' && b.type === 'docImage') {
    if (stableJson(b.attrs.strokes || []) !== stableJson(a.attrs.strokes || [])) {
      out.push(entry(id, 'marked', 'image', (a.attrs.strokes || []).length, sec));
    }
    return;
  }
  if (a.type === 'taskList' && b.type === 'taskList') {
    const items = Math.min(itemsOf(a).length, itemsOf(b).length);
    for (let i = 0; i < items; i += 1) {
      const was = !!(itemsOf(b)[i].attrs && itemsOf(b)[i].attrs.checked);
      const now = !!(itemsOf(a)[i].attrs && itemsOf(a)[i].attrs.checked);
      if (was !== now) out.push(entry(`${id}.${i + 1}`, now ? 'ticked' : 'unticked', 'text', plainText(itemsOf(a)[i]), sec));
    }
    if (stableJson(contentOf(withoutTicks(a))) !== stableJson(contentOf(withoutTicks(b)))) {
      out.push(entry(id, 'edited', 'text', plainText(a), sec));
    }
    return;
  }
  // A video's words are its caption, and a picture or video in an edit has no words of its own.
  const what = a.type === 'video' ? clip(a.attrs.caption || '', LINE_MAX) : plainText(a);
  out.push(entry(id, 'edited', nounOf(a), what, a.type === 'heading' ? null : sec));
}

/** The change of one comment op: a new comment, a changed text, or resolved or reopened. */
function commentChange(out, before, after, cid) {
  const bc = before.comments[cid];
  const ac = after.comments[cid];
  if (!ac) return;
  const ai = placeIndex(after, cid);
  const sec = ai >= 0 ? sectionOf(after.blocks, ai) : null;
  const key = `c:${cid}`;
  if (!bc) out.push(entry(key, 'new', 'comment', ac.text, sec));
  else if (bc.text !== ac.text) out.push(entry(key, 'changed', 'comment', ac.text, sec));
  else if (!!bc.resolved !== !!ac.resolved) out.push(entry(key, ac.resolved ? 'resolved' : 'reopened', 'comment', ac.text, sec));
}

/**
 * Adds changes to the pending list (a Map by key). A change to a key replaces the older one, except that a block added
 * and then edited stays "added" with its newest text, and a block added and then removed drops out altogether.
 */
function mergeChanges(pending, changes) {
  for (const c of changes) {
    const prev = pending.get(c.key);
    if (prev && prev.verb === 'added' && c.verb === 'removed') {
      pending.delete(c.key);
    } else if (prev && prev.verb === 'added') {
      pending.set(c.key, { ...prev, what: c.what, section: c.section });
    } else {
      pending.set(c.key, c);
    }
  }
}

/** The words for one change in the digest, e.g. added "Low-poly...", ticked "Pick an engine", new comment "...". */
function phrase(e) {
  const q = (s) => `"${clip(s, QUOTE_MAX)}"`;
  switch (e.noun) {
    case 'image':
      if (e.verb === 'marked') {
        return e.what > 0 ? `marked up an image (${e.what} stroke${e.what === 1 ? '' : 's'})` : 'cleared the markup on an image';
      }
      return `${e.verb} an image`;
    case 'video':
      return `${e.verb} a video`;
    case 'section':
      return `${e.verb} section ${q(e.what)}`;
    case 'comment':
      if (e.verb === 'new') return `new comment ${q(e.what)}`;
      if (e.verb === 'reply') return `new reply ${q(e.what)}`;
      if (e.verb === 'deleted') return 'deleted a comment';
      return `${e.verb} a comment ${q(e.what)}`;
    case 'folder':
      return `${e.verb} folder block`;
    case 'title':
      return `renamed the doc to ${q(e.what)}`;
    default:
      return `${e.verb} ${q(e.what)}`;
  }
}

/**
 * The digest text for the PM about one doc: a header with the number of changes, one line per section (its changes
 * joined with semicolons), and a line that points at doc_read. entries are the pending changes, oldest first.
 */
function digestText(title, entries) {
  const n = entries.length;
  const groups = new Map();
  for (const e of entries) {
    const key = e.section || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(phrase(e));
  }
  const lines = [];
  for (const [sec, items] of groups) {
    lines.push(clip(`- ${sec ? `${sec}: ` : ''}${items.join('; ')}`, LINE_MAX));
  }
  return [
    `[Anvil doc] ${ownerName()} edited "${clip(title, 80)}" (${n} change${n === 1 ? '' : 's'} since your last look):`,
    ...lines,
    'Use doc_read to see it.',
  ].join('\n');
}

/** True when the bytes at offset are the ASCII text given. */
function textAt(buf, offset, text) {
  return buf.length >= offset + text.length && buf.toString('latin1', offset, offset + text.length) === text;
}

/**
 * The media type of a file's bytes: image/png, image/jpeg, image/gif, image/webp, video/mp4 or video/webm, or null for
 * anything else. Each one is told apart by its first bytes: a WebP is RIFF....WEBP, an MP4 has 'ftyp' at byte 4.
 */
function mediaType(buf) {
  for (const [type, bytes] of MAGIC) {
    if (buf.length >= bytes.length && bytes.every((b, i) => buf[i] === b)) return type;
  }
  if (textAt(buf, 0, 'GIF87a') || textAt(buf, 0, 'GIF89a')) return 'image/gif';
  if (textAt(buf, 0, 'RIFF') && textAt(buf, 8, 'WEBP')) return 'image/webp';
  if (textAt(buf, 4, 'ftyp')) return 'video/mp4';
  return null;
}

/** The picture type of a file's bytes (PNG, JPEG, GIF or WebP), or null. A video is not a picture. */
function imageType(buf) {
  const type = mediaType(buf);
  return type && type.startsWith('image/') ? type : null;
}

/** Skips a run of GIF data sub-blocks (each a length byte and its data, ending with a zero length) from offset i. */
function skipGifBlocks(buf, i) {
  let at = i;
  while (at < buf.length && buf[at] !== 0) at += buf[at] + 1;
  return at + 1;
}

/**
 * How many frames a GIF has: one per image descriptor (0x2C). Reads the blocks in order and stops at the trailer or at
 * anything it does not know, so a damaged file gives the frames it has. Returns 0 for a file too short to be a GIF.
 */
function gifFrames(buf) {
  if (buf.length < 13) return 0;
  let i = 13;
  const packed = buf[10];
  if (packed & 0x80) i += 3 * 2 ** ((packed & 7) + 1);
  let frames = 0;
  while (i < buf.length) {
    const block = buf[i];
    if (block === 0x3b) break;
    if (block === 0x2c) {
      frames += 1;
      // The descriptor is 10 bytes (its flags are the last), then an optional colour table, the code size and the data.
      const flags = buf[i + 9];
      i += 10;
      if (flags & 0x80) i += 3 * 2 ** ((flags & 7) + 1);
      i = skipGifBlocks(buf, i + 1);
    } else if (block === 0x21) {
      i = skipGifBlocks(buf, i + 2);
    } else {
      break;
    }
  }
  return frames;
}

/** True when a GIF has more than one frame, or a WebP has an ANIM chunk (the animation header). Other types are not animated. */
function isAnimated(buf) {
  const type = mediaType(buf);
  if (type === 'image/gif') return gifFrames(buf) > 1;
  if (type !== 'image/webp') return false;
  // The chunks after the RIFF header: each is a four-letter name, a little-endian size, and its data padded to an even size.
  let i = 12;
  while (i + 8 <= buf.length) {
    if (textAt(buf, i, 'ANIM')) return true;
    i += 8 + buf.readUInt32LE(i + 4) + (buf.readUInt32LE(i + 4) & 1);
  }
  return false;
}

/** The pixel size of a GIF or WebP file's bytes, from its header: { w, h }, or null when it cannot be read. */
function headerSize(buf, type) {
  if (type === 'image/gif') {
    if (buf.length < 10) return null;
    const w = buf.readUInt16LE(6);
    const h = buf.readUInt16LE(8);
    return w > 0 && h > 0 ? { w, h } : null;
  }
  const chunk = buf.toString('latin1', 12, 16);
  // VP8X: the canvas, one more than the stored size, in 24-bit numbers. VP8 (lossy) and VP8L (lossless): the frame's own size.
  if (chunk === 'VP8X' && buf.length >= 30) return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
  if (chunk === 'VP8 ' && buf.length >= 30) return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
  if (chunk === 'VP8L' && buf.length >= 25) {
    const bits = buf.readUInt32LE(21);
    return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

/** The pixel size of a PNG, JPEG, GIF or WebP file's bytes: { w, h }, or null when it cannot be read. */
function imageSize(buf) {
  const type = imageType(buf);
  if (type === 'image/gif' || type === 'image/webp') {
    const size = headerSize(buf, type);
    return size && size.w > 0 && size.h > 0 ? size : null;
  }
  if (type === 'image/png') {
    if (buf.length < 24 || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    return w > 0 && h > 0 ? { w, h } : null;
  }
  if (type === 'image/jpeg') {
    let i = 2;
    while (i + 4 <= buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1];
      if (marker === 0xff) {
        i += 1;
      } else if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
      } else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (i + 9 > buf.length) return null;
        const h = buf.readUInt16BE(i + 5);
        const w = buf.readUInt16BE(i + 7);
        return w > 0 && h > 0 ? { w, h } : null;
      } else {
        i += 2 + buf.readUInt16BE(i + 2);
      }
    }
  }
  return null;
}

/** A number for SVG, rounded to two decimals. */
function round(n) {
  return Math.round(n * 100) / 100;
}

/** Text escaped for HTML: the five characters that can start markup or end an attribute. */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** SVG shapes for the strokes of one picture, in pixels of the picture (w x h). */
function strokesSvg(strokes, w, h) {
  return strokes.map((s) => {
    const sw = round(s.w * w);
    const c = esc(s.c);
    if (s.k === 'pen') {
      const pts = s.p.map(([x, y]) => `${round(x * w)},${round(y * h)}`).join(' ');
      return `<polyline fill="none" stroke="${c}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" points="${pts}"/>`;
    }
    if (s.k === 'arrow') {
      const [x1, y1, x2, y2] = [s.a[0] * w, s.a[1] * h, s.a[2] * w, s.a[3] * h];
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const len = Math.max(10, sw * 4);
      const left = [x2 - len * Math.cos(ang - 0.45), y2 - len * Math.sin(ang - 0.45)];
      const right = [x2 - len * Math.cos(ang + 0.45), y2 - len * Math.sin(ang + 0.45)];
      const head = [[x2, y2], left, right].map(([x, y]) => `${round(x)},${round(y)}`).join(' ');
      return `<line x1="${round(x1)}" y1="${round(y1)}" x2="${round(x2)}" y2="${round(y2)}" stroke="${c}" stroke-width="${sw}" stroke-linecap="round"/>`
        + `<polygon points="${head}" fill="${c}"/>`;
    }
    const [x, y, bw, bh] = s.r;
    return `<rect x="${round(x * w)}" y="${round(y * h)}" width="${round(bw * w)}" height="${round(bh * h)}" fill="none" stroke="${c}" stroke-width="${sw}"/>`;
  }).join('');
}

/**
 * The HTML of inline content: text with its marks (bold, italic, strike, code, highlight, comment anchor). A paragraph
 * or a heading gives its text; a node with other children gives their inline HTML.
 */
function inlineHtml(node) {
  if (node.type === 'hardBreak') return '<br>';
  if (node.type === 'text') {
    let s = esc(node.text);
    for (const m of node.marks || []) {
      if (m.type === 'bold') s = `<strong>${s}</strong>`;
      else if (m.type === 'italic') s = `<em>${s}</em>`;
      else if (m.type === 'strike') s = `<s>${s}</s>`;
      else if (m.type === 'code') s = `<code>${s}</code>`;
    }
    for (const m of node.marks || []) {
      if (m.type === 'highlight') s = `<mark data-color="${esc(m.attrs.color)}">${s}</mark>`;
      else if (m.type === 'comment') s = `<span class="doc-comment" data-cid="${esc(m.attrs.cid)}">${s}</span>`;
    }
    return s;
  }
  return (node.content || []).map(inlineHtml).join('');
}

/** The HTML of the content of a list item or a cell: its paragraphs as inline text, anything else as a block. */
function innerHtml(node, ctx) {
  const inline = ['paragraph', 'text', 'hardBreak'];
  return (node.content || []).map((c) => (inline.includes(c.type) ? inlineHtml(c) : blockHtml(c, ctx))).join('');
}

/** The HTML of one picture: the picture as a data: URL, with its strokes drawn over it as SVG. */
function imageHtml(attrs, ctx) {
  const asset = ctx.loadAsset(attrs.asset);
  const alt = esc(attrs.alt || '');
  if (!asset) return `<figure class="doc-img"><p>[picture missing]</p></figure>`;
  const src = `data:${asset.type};base64,${asset.buffer.toString('base64')}`;
  const strokes = Array.isArray(attrs.strokes) ? attrs.strokes : [];
  const svg = strokes.length > 0
    ? `<svg class="doc-strokes" viewBox="0 0 ${attrs.w} ${attrs.h}" aria-hidden="true">${strokesSvg(strokes, attrs.w, attrs.h)}</svg>`
    : '';
  return `<figure class="doc-img"><div class="doc-frame"><img src="${src}" alt="${alt}">${svg}</div></figure>`;
}

/**
 * The HTML of one video: the video as a data: URL in a player with its controls, and its caption under it. autoplay plays
 * it muted and looping (browsers only start a video on its own when it is muted). A video that is not given (ctx.loadAsset
 * gives null for it) is a plain line saying so.
 */
function videoHtml(attrs, ctx) {
  const asset = ctx.loadAsset(attrs.asset);
  const caption = attrs.caption ? `<figcaption>${esc(attrs.caption)}</figcaption>` : '';
  if (!asset) return `<figure class="doc-video"><p>[video not included in this page]</p>${caption}</figure>`;
  const src = `data:${asset.type};base64,${asset.buffer.toString('base64')}`;
  const auto = attrs.autoplay ? ' autoplay muted loop' : '';
  return `<figure class="doc-video"><video controls preload="metadata" playsinline${auto} src="${src}"></video>${caption}</figure>`;
}

/** The HTML of one top-level node (or of a list item, a cell, a quote). ctx.loadAsset gives picture bytes. */
function blockHtml(node, ctx) {
  switch (node.type) {
    case 'paragraph':
      return `<p>${inlineHtml(node) || '<br>'}</p>`;
    case 'heading': {
      const level = Math.min(node.attrs.level + 1, 4);
      return `<h${level}>${innerHtml(node, ctx)}</h${level}>`;
    }
    case 'bulletList':
      return `<ul>${itemsOf(node).map((it) => `<li>${innerHtml(it, ctx)}</li>`).join('')}</ul>`;
    case 'orderedList':
      return `<ol>${itemsOf(node).map((it) => `<li>${innerHtml(it, ctx)}</li>`).join('')}</ol>`;
    case 'taskList':
      return `<ul class="doc-tasks">${itemsOf(node).map((it) => {
        const checked = it.attrs && it.attrs.checked ? ' checked' : '';
        return `<li><input type="checkbox" disabled${checked}> ${innerHtml(it, ctx)}</li>`;
      }).join('')}</ul>`;
    case 'blockquote':
      return `<blockquote>${(node.content || []).map((c) => blockHtml(c, ctx)).join('')}</blockquote>`;
    case 'codeBlock':
      return `<pre><code>${esc(textOf(node, false))}</code></pre>`;
    case 'horizontalRule':
      return '<hr>';
    case 'table': {
      const rows = (node.content || []).map((r) => {
        const cells = (r.content || []).map((c) => {
          const tag = c.type === 'tableHeader' ? 'th' : 'td';
          return `<${tag}>${innerHtml(c, ctx)}</${tag}>`;
        }).join('');
        return `<tr>${cells}</tr>`;
      }).join('');
      return `<table>${rows}</table>`;
    }
    case 'docImage':
      return imageHtml(node.attrs, ctx);
    case 'video':
      return videoHtml(node.attrs, ctx);
    case 'folderLink': {
      // A folder is a link-like name in the export (no picture): the folder's label, or that it is no longer linked.
      const label = ctx.folderLabel(node.attrs.folderId);
      return label ? `<p class="doc-folder">Folder: ${esc(label)}</p>` : '<p class="doc-folder doc-folder-gone">Folder no longer linked</p>';
    }
    default:
      return `<p>${esc(textOf(node, false))}</p>`;
  }
}

/** Standing style for the export page. Plain, readable, and it wraps long words. */
const EXPORT_CSS = [
  'body{margin:0;background:#fff;color:#1a1d22;font:16px/1.55 system-ui,-apple-system,Segoe UI,sans-serif}',
  'main{max-width:760px;margin:0 auto;padding:16px;overflow-wrap:anywhere}',
  'h1{font-size:1.8em;margin:.4em 0}h2,h3,h4{margin:1.2em 0 .4em}',
  'mark{background:#ffe27a;padding:0 .1em}',
  '.doc-comment{border-bottom:2px solid #e8930f}',
  'blockquote{margin:1em 0;padding-left:1em;border-left:3px solid #ccc;color:#444}',
  'pre{background:#f3f4f6;padding:10px;overflow-x:auto;white-space:pre-wrap}',
  'table{border-collapse:collapse;max-width:100%}td,th{border:1px solid #ccc;padding:4px 8px;vertical-align:top}',
  '.doc-img{margin:1em 0}.doc-frame{position:relative;display:inline-block;max-width:100%}',
  '.doc-frame img{display:block;max-width:100%;height:auto}',
  '.doc-strokes{position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none}',
  '.comments{margin-top:2em;border-top:1px solid #ddd;padding-top:1em;font-size:.95em}',
  '.doc-tasks{list-style:none;padding-left:0}',
  '.doc-folder{text-decoration:underline}.doc-folder-gone{text-decoration:none;color:#6b7078}',
  '.doc-video{margin:1em 0}.doc-video video{display:block;max-width:100%}.doc-video figcaption{margin-top:.3em;color:#444;font-size:.95em}',
].join('\n');

/**
 * A standalone HTML page of the doc: no scripts, pictures inlined as data: URLs with their strokes drawn over them as
 * SVG, highlights as <mark>, and the comments listed at the bottom. loadAsset(assetId) gives { type, buffer } for a
 * picture, or null when it is missing. opts.title sets the page title (default: the doc title). opts.folderLabel(folderId)
 * gives the name of a linked folder, or null when it is not linked.
 */
function toHtml(doc, loadAsset, opts = {}) {
  const ctx = {
    loadAsset: typeof loadAsset === 'function' ? loadAsset : () => null,
    folderLabel: typeof opts.folderLabel === 'function' ? opts.folderLabel : () => null,
  };
  const body = doc.blocks.map((b) => blockHtml(b.node, ctx)).join('\n');
  const cids = Object.keys(doc.comments || {});
  let comments = '';
  if (cids.length > 0) {
    const items = cids.map((cid) => {
      const c = doc.comments[cid];
      const anchor = anchorText(doc.blocks, cid);
      const pic = anchor ? null : pictureWhere(doc, cid);
      const on = anchor ? ` on <q>${esc(clip(anchor, QUOTE_MAX))}</q>` : pic ? ` ${esc(pic)}` : '';
      const replies = repliesOf(c);
      const sub = replies.length > 0
        ? `<ul>${replies.map((r) => `<li>${r.by === 'pm' ? 'PM' : ownerLabel()}: ${esc(r.text)}</li>`).join('')}</ul>`
        : '';
      return `<li><strong>${esc(cid)}</strong> (${c.by === 'pm' ? 'PM' : ownerLabel()}, ${c.resolved ? 'resolved' : 'open'})${on}: ${esc(c.text)}${sub}</li>`;
    }).join('');
    comments = `\n<section class="comments"><h2>Comments</h2><ul>${items}</ul></section>`;
  }
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${esc(opts.title || doc.title)}</title>`,
    `<style>\n${EXPORT_CSS}\n</style>`,
    '</head>',
    '<body>',
    '<main>',
    `<h1>${esc(doc.title)}</h1>`,
    body + comments,
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/**
 * The page name a doc is published under on wrappit: doc-<slug>-<6 hex>. The slug is the title in lower case, each run of
 * characters that are not a-z or 0-9 made into one dash, trimmed and cut to 40 characters. An empty slug falls back to
 * the doc id. The 6 hex characters are the start of the doc id, so two docs with one title never share a page.
 */
function exportPageName(doc) {
  const slug = String(doc.title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return `doc-${slug || doc.id}-${doc.id.slice(4, 10)}`;
}

module.exports = {
  fail,
  newDocId,
  newAssetId,
  isDocId,
  isAssetId,
  isBlockId,
  cleanTitle,
  newDoc,
  buildNode,
  itemNode,
  joinItem,
  withItem,
  withText,
  itemsOf,
  applyOps,
  newCommentId,
  repliesOf,
  markWords,
  freeIds,
  parseRef,
  resolveRef,
  headingsOf,
  findSection,
  sectionEnd,
  sectionOf,
  anchorIndex,
  plainText,
  renderDoc,
  describeStrokes,
  strokesSvg,
  stableJson,
  changesOf,
  mergeChanges,
  digestText,
  mediaType,
  imageType,
  imageSize,
  isAnimated,
  isPicture,
  pinNumber,
  toHtml,
  exportPageName,
  KIND_TYPE,
  LIST_TYPES,
};
