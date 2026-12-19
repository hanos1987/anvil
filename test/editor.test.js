'use strict';

// The owner's name in the text the server shows. A generic name, so tests never need a real one.
process.env.ANVIL_OWNER_NAME = 'Sam';
// Tests for the shared doc editor's pure parts: block diffs and ops (app/editor/blocks.js), stroke checks and undo
// (app/editor/strokes.js), the AutoLinks decorations (app/editor/extensions.js), and a load check on the built bundle
// (app/renderer/doc-editor.js). The TipTap side runs in a browser and is smoke-tested separately; nothing here needs a DOM.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const blocks = require('../app/editor/blocks.js');
const strokes = require('../app/editor/strokes.js');
const { shouldOpenOnClick, pictureAspect, pictureInfo } = require('../app/editor/image-node.js');

const REPO = path.resolve(__dirname, '..');

/**
 * A top-level paragraph block with plain text, in the shape the server stores.
 */
function para(id, text, by = 'owner') {
  const node = { type: 'paragraph', attrs: { bid: id, by } };
  if (text) node.content = [{ type: 'text', text }];
  return { id, node, by };
}

/**
 * A heading block, the same shape as para.
 */
function heading(id, text, by = 'pm') {
  return { id, node: { type: 'heading', attrs: { bid: id, by, level: 2 }, content: [{ type: 'text', text }] }, by };
}

/**
 * Applies ops and checks the result is the target list, in order and in content.
 */
function assertRoundTrip(oldList, newList) {
  const ops = blocks.diffBlocks(oldList, newList);
  const got = blocks.applyOps(oldList, ops);
  assert.equal(blocks.canon(got), blocks.canon(newList));
  return ops;
}

test('diffBlocks gives no ops when nothing changed', () => {
  const list = [para('b1', 'one'), para('b2', 'two')];
  assert.deepEqual(blocks.diffBlocks(list, list.map((b) => JSON.parse(JSON.stringify(b)))), []);
});

test('diffBlocks ignores key order inside a node', () => {
  const a = [{ id: 'b1', node: { type: 'paragraph', attrs: { bid: 'b1', by: 'owner' } }, by: 'owner' }];
  const b = [{ id: 'b1', node: { attrs: { by: 'owner', bid: 'b1' }, type: 'paragraph' }, by: 'owner' }];
  assert.deepEqual(blocks.diffBlocks(a, b), []);
});

test('diffBlocks puts a new block after its predecessor, or at the start with null', () => {
  const old = [para('b1', 'one'), para('b2', 'two')];
  const atEnd = [...old, para('b3', 'three')];
  assert.deepEqual(blocks.diffBlocks(old, atEnd), [
    { op: 'put', id: 'b3', node: atEnd[2].node, after: 'b2' },
  ]);
  // b1's predecessor changed from none to b0, so it gets a put too (its position is unchanged in effect).
  const atStart = [para('b0', 'zero'), ...old];
  const ops = blocks.diffBlocks(old, atStart);
  assert.deepEqual(ops, [
    { op: 'put', id: 'b0', node: atStart[0].node, after: null },
    { op: 'put', id: 'b1', node: old[0].node, after: 'b0' },
  ]);
  assertRoundTrip(old, atStart);
  assertRoundTrip(old, atEnd);
});

test('diffBlocks inserts in the middle', () => {
  const old = [para('b1', 'one'), para('b2', 'two')];
  const mid = [para('b1', 'one'), para('b9', 'new'), para('b2', 'two')];
  const ops = assertRoundTrip(old, mid);
  assert.deepEqual(ops, [
    { op: 'put', id: 'b9', node: mid[1].node, after: 'b1' },
    { op: 'put', id: 'b2', node: old[1].node, after: 'b9' },
  ]);
});

test('diffBlocks changes a block in place without after, so the position stays', () => {
  const old = [para('b1', 'one'), para('b2', 'two'), para('b3', 'three')];
  const changed = [para('b1', 'one'), para('b2', 'TWO'), para('b3', 'three')];
  const ops = assertRoundTrip(old, changed);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].op, 'put');
  assert.equal(ops[0].id, 'b2');
  assert.equal('after' in ops[0], false);
});

test('diffBlocks moves a block with after, and the rest of the order holds', () => {
  const old = [para('b1', 'one'), para('b2', 'two'), para('b3', 'three')];
  const moved = [para('b3', 'three'), para('b1', 'one'), para('b2', 'two')];
  const ops = assertRoundTrip(old, moved);
  assert.ok(ops.every((op) => op.op === 'put' && 'after' in op));
});

test('diffBlocks deletes a removed block first, and round-trips', () => {
  const old = [para('b1', 'one'), para('b2', 'two'), para('b3', 'three')];
  const gone = [para('b1', 'one'), para('b3', 'three')];
  const ops = assertRoundTrip(old, gone);
  assert.deepEqual(ops[0], { op: 'del', id: 'b2' });
});

test('diffBlocks replaces a block whose node changed type', () => {
  const old = [para('b1', 'one'), para('b2', 'two')];
  const replaced = [para('b1', 'one'), heading('b2', 'two')];
  const ops = assertRoundTrip(old, replaced);
  assert.deepEqual(ops, [{ op: 'put', id: 'b2', node: replaced[1].node }]);
});

test('diffBlocks and applyOps round-trip on random edits', () => {
  // A seeded generator, so a failure can be run again.
  let seed = 7;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  for (let round = 0; round < 200; round += 1) {
    const old = [];
    const n = rnd(8);
    for (let i = 0; i < n; i += 1) old.push(para(`b${i + 1}`, `t${rnd(3)}`, rnd(2) ? 'owner' : 'pm'));
    const next = old.map((b) => ({ ...b, node: JSON.parse(JSON.stringify(b.node)) }));
    const edits = 1 + rnd(4);
    for (let e = 0; e < edits; e += 1) {
      const kind = rnd(4);
      if (kind === 0 && next.length) next.splice(rnd(next.length), 1);
      else if (kind === 1 && next.length) {
        const i = rnd(next.length);
        next[i] = para(next[i].id, `edit${rnd(5)}`, next[i].by);
      } else if (kind === 2 && next.length > 1) {
        const [moved] = next.splice(rnd(next.length), 1);
        next.splice(rnd(next.length + 1), 0, moved);
      } else {
        next.splice(rnd(next.length + 1), 0, para(`n${round}_${e}`, `new${e}`));
      }
    }
    assertRoundTrip(old, next);
  }
});

test('applyOps: a put with after moves; unknown after keeps an existing block and appends a new one', () => {
  const old = [para('b1', 'one'), para('b2', 'two')];
  const moved = blocks.applyOps(old, [{ op: 'put', id: 'b2', node: para('b2', 'two').node, after: null }]);
  assert.deepEqual(moved.map((b) => b.id), ['b2', 'b1']);
  const kept = blocks.applyOps(old, [{ op: 'put', id: 'b1', node: para('b1', 'ONE').node, after: 'zz' }]);
  assert.deepEqual(kept.map((b) => b.id), ['b1', 'b2']);
  assert.equal(blocks.blockText(kept[0].node), 'ONE');
  const appended = blocks.applyOps(old, [{ op: 'put', id: 'b5', node: para('b5', 'five').node, after: 'zz' }]);
  assert.deepEqual(appended.map((b) => b.id), ['b1', 'b2', 'b5']);
  const noAfter = blocks.applyOps(old, [{ op: 'put', id: 'b6', node: para('b6', 'six').node }]);
  assert.deepEqual(noAfter.map((b) => b.id), ['b1', 'b2', 'b6']);
});

test('applyOps: del removes, unknown del is ignored, title and comment ops leave blocks alone', () => {
  const old = [para('b1', 'one'), para('b2', 'two')];
  const out = blocks.applyOps(old, [
    { op: 'title', title: 'New title' },
    { op: 'comment', id: 'c1', text: 'hi' },
    { op: 'uncomment', id: 'c1' },
    { op: 'del', id: 'b1' },
    { op: 'del', id: 'nope' },
  ]);
  assert.deepEqual(out.map((b) => b.id), ['b2']);
});

test('applyOps sets the bid on the node and keeps the by the node carries', () => {
  const out = blocks.applyOps([], [{ op: 'put', id: 'b1', node: { type: 'paragraph', attrs: { by: 'pm' } }, after: null }]);
  assert.equal(out[0].node.attrs.bid, 'b1');
  assert.equal(out[0].by, 'pm');
});

test('blockText reads plain text and drops marks', () => {
  const node = {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'Low-poly ', marks: [{ type: 'bold' }] },
      { type: 'text', text: 'platformer', marks: [{ type: 'highlight', attrs: { color: '#ffe066' } }] },
      { type: 'hardBreak' },
      { type: 'text', text: 'next' },
    ],
  };
  assert.equal(blocks.blockText(node), 'Low-poly platformer\nnext');
});

test('blockText joins list items on their own lines', () => {
  const list = {
    type: 'bulletList',
    content: [
      { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }] },
      { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'second' }] }] },
    ],
  };
  assert.equal(blocks.blockText(list), 'first\nsecond');
  const task = {
    type: 'taskList',
    content: [{ type: 'taskItem', attrs: { checked: true }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'done' }] }] }],
  };
  assert.equal(blocks.blockText(task), 'done');
});

test('blockText puts table cells on one line with pipes between them', () => {
  const cell = (t) => ({ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });
  const table = {
    type: 'table',
    content: [
      { type: 'tableRow', content: [cell('a'), cell('b')] },
      { type: 'tableRow', content: [cell('c'), cell('d')] },
    ],
  };
  assert.equal(blocks.blockText(table), 'a | b\nc | d');
});

test('blockText gives the alt text of a picture, and nothing for an empty block', () => {
  assert.equal(blocks.blockText({ type: 'docImage', attrs: { alt: 'Box art' } }), 'Box art');
  assert.equal(blocks.blockText({ type: 'docImage', attrs: {} }), '');
  assert.equal(blocks.blockText({ type: 'paragraph' }), '');
  assert.equal(blocks.blockText(null), '');
});

test('newBlockId and freshBlockId make client ids that the server accepts and never reuse one', () => {
  assert.match(blocks.newBlockId(), /^c-[a-z0-9]{6}$/);
  const used = new Set(['c-aaaaaa']);
  const id = blocks.freshBlockId(used);
  assert.notEqual(id, 'c-aaaaaa');
  assert.ok(used.has(id));
});

test('normaliseStroke keeps a good pen stroke and clamps its points to the picture', () => {
  const s = strokes.normaliseStroke({ k: 'pen', c: '#D64A1F', w: 0.01, p: [[-1, 0.2], [0.5, 0.5], [2, 3]] });
  assert.equal(s.k, 'pen');
  assert.equal(s.c, '#d64a1f');
  assert.equal(s.w, 0.01);
  assert.deepEqual(s.p[0], [0, 0.2]);
  assert.deepEqual(s.p[s.p.length - 1], [1, 1]);
  assert.match(s.id, /^s-[a-z0-9]{6}$/);
});

test('normaliseStroke refuses bad kinds, pen strokes with fewer than two points, and empty arrows and boxes', () => {
  assert.equal(strokes.normaliseStroke(null), null);
  assert.equal(strokes.normaliseStroke({ k: 'text', p: [] }), null);
  assert.equal(strokes.normaliseStroke({ k: 'pen', p: [[0.1, 0.1]] }), null);
  assert.equal(strokes.normaliseStroke({ k: 'pen', p: [[0.1, 0.1], [0.1001, 0.1]] }), null);
  assert.equal(strokes.normaliseStroke({ k: 'arrow', a: [0.2, 0.2, 0.2, 0.2] }), null);
  assert.equal(strokes.normaliseStroke({ k: 'box', r: [0.2, 0.2, 0, 0.3] }), null);
  assert.equal(strokes.normaliseStroke({ k: 'pen', p: [[NaN, 0], [0.5, 0.5]] }), null);
});

test('normaliseStroke falls back for a bad colour and a bad width, and fixes a bad id', () => {
  const s = strokes.normaliseStroke({ k: 'arrow', id: 'nope!', c: 'red', w: 'thick', a: [0.1, 0.1, 0.5, 0.5] });
  assert.equal(s.c, strokes.COLOURS[0]);
  assert.equal(s.w, strokes.DEFAULT_WIDTH);
  assert.match(s.id, /^s-[a-z0-9]{6}$/);
  assert.deepEqual(s.a, [0.1, 0.1, 0.5, 0.5]);
});

test('normaliseStroke keeps a box inside the picture', () => {
  const s = strokes.normaliseStroke({ k: 'box', r: [0.8, 0.9, 0.5, 0.5] });
  assert.deepEqual(s.r, [0.8, 0.9, 0.2, 0.1]);
});

test('normaliseStrokes drops the bad ones and keeps the order of the rest', () => {
  const list = strokes.normaliseStrokes([
    { k: 'box', r: [0.1, 0.1, 0.2, 0.2] },
    { k: 'pen', p: [[0.5, 0.5]] },
    { k: 'arrow', a: [0.1, 0.1, 0.9, 0.9] },
  ]);
  assert.deepEqual(list.map((s) => s.k), ['box', 'arrow']);
  assert.deepEqual(strokes.normaliseStrokes('not a list'), []);
});

test('simplifyPoints drops points closer than the gap and keeps the last point', () => {
  const pts = [[0, 0], [0.001, 0], [0.002, 0], [0.0035, 0], [0.0036, 0]];
  const out = strokes.simplifyPoints(pts, 0.002);
  assert.deepEqual(out, [[0, 0], [0.002, 0], [0.0036, 0]]);
  assert.deepEqual(strokes.simplifyPoints([], 0.002), []);
  assert.deepEqual(strokes.simplifyPoints([[0.5, 0.5]]), [[0.5, 0.5]]);
});

test('a long pen path is simplified to a short one', () => {
  const pts = [];
  for (let i = 0; i <= 1000; i += 1) pts.push([i / 1000, 0.5 + Math.sin(i / 50) * 0.1]);
  const s = strokes.normaliseStroke({ k: 'pen', p: pts });
  assert.ok(s.p.length < pts.length * 0.75, `kept ${s.p.length} of ${pts.length}`);
  assert.deepEqual(s.p[s.p.length - 1], pts[pts.length - 1].map((v) => Math.round(v * 10000) / 10000));
});

test('normalisePoint maps a screen point to 0..1 of the picture box', () => {
  const rect = { left: 100, top: 50, width: 200, height: 100 };
  assert.deepEqual(strokes.normalisePoint(200, 100, rect), [0.5, 0.5]);
  assert.deepEqual(strokes.normalisePoint(50, 400, rect), [0, 1]);
  assert.equal(strokes.normalisePoint(1, 1, { left: 0, top: 0, width: 0, height: 10 }), null);
  assert.equal(strokes.normalisePoint(1, 1, null), null);
});

test('withStroke adds one stroke at the end and withoutLastStroke undoes exactly that one', () => {
  const a = strokes.normaliseStroke({ k: 'box', r: [0.1, 0.1, 0.2, 0.2] });
  const b = strokes.normaliseStroke({ k: 'arrow', a: [0.1, 0.1, 0.9, 0.9] });
  const one = strokes.withStroke([], a);
  const two = strokes.withStroke(one, b);
  assert.deepEqual(two, [a, b]);
  assert.deepEqual(strokes.withoutLastStroke(two), [a]);
  assert.deepEqual(strokes.withoutLastStroke(one), []);
  assert.deepEqual(strokes.withoutLastStroke([]), []);
  assert.equal(one.length, 1, 'the list passed in is not changed');
});

test('isEmptyParagraph is true only for a paragraph with no text', () => {
  assert.equal(blocks.isEmptyParagraph({ type: 'paragraph', attrs: { bid: 'b1', by: 'owner' } }), true);
  assert.equal(blocks.isEmptyParagraph(para('b1', 'hi').node), false);
  assert.equal(blocks.isEmptyParagraph({ type: 'heading', attrs: { level: 2 } }), false);
  assert.equal(blocks.isEmptyParagraph({ type: 'taskList', content: [] }), false);
  assert.equal(blocks.isEmptyParagraph(null), false);
});

test('syncableBlocks keeps an empty placeholder out until the owner types in it, then lets it through', () => {
  const placeholders = new Set(['p1']);
  const list = [para('b1', 'one'), para('p1', '')];
  assert.deepEqual(blocks.syncableBlocks(list, placeholders).map((b) => b.id), ['b1']);
  assert.ok(placeholders.has('p1'), 'an empty placeholder stays in the set');

  list[1] = para('p1', 'typed');
  assert.deepEqual(blocks.syncableBlocks(list, placeholders).map((b) => b.id), ['b1', 'p1']);
  assert.equal(placeholders.has('p1'), false, 'a placeholder Sam typed in is taken out of the set');
});

test('syncableBlocks drops a placeholder that is no longer in the doc, and keeps other empty paragraphs', () => {
  const placeholders = new Set(['gone']);
  const list = [para('b1', 'one'), para('b2', '')];
  assert.deepEqual(blocks.syncableBlocks(list, placeholders).map((b) => b.id), ['b1', 'b2']);
  assert.equal(placeholders.has('gone'), false);
  assert.deepEqual(blocks.syncableBlocks(list).map((b) => b.id), ['b1', 'b2'], 'no set means nothing is held back');
});

test('a placeholder at the end of a list the server knows gives no ops until the owner types in it', () => {
  const placeholders = new Set();
  const baseline = [heading('h1', 'Checklist'), { id: 'task1', node: { type: 'taskList', attrs: { bid: 'task1', by: 'pm' }, content: [] }, by: 'pm' }];
  // The editor adds an empty paragraph after the checklist: it is a placeholder, so no ops go out for it.
  placeholders.add('p9');
  const withPlaceholder = [...baseline, para('p9', '')];
  assert.deepEqual(blocks.diffBlocks(baseline, blocks.syncableBlocks(withPlaceholder, placeholders)), []);
  // The owner types in the placeholder: it goes out as a new block after the checklist, not as a change in place.
  const typed = [heading('h1', 'Checklist'), baseline[1], para('p9', 'Pick')];
  assert.deepEqual(blocks.diffBlocks(baseline, blocks.syncableBlocks(typed, placeholders)), [
    { op: 'put', id: 'p9', node: para('p9', 'Pick').node, after: 'task1' },
  ]);
});

test('pictureAspect is height over width, and a picture with no size counts as square', () => {
  assert.equal(pictureAspect(4, 2), 0.5);
  assert.equal(pictureAspect(1000, 1500), 1.5);
  assert.equal(pictureAspect(0, 0), 1);
  assert.equal(pictureAspect(undefined, 10), 10);
});

test('pictureInfo gives the full-size viewer what it needs: asset, alt, block id, size and the strokes', () => {
  const box = { k: 'box', id: 's-abc', c: strokes.COLOURS[0], w: 0.006, r: [0.1, 0.1, 0.2, 0.2] };
  const info = pictureInfo({ asset: 'img-1', alt: 'Harbour', bid: 'b7', w: 2000, h: 1500, strokes: [box] });
  assert.deepEqual(info, { asset: 'img-1', alt: 'Harbour', bid: 'b7', w: 2000, h: 1500, strokes: [box], animated: false, markable: true });
  const bare = pictureInfo({ asset: 'img-2', w: 'x', h: 0, strokes: null });
  assert.deepEqual(bare, { asset: 'img-2', alt: '', bid: undefined, w: 1, h: 1, strokes: [], animated: false, markable: true }, 'missing parts get safe values');
});

test('shouldOpenOnClick: a plain click on an already selected, idle picture opens it', () => {
  assert.equal(shouldOpenOnClick({ detail: 1, wasSelected: true, drawing: false }), true);
  // Drawing is off when the flag is missing too.
  assert.equal(shouldOpenOnClick({ detail: 1, wasSelected: true }), true);
});

test('shouldOpenOnClick: the first click, which only selects, does not open the picture', () => {
  assert.equal(shouldOpenOnClick({ detail: 1, wasSelected: false, drawing: false }), false);
  assert.equal(shouldOpenOnClick({ detail: 1, drawing: false }), false);
});

test('shouldOpenOnClick: a double-click never opens the picture, so it can still start draw mode', () => {
  assert.equal(shouldOpenOnClick({ detail: 2, wasSelected: true, drawing: false }), false);
  assert.equal(shouldOpenOnClick({ detail: 2, wasSelected: false, drawing: false }), false);
  assert.equal(shouldOpenOnClick({ detail: 3, wasSelected: true, drawing: false }), false);
});

test('shouldOpenOnClick: a picture in draw mode is never opened by a click', () => {
  assert.equal(shouldOpenOnClick({ detail: 1, wasSelected: true, drawing: true }), false);
  assert.equal(shouldOpenOnClick({ detail: 1, wasSelected: false, drawing: true }), false);
  assert.equal(shouldOpenOnClick({ detail: 2, wasSelected: true, drawing: true, touch: true }), false);
});

test('shouldOpenOnClick: a mouse double-click on a selected picture does not open it, even with touch off', () => {
  // Desktop: click 1 selects, click 2 has wasSelected true. Detail 2 must not open for a mouse.
  assert.equal(shouldOpenOnClick({ detail: 2, wasSelected: true, drawing: false, touch: false }), false);
  assert.equal(shouldOpenOnClick({ detail: 2, wasSelected: true, drawing: false, touch: undefined }), false);
});

test('shouldOpenOnClick: a touch second tap (detail 2) opens an already selected picture', () => {
  assert.equal(shouldOpenOnClick({ detail: 2, wasSelected: true, drawing: false, touch: true }), true);
  // Only detail 2 is let through for a touch; a triple tap (detail 3) does not open it.
  assert.equal(shouldOpenOnClick({ detail: 3, wasSelected: true, drawing: false, touch: true }), false);
});

test('shouldOpenOnClick: a touch second tap on a picture that was not selected does not open it', () => {
  assert.equal(shouldOpenOnClick({ detail: 2, wasSelected: false, drawing: false, touch: true }), false);
});

test('shouldOpenOnClick always returns a boolean', () => {
  assert.strictEqual(shouldOpenOnClick({ detail: 1, wasSelected: 'yes', drawing: 0 }), true);
  assert.strictEqual(shouldOpenOnClick({ detail: 0, wasSelected: null, drawing: undefined }), false);
  assert.strictEqual(shouldOpenOnClick({ detail: 2, wasSelected: true, drawing: false, touch: 'yes' }), true);
  assert.strictEqual(shouldOpenOnClick({ detail: 2, wasSelected: true, drawing: 1, touch: 1 }), false);
});

test('the built editor bundle is in place and defines AnvilDocEditor', () => {
  const file = path.join(REPO, 'app/renderer/doc-editor.js');
  assert.ok(fs.existsSync(file), 'app/renderer/doc-editor.js is missing: run npm run build:editor');
  const src = fs.readFileSync(file, 'utf8');
  assert.ok(src.length > 1000);
  assert.match(src, /AnvilDocEditor/);
  const ctx = { console, navigator: {}, setTimeout, clearTimeout };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx, { filename: 'doc-editor.js' });
  const api = ctx.AnvilDocEditor;
  assert.equal(typeof api.create, 'function');
  assert.equal(typeof api.diffBlocks, 'function');
  assert.equal(typeof api.applyOps, 'function');
  assert.equal(typeof api.blockText, 'function');
  assert.equal(typeof api.css, 'string');
  // The stroke helpers the full-size viewer uses come from the same bundle as the draw bar.
  assert.equal(typeof api.strokes.strokeElement, 'function');
  assert.equal(typeof api.strokes.normaliseStroke, 'function');
  assert.equal(api.strokes.MAX_STROKES, strokes.MAX_STROKES);
  assert.deepEqual(Array.from(api.strokes.COLOURS), strokes.COLOURS);
  assert.equal(api.strokes.pictureAspect(4, 2), 0.5);
  assert.equal(api.version, require('../package.json').version);
  assert.equal(api.blockText({ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }), 'hi');
});

// The AutoLinks decorations run on a schema and a doc only (no DOM): the schema is TipTap's own, built from the same
// extension list the editor uses.
const { getSchema } = require('@tiptap/core');
const { EditorState } = require('@tiptap/pm/state');
const { DecorationSet } = require('@tiptap/pm/view');
const extensions = require('../app/editor/extensions.js');
const schema = getSchema(extensions.buildExtensions({}));

/**
 * The decorations of a doc built from a JSON tree, as a list of { text, attrs } in document order.
 */
function autoLinksOf(json) {
  const state = EditorState.create({ doc: schema.nodeFromJSON(json), schema });
  const set = extensions.autoLinkDecorations(state);
  assert.ok(set instanceof DecorationSet);
  return set.find().map((d) => ({ text: state.doc.textBetween(d.from, d.to), attrs: d.type.attrs }));
}

test('AutoLinks: each plain web address in a paragraph gets a link decoration, and the words stay as they are', () => {
  const json = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'See https://a.test/x. Also http://b.test/y' }] }] };
  assert.deepEqual(autoLinksOf(json), [
    { text: 'https://a.test/x', attrs: { class: 'doc-autolink', 'data-link-href': 'https://a.test/x', title: 'https://a.test/x' } },
    { text: 'http://b.test/y', attrs: { class: 'doc-autolink', 'data-link-href': 'http://b.test/y', title: 'http://b.test/y' } },
  ]);
  // The doc itself carries no mark: the decoration is the only thing that marks the address.
  const state = EditorState.create({ doc: schema.nodeFromJSON(json), schema });
  assert.deepEqual(state.doc.firstChild.firstChild.marks, []);
});

test('AutoLinks: an address in text with the code mark, or in a code block, gets no decoration', () => {
  const coded = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Go https://c.test/z', marks: [{ type: 'code' }] }] }] };
  assert.deepEqual(autoLinksOf(coded), []);
  const block = { type: 'doc', content: [{ type: 'codeBlock', content: [{ type: 'text', text: 'curl https://d.test/q' }] }] };
  assert.deepEqual(autoLinksOf(block), []);
});

test('AutoLinks: a doc with no web address, or a javascript: or file: address, gets no decoration', () => {
  const plain = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Nothing to see here' }] }] };
  assert.deepEqual(autoLinksOf(plain), []);
  const other = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'javascript:alert(1) and file:///etc/passwd' }] }] };
  assert.deepEqual(autoLinksOf(other), []);
});

// ---- the video block, the animated picture and the markup gate -----------------------------------------

const { canMarkUp } = require('../app/editor/image-node.js');
const { VideoBlock } = require('../app/editor/video-node.js');

test('the video block has exactly the attributes asset, caption and autoplay, plus its bid and by', () => {
  assert.deepEqual(Object.keys(schema.nodes.video.attrs).sort(), ['asset', 'autoplay', 'bid', 'by', 'caption']);
  assert.equal(schema.nodes.video.isAtom, true, 'a video is an atom, like a picture');
  assert.equal(schema.nodes.video.isBlock, true);
  assert.ok(extensions.TOP_LEVEL.includes('video'), 'a video is a top-level block, so it has a bid and a by');
  assert.ok(VideoBlock, 'the node is exported from video-node.js');
});

test('a video block round-trips through the schema JSON with its attributes unchanged', () => {
  const json = { type: 'video', attrs: { bid: 'v-one', by: 'owner', asset: 'a-9f3c', caption: 'The launch clip', autoplay: true } };
  const node = schema.nodeFromJSON(json);
  node.check();
  assert.deepEqual(JSON.parse(JSON.stringify(node.toJSON())), json);
  const fresh = schema.nodes.video.create({ asset: 'a-1' });
  assert.equal(fresh.attrs.caption, '', 'no caption by default');
  assert.equal(fresh.attrs.autoplay, false, 'autoplay is off by default');
});

test('a video block gives its caption as its plain text, and nothing when it has none', () => {
  assert.equal(blocks.blockText({ type: 'video', attrs: { asset: 'a-1', caption: 'Sunset', autoplay: false } }), 'Sunset');
  assert.equal(blocks.blockText({ type: 'video', attrs: { asset: 'a-1', caption: '', autoplay: false } }), '');
});

test('a picture block keeps its animated flag through the schema, and is still by default', () => {
  assert.equal(schema.nodes.docImage.attrs.animated.default, false);
  const moving = schema.nodeFromJSON({ type: 'docImage', attrs: { bid: 'p-1', by: 'owner', asset: 'a-1', w: 4, h: 4, alt: '', animated: true, strokes: [] } });
  assert.equal(moving.attrs.animated, true);
  assert.equal(schema.nodes.docImage.create({ asset: 'a-2', w: 1, h: 1 }).attrs.animated, false);
});

test('an animated picture cannot be marked up, and its viewer info says so; a still can', () => {
  assert.equal(canMarkUp({ animated: true }), false, 'the draw bar and the viewer marks are off for a moving picture');
  assert.equal(canMarkUp({ animated: false }), true);
  assert.equal(canMarkUp({}), true, 'an old picture with no flag is a still');
  const moving = pictureInfo({ asset: 'a-1', w: 4, h: 2, bid: 'p-1', animated: true, strokes: [] });
  assert.equal(moving.animated, true);
  assert.equal(moving.markable, false);
  const still = pictureInfo({ asset: 'a-2', w: 4, h: 2, bid: 'p-2', strokes: [] });
  assert.equal(still.animated, false);
  assert.equal(still.markable, true);
});

test('the built editor bundle carries the video block and the animated picture', () => {
  const src = fs.readFileSync(path.join(REPO, 'app/renderer/doc-editor.js'), 'utf8');
  assert.match(src, /getVideoUrl/, 'the bundle was built from the current sources: npm run build:editor');
  assert.match(src, /doc-video/);
  assert.match(src, /data-animated/);
});

// ---- comments on pictures and videos: the pin numbers, the place of a pin, and the marks --------------

const pins = require('../app/editor/pins.js');
const { NodeSelection, TextSelection } = require('@tiptap/pm/state');

test('pinNumbers: pins on a picture are numbered by ts, then id; whole-picture and word comments have no number', () => {
  const comments = {
    'cm-b': { ts: '2026-11-03T10:00:00.000Z', anchor: { block: 'p1', x: 0.5, y: 0.5 } },
    'cm-a': { ts: '2026-11-03T09:00:00.000Z', anchor: { block: 'p1', x: 0.1, y: 0.9 } },
    'cm-c': { ts: '2026-11-03T10:00:00.000Z', anchor: { block: 'p1', x: 0.2, y: 0.2 } },
    'cm-w': { ts: '2026-11-03T08:00:00.000Z', anchor: { block: 'p1' } },
    'cm-o': { ts: '2026-11-03T08:00:00.000Z', anchor: { block: 'p2', x: 0.3, y: 0.3 } },
    'cm-t': { ts: '2026-11-03T08:00:00.000Z' },
  };
  const nums = pins.pinNumbers(comments);
  assert.equal(nums.get('cm-a'), 1, 'the earliest pin is 1');
  assert.equal(nums.get('cm-b'), 2, 'the same ts goes by id: cm-b before cm-c');
  assert.equal(nums.get('cm-c'), 3);
  assert.equal(nums.get('cm-o'), 1, 'each picture counts its own pins');
  assert.equal(nums.has('cm-w'), false, 'a whole-picture comment has no number');
  assert.equal(nums.has('cm-t'), false, 'a comment on words has no number');
  assert.equal(pins.pinNumbers(undefined).size, 0);
});

test('pinStyle puts a pin at its spot as percentages of the picture, and keeps the values inside it', () => {
  assert.deepEqual(pins.pinStyle(0.354, 0.6), { left: '35.4%', top: '60%' });
  assert.deepEqual(pins.pinStyle(0.5, 0.25), { left: '50%', top: '25%' });
  assert.deepEqual(pins.pinStyle(-1, 2), { left: '0%', top: '100%' });
  assert.deepEqual(pins.pinStyle('x', null), { left: '0%', top: '0%' });
});

test('pictureTarget: a selection of a picture or video as a whole is its target; words and a plain caret are not', () => {
  const doc = schema.nodeFromJSON({ type: 'doc', content: [
    { type: 'paragraph', attrs: { bid: 'b1', by: 'owner' }, content: [{ type: 'text', text: 'words' }] },
    { type: 'docImage', attrs: { bid: 'p1', by: 'owner', asset: 'a-1', w: 4, h: 2, alt: '', animated: false, strokes: [] } },
    { type: 'video', attrs: { bid: 'v1', by: 'owner', asset: 'a-2', caption: '', autoplay: false } },
  ] });
  let pic = -1;
  let vid = -1;
  doc.forEach((n, off) => {
    if (n.type.name === 'docImage') pic = off;
    if (n.type.name === 'video') vid = off;
  });
  assert.deepEqual(pins.pictureTarget(NodeSelection.create(doc, pic)), { bid: 'p1' });
  assert.deepEqual(pins.pictureTarget(NodeSelection.create(doc, vid)), { bid: 'v1' });
  assert.equal(pins.pictureTarget(TextSelection.create(doc, 2)), null, 'a caret in the words is not a picture');
  assert.equal(pins.pictureTarget(TextSelection.create(doc, 2, 4)), null, 'selected words are not a picture');
  assert.equal(pins.pictureTarget(NodeSelection.create(doc, 0)), null, 'a whole paragraph is not a picture');
  assert.equal(pins.pictureTarget(null), null);
});

test('marksFor gives a picture its comments: the whole-picture ones first, then the pins by number, with who and resolved', () => {
  const comments = {
    'cm-b': { ts: '2026-11-03T10:00:00.000Z', by: 'pm', resolved: true, anchor: { block: 'p1', x: 0.5, y: 0.25 } },
    'cm-a': { ts: '2026-11-03T09:00:00.000Z', by: 'owner', anchor: { block: 'p1', x: 0.1, y: 0.9 } },
    'cm-w': { ts: '2026-11-03T08:00:00.000Z', by: 'owner', anchor: { block: 'p1' } },
    'cm-o': { ts: '2026-11-03T08:00:00.000Z', anchor: { block: 'p2', x: 0.3, y: 0.3 } },
  };
  assert.deepEqual(pins.marksFor('p1', comments, pins.pinNumbers(comments)), [
    { cid: 'cm-w', by: 'owner', resolved: false, x: undefined, y: undefined, n: null },
    { cid: 'cm-a', by: 'owner', resolved: false, x: 0.1, y: 0.9, n: 1 },
    { cid: 'cm-b', by: 'pm', resolved: true, x: 0.5, y: 0.25, n: 2 },
  ]);
  assert.deepEqual(pins.marksFor('nothing', comments, pins.pinNumbers(comments)), []);
});

test('pinPoint: a press on the picture is a 0 to 1 point of it; off the picture, and in a video\'s controls strip, it is none', () => {
  const surface = { getBoundingClientRect: () => ({ left: 100, top: 50, width: 200, height: 100 }) };
  assert.deepEqual(pins.pinPoint({ clientX: 150, clientY: 100 }, surface, 0), { x: 0.25, y: 0.5 });
  assert.equal(pins.pinPoint({ clientX: 99, clientY: 100 }, surface, 0), null, 'left of the picture');
  assert.equal(pins.pinPoint({ clientX: 150, clientY: 151 }, surface, 0), null, 'below the picture');
  assert.deepEqual(pins.pinPoint({ clientX: 150, clientY: 100 }, surface, 48), { x: 0.25, y: 0.5 }, 'above the strip');
  assert.equal(pins.pinPoint({ clientX: 150, clientY: 140 }, surface, 48), null, 'in the controls strip');
  assert.equal(pins.pinPoint({ clientX: 150, clientY: 100 }, null, 0), null, 'no picture');
});

test('a comment on a picture gets no dot in the text, and one whose picture is gone is an orphan on the first line', () => {
  const doc = schema.nodeFromJSON({ type: 'doc', content: [
    { type: 'paragraph', attrs: { bid: 'b1', by: 'owner' }, content: [{ type: 'text', text: 'hello' }] },
    { type: 'docImage', attrs: { bid: 'p1', by: 'owner', asset: 'a-1', w: 4, h: 2, alt: '', animated: false, strokes: [] } },
  ] });
  const state = EditorState.create({ doc, schema });
  const comments = {
    'cm-pic': { anchor: { block: 'p1', x: 0.5, y: 0.5 } },
    'cm-whole': { anchor: { block: 'p1' } },
    'cm-gone': { anchor: { block: 'zz' } },
    'cm-words': {},
  };
  const keys = extensions.commentDecorations(state, () => comments).find().map((d) => ({ key: d.spec.key, from: d.from }));
  assert.deepEqual(keys.map((k) => k.key).sort(), [
    'comment-dot:cm-gone:owner:0:1',
    'comment-dot:cm-words:owner:0:1',
  ], 'only the orphans get a dot from the text side; the picture draws its own');
  assert.ok(keys.every((k) => k.from === 1), 'orphans sit on the first line of text');
});

test('the built editor bundle exports pinNumbers and carries the picture marks', () => {
  const src = fs.readFileSync(path.join(REPO, 'app/renderer/doc-editor.js'), 'utf8');
  assert.match(src, /doc-pin/, 'the bundle was built from the current sources: npm run build:editor');
  assert.match(src, /doc-pic-tools/);
  const ctx = { console, navigator: {}, setTimeout, clearTimeout };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx, { filename: 'doc-editor.js' });
  assert.equal(typeof ctx.AnvilDocEditor.pinNumbers, 'function');
  assert.equal(ctx.AnvilDocEditor.pinNumbers({ a: { ts: 'z', anchor: { block: 'p', x: 0, y: 0 } } }).get('a'), 1);
});

// ---- blank sketches: a picture block made from nothing, drawn on like any other picture ----------------

test('the draw bar width slider has the viewer\'s range: the default is inside it, and a stroke keeps the width it was given', () => {
  assert.ok(strokes.WIDTH_MIN < strokes.DEFAULT_WIDTH && strokes.DEFAULT_WIDTH < strokes.WIDTH_MAX, 'the default sits in the range');
  assert.ok(strokes.WIDTH_STEP > 0 && strokes.WIDTH_STEP < strokes.WIDTH_MAX - strokes.WIDTH_MIN);
  const pen = strokes.normaliseStroke({ k: 'pen', c: '#d64a1f', w: 0.02, p: [[0.1, 0.1], [0.5, 0.5]] });
  assert.equal(pen.w, 0.02, 'a width from the slider is kept, not reset to the default');
});

test('a blank canvas block is a still 1200 by 800 picture with no strokes, and its size and marks survive the schema', () => {
  const blank = schema.nodes.docImage.create({ asset: 'a-blank', w: 1200, h: 800, alt: '', strokes: [] });
  assert.equal(blank.attrs.w, 1200);
  assert.equal(blank.attrs.h, 800);
  assert.equal(blank.attrs.animated, false, 'a blank sketch is never animated');
  assert.deepEqual(blank.attrs.strokes, []);
  const info = pictureInfo(blank.attrs);
  assert.equal(info.markable, true, 'a blank sketch can be drawn on, in the doc and in the viewer');
  assert.equal(info.w, 1200);
  assert.equal(info.h, 800);
});

test('the strokes of a blank canvas (pen, arrow, box) come back the same after a JSON round trip, and the old ones are kept', () => {
  const drawn = strokes.normaliseStrokes([
    { k: 'pen', c: '#2d8fb0', w: 0.012, p: [[0.1, 0.1], [0.3, 0.2], [0.6, 0.15]] },
    { k: 'arrow', c: '#e8930f', w: 0.006, a: [0.2, 0.8, 0.7, 0.6] },
    { k: 'box', c: '#3f9a5a', w: 0.03, r: [0.4, 0.3, 0.3, 0.2] },
  ]);
  assert.deepEqual(drawn.map((s) => [s.k, s.w]), [['pen', 0.012], ['arrow', 0.006], ['box', 0.03]]);
  const node = schema.nodes.docImage.create({ asset: 'a-blank', w: 1200, h: 800, strokes: drawn });
  const back = schema.nodeFromJSON(JSON.parse(JSON.stringify(node.toJSON())));
  assert.deepEqual(JSON.parse(JSON.stringify(back.attrs.strokes)), drawn, 'every stroke, with its width, is kept');
  assert.equal(strokes.withoutLastStroke(back.attrs.strokes).length, 2, 'Undo takes the last one off');
  assert.equal(back.attrs.w, 1200);
});
