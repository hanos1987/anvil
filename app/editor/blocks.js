'use strict';
// Pure block helpers for the shared doc editor: plain text of a block, the diff between two block lists, and applying
// ops the way the server does. No DOM and no TipTap here, so node:test can load this file on its own.
// A block is { id, node, by } where node is the ProseMirror JSON of one top-level node, and by is 'owner' or 'pm'.

const DEFAULT_BY = 'owner';
const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/**
 * A string of n random lowercase letters and digits. Used for block ids and stroke ids. Math.random is enough here:
 * the ids only have to be unique within one doc, and the code checks for that.
 */
function randomChars(n) {
  let out = '';
  for (let i = 0; i < n; i += 1) out += ID_CHARS[Math.floor(Math.random() * ID_CHARS.length)];
  return out;
}

/**
 * A new client block id: 'c-' and six random characters. The caller checks it against the ids already in use.
 */
function newBlockId() {
  return `c-${randomChars(6)}`;
}

/**
 * Plain text of one ProseMirror JSON node. Text and hard breaks join with no gap. Block children (list items, rows,
 * paragraphs in a cell) go on their own lines. Table cells in a row are separated by ' | '. Marks are dropped, so the
 * text is the same whatever formatting it has. An image gives its alt text, or '' when it has none. A video gives its caption.
 */
function blockText(node) {
  if (!node) return '';
  if (node.type === 'text') return node.text || '';
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'docImage') return String((node.attrs && node.attrs.alt) || '');
  if (node.type === 'video') return String((node.attrs && node.attrs.caption) || '');
  const kids = node.content || [];
  if (kids.length === 0) return '';
  if (kids.every((k) => k.type === 'text' || k.type === 'hardBreak')) return kids.map(blockText).join('');
  const sep = node.type === 'tableRow' ? ' | ' : node.type === 'tableCell' || node.type === 'tableHeader' ? ' ' : '\n';
  return kids.map(blockText).join(sep);
}

/**
 * A JSON string with the keys sorted, so two nodes with the same content compare equal whatever order their keys came in.
 */
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/**
 * The ops that turn oldBlocks into newBlocks. Removed blocks give a del first. Then each new block, in new order, gets
 * a put: a new block or a changed one gets a put with its node, and a block that moved (or is new) also gets `after`,
 * the id of the block before it (null for the very start). A block that only changed in place gets a put without
 * `after`, so the server keeps its position.
 */
function diffBlocks(oldBlocks, newBlocks) {
  const before = new Map();
  let prevOld = null;
  for (const b of oldBlocks || []) {
    before.set(b.id, { key: canon(b.node), prevId: prevOld });
    prevOld = b.id;
  }
  const nowIds = new Set((newBlocks || []).map((b) => b.id));
  const ops = [];
  for (const id of before.keys()) {
    if (!nowIds.has(id)) ops.push({ op: 'del', id });
  }
  let prevNew = null;
  for (const b of newBlocks || []) {
    const was = before.get(b.id);
    const moved = !was || was.prevId !== prevNew;
    if (!was || moved || was.key !== canon(b.node)) {
      const op = { op: 'put', id: b.id, node: b.node };
      if (!was || moved) op.after = prevNew;
      ops.push(op);
    }
    prevNew = b.id;
  }
  return ops;
}

/**
 * True for an empty paragraph block (no text, no picture, no list): the kind of block the editor keeps at the end of the doc.
 */
function isEmptyParagraph(node) {
  return !!node && node.type === 'paragraph' && blockText(node) === '';
}

/**
 * The blocks the server should know about. A placeholder (an empty paragraph the editor added at the end, see TrailingBlock
 * in extensions.js) stays out of this list until the owner types in it. `placeholders` is a Set of block ids and is kept up to
 * date here: an id whose block the owner has filled in, or that is no longer in the list, is taken out of it.
 */
function syncableBlocks(list, placeholders) {
  if (!placeholders || !placeholders.size) return list.slice();
  const out = [];
  for (const b of list) {
    if (placeholders.has(b.id)) {
      if (isEmptyParagraph(b.node)) continue;
      placeholders.delete(b.id);
    }
    out.push(b);
  }
  for (const id of [...placeholders]) {
    if (!list.some((b) => b.id === id)) placeholders.delete(id);
  }
  return out;
}

/**
 * A block id that is not in the used set yet. The id is added to the set before it is returned.
 */
function freshBlockId(used) {
  let id;
  do {
    id = newBlockId();
  } while (used.has(id));
  used.add(id);
  return id;
}

/**
 * The node with its bid set to the block id, and its by set (default 'owner'). The input is not changed.
 */
function withBid(node, id) {
  const attrs = Object.assign({}, node.attrs, { bid: id });
  attrs.by = attrs.by || DEFAULT_BY;
  return Object.assign({}, node, { attrs });
}

/**
 * Applies put and del ops to a block list and returns the new list, the same way the server does. Ops for title, comment
 * and uncomment do not touch blocks, so they are skipped. A put without `after` on a block that exists replaces its node
 * and keeps its place. A put with `after` moves it to just after that block (null means the very start). A new block
 * with no `after` goes at the end, and so does one whose `after` block is unknown. An existing block whose `after` is
 * unknown keeps its place.
 */
function applyOps(blocks, ops) {
  let list = (blocks || []).map((b) => ({ id: b.id, node: b.node, by: b.by }));
  for (const op of ops || []) {
    if (!op) continue;
    if (op.op === 'del') {
      list = list.filter((b) => b.id !== op.id);
      continue;
    }
    if (op.op !== 'put' || !op.id || !op.node) continue;
    const node = withBid(op.node, op.id);
    const rec = { id: op.id, node, by: node.attrs.by };
    const at = list.findIndex((b) => b.id === op.id);
    if (at >= 0 && !('after' in op)) {
      list[at] = rec;
      continue;
    }
    const without = at >= 0 ? list.filter((_, i) => i !== at) : list.slice();
    let target;
    if (op.after === null) target = 0;
    else {
      const p = without.findIndex((b) => b.id === op.after);
      target = p >= 0 ? p + 1 : (at >= 0 ? -1 : without.length);
    }
    if (target < 0) {
      list[at] = rec;
      continue;
    }
    without.splice(target, 0, rec);
    list = without;
  }
  return list;
}

module.exports = {
  DEFAULT_BY,
  randomChars,
  newBlockId,
  freshBlockId,
  blockText,
  canon,
  diffBlocks,
  withBid,
  applyOps,
  isEmptyParagraph,
  syncableBlocks,
};
