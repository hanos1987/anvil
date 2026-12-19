'use strict';
// Tests for the blue unread dots' helpers in the renderer (app/renderer/unread.js: A.unread.docIdsWithUnread, hasUnread,
// docHasUnread and onChange), and for the rule that says a PM reply is on screen (A.unread.countsAsSeen). The real unread.js
// and doc-tree.js are loaded in a node:vm context with a stub DOM, so the tree walk is the real one. Nothing is drawn: the
// dots and the observer are checked in test/e2e/ui.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RENDERER = path.join(__dirname, '..', 'app', 'renderer');
const read = (f) => fs.readFileSync(path.join(RENDERER, f), 'utf8');

// A stand-in for any DOM node: every property and method exists and does nothing, so unread.js can load with no browser.
function stubNode() {
  const node = new Proxy(function () {}, {
    get(target, key) {
      if (key === Symbol.toPrimitive) return () => '';
      if (key === 'then') return undefined;
      return node;
    },
    set() { return true; },
    apply() { return node; },
  });
  return node;
}

/** The unread module loaded on a stub window, with the doc tree (doc-tree.js) under A.docs.ancestorsOf as the app has it. */
function load(docs = []) {
  const listeners = {};
  const A = {
    state: { docs },
    on: (evt, fn) => { (listeners[evt] = listeners[evt] || []).push(fn); },
    emit: (evt) => { for (const fn of listeners[evt] || []) fn(); },
    $: () => stubNode(),
    icon: () => stubNode(),
  };
  const ctx = { window: { A, addEventListener() {} }, document: stubNode(), setTimeout, clearTimeout };
  ctx.window.document = ctx.document;
  vm.createContext(ctx);
  vm.runInContext(read('doc-tree.js'), ctx);
  A.docs = { ancestorsOf: (id) => ctx.window.AnvilDocTree.ancestorsOf(A.state.docs, id) };
  vm.runInContext(read('unread.js'), ctx);
  return { A, U: A.unread, emit: (evt) => A.emit(evt) };
}

// Docs as the server lists them: a top-level doc R with sub-pages A and A2, A has B, and B has C (level 4). Q is a second
// top-level doc with one sub-page.
const DOCS = [
  { id: 'R', parent: null },
  { id: 'A', parent: 'R' },
  { id: 'A2', parent: 'R' },
  { id: 'B', parent: 'A' },
  { id: 'C', parent: 'B' },
  { id: 'Q', parent: null },
  { id: 'Q1', parent: 'Q' },
];

/** An unread item as server/unread.js lists it: only the fields the renderer reads. */
const item = (id, docId = null) => ({ id, ts: '2026-10-28T10:00:00.000Z', preview: id, sticky: false, reasons: [], attention: null, docId });

/** Sets the list the app has and tells the app, as app.js does on a pm.unread event. */
function setUnread(s, items) {
  s.A.state.unread = { items, count: items.length, attention: 0 };
  s.emit('pm.unread');
}

const sorted = (set) => [...set].sort();

test('the helpers load without a DOM and are on A.unread', () => {
  const s = load(DOCS);
  assert.equal(typeof s.U.docIdsWithUnread, 'function');
  assert.equal(typeof s.U.hasUnread, 'function');
  assert.equal(typeof s.U.docHasUnread, 'function');
  assert.equal(typeof s.U.onChange, 'function');
});

test('a reply in a level-3 sub-page marks the sub-page, the doc above it and the top-level doc', () => {
  const s = load(DOCS);
  setUnread(s, [item('e1', 'B')]);
  assert.deepEqual(sorted(s.U.docIdsWithUnread()), ['A', 'B', 'R']);
  assert.equal(s.U.docHasUnread('R'), true, 'the top-level tab gets a dot');
  assert.equal(s.U.docHasUnread('A'), true, 'the first sub-page on the path');
  assert.equal(s.U.docHasUnread('B'), true, 'the sub-page the reply came from');
  assert.equal(s.U.docHasUnread('C'), false, 'a sub-page below the reply has nothing unread');
});

test('siblings with nothing unread get no dot, and neither do other trees', () => {
  const s = load(DOCS);
  setUnread(s, [item('e1', 'B')]);
  assert.equal(s.U.docHasUnread('A2'), false, 'a sibling of the path');
  assert.equal(s.U.docHasUnread('Q'), false, 'another top-level doc');
  assert.equal(s.U.docHasUnread('Q1'), false, 'a sub-page of another top-level doc');
});

test('unread replies in several docs mark each path, and a PM-tab reply (no docId) marks nothing', () => {
  const s = load(DOCS);
  setUnread(s, [item('e1', 'C'), item('e2', 'Q1'), item('e3', 'Q1'), item('e4', null)]);
  assert.deepEqual(sorted(s.U.docIdsWithUnread()), ['A', 'B', 'C', 'Q', 'Q1', 'R']);
  assert.equal(s.U.docHasUnread('A2'), false);
  assert.equal(s.U.hasUnread(), true, 'the PM tab has unread (the count is 4)');
});

test('hasUnread follows the count the pill shows', () => {
  const s = load(DOCS);
  assert.equal(s.U.hasUnread(), false, 'nothing yet');
  setUnread(s, [item('e1', null)]);
  assert.equal(s.U.hasUnread(), true);
  s.A.state.unread = { items: [], count: 0, attention: 0 };
  assert.equal(s.U.hasUnread(), false);
});

test('the dots clear when the unread list empties', () => {
  const s = load(DOCS);
  setUnread(s, [item('e1', 'B'), item('e2', null)]);
  assert.equal(s.U.docHasUnread('R'), true);
  setUnread(s, []);
  assert.equal(s.U.docIdsWithUnread().size, 0);
  assert.equal(s.U.docHasUnread('R'), false);
  assert.equal(s.U.hasUnread(), false);
});

test('a doc that is not in the tree still marks its own id, and no ancestors', () => {
  const s = load(DOCS);
  setUnread(s, [item('e1', 'gone')]);
  assert.deepEqual(sorted(s.U.docIdsWithUnread()), ['gone']);
});

test('onChange: told on each pm.unread, and not after its stop function runs', () => {
  const s = load(DOCS);
  let calls = 0;
  const stop = s.U.onChange(() => { calls += 1; });
  setUnread(s, [item('e1', 'B')]);
  assert.equal(calls, 1);
  stop();
  setUnread(s, []);
  assert.equal(calls, 1, 'stopped listeners are not told');
});

// ---- when a reply counts as on screen (U.countsAsSeen, the rule the auto-mark uses) ----
// A chat viewport 700 px tall. A short reply is 100 px; a tall one is 2.5 viewports (1750 px).

test('countsAsSeen: a short reply 60% visible counts; 50% visible does not', () => {
  const s = load(DOCS);
  assert.equal(s.U.countsAsSeen({ ratio: 0.6, visibleH: 60, rowH: 100, rootH: 700 }), true, '60% of the reply is on screen');
  assert.equal(s.U.countsAsSeen({ ratio: 0.5, visibleH: 50, rowH: 100, rootH: 700 }), false, '50% of the reply is on screen');
});

test('countsAsSeen: a tall reply filling the whole chat viewport counts, though only 40% of it is on screen', () => {
  const s = load(DOCS);
  // The visible part is the whole 700 px viewport of a 1750 px reply: ratio 0.4, which the ratio rule alone never accepts.
  assert.equal(s.U.countsAsSeen({ ratio: 0.4, visibleH: 700, rowH: 1750, rootH: 700 }), true, 'the viewport is full of the reply');
});

test('countsAsSeen: a tall reply with only 30% of the viewport covered does not count', () => {
  const s = load(DOCS);
  // 210 px of a 1750 px reply: ratio 0.12, and the visible part is 30% of the viewport.
  assert.equal(s.U.countsAsSeen({ ratio: 0.12, visibleH: 210, rowH: 1750, rootH: 700 }), false, 'only a sliver is on screen');
});

test('countsAsSeen: the viewport rule is at least 60% of the viewport height, so exactly 60% counts and just under does not', () => {
  const s = load(DOCS);
  assert.equal(s.U.countsAsSeen({ ratio: 0.2, visibleH: 420, rowH: 2100, rootH: 700 }), true, '420 of 700 px');
  assert.equal(s.U.countsAsSeen({ ratio: 0.2, visibleH: 419, rowH: 2100, rootH: 700 }), false, '419 of 700 px');
});

test('countsAsSeen: with no root bounds (null) only the ratio rule applies', () => {
  const s = load(DOCS);
  assert.equal(s.U.countsAsSeen({ ratio: 0.6, visibleH: 60, rowH: 100, rootH: null }), true, 'the ratio rule still counts');
  assert.equal(s.U.countsAsSeen({ ratio: 0.5, visibleH: 50, rowH: 100, rootH: null }), false, 'the ratio rule still refuses');
  assert.equal(s.U.countsAsSeen({ ratio: 0.4, visibleH: 700, rowH: 1750, rootH: null }), false, 'no viewport height, so the tall rule is off');
});
