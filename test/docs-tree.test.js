'use strict';
// Shared docs tree rules (app/renderer/doc-tree.js), with no browser: the levels (depth and height), the path up (ancestors,
// the top-level doc), the walk down (children and descendants), isUnder, the + rule (canAddChild) and the Move to... rule
// (moveProblem: a cycle, or a move past 4 levels). Every walk is also checked on a loop in the data, which must end.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const T = require('../app/renderer/doc-tree.js');

// Docs as the server lists them: id, parent, created. The created values are in order, so the children sort the same way.
const doc = (id, parent, created) => ({ id, parent: parent || null, created: created || '2026-01-01T00:00:00.000Z' });

// Two top-level docs. R has a chain R > A > B > C (levels 1 to 4), and a second child A2 under R. Q is a plain top-level doc.
const TREE = [
  doc('R', null, '2026-01-01T00:00:01Z'),
  doc('A', 'R', '2026-01-01T00:00:02Z'),
  doc('B', 'A', '2026-01-01T00:00:03Z'),
  doc('C', 'B', '2026-01-01T00:00:04Z'),
  doc('A2', 'R', '2026-01-01T00:00:05Z'),
  doc('Q', null, '2026-01-01T00:00:06Z'),
];

test('MAX_LEVELS is 4', () => {
  assert.equal(T.MAX_LEVELS, 4);
});

test('depthOf counts the docs on the path: a top-level doc is 1, a doc not in the list is 0', () => {
  assert.equal(T.depthOf(TREE, 'R'), 1);
  assert.equal(T.depthOf(TREE, 'A'), 2);
  assert.equal(T.depthOf(TREE, 'B'), 3);
  assert.equal(T.depthOf(TREE, 'C'), 4);
  assert.equal(T.depthOf(TREE, 'nope'), 0);
});

test('ancestorsOf gives the path from the top-level doc down to the doc, the doc last', () => {
  assert.deepEqual(T.ancestorsOf(TREE, 'C'), ['R', 'A', 'B', 'C']);
  assert.deepEqual(T.ancestorsOf(TREE, 'A2'), ['R', 'A2']);
  assert.deepEqual(T.ancestorsOf(TREE, 'Q'), ['Q']);
  assert.deepEqual(T.ancestorsOf(TREE, 'nope'), []);
});

test('topOf is the top-level doc of a doc, and the doc itself when it is not in the list or is top-level', () => {
  assert.equal(T.topOf(TREE, 'C'), 'R');
  assert.equal(T.topOf(TREE, 'Q'), 'Q');
  assert.equal(T.topOf(TREE, 'nope'), 'nope');
});

test('heightOf counts the levels below a doc: a leaf is 0, and the deepest branch counts', () => {
  assert.equal(T.heightOf(TREE, 'C'), 0);
  assert.equal(T.heightOf(TREE, 'A2'), 0);
  assert.equal(T.heightOf(TREE, 'B'), 1);
  assert.equal(T.heightOf(TREE, 'A'), 2);
  assert.equal(T.heightOf(TREE, 'R'), 3);
  assert.equal(T.heightOf(TREE, 'Q'), 0);
});

test('childrenOf gives the direct children, oldest first, whatever the list order', () => {
  assert.deepEqual(T.childrenOf(TREE, 'R'), ['A', 'A2']);
  assert.deepEqual(T.childrenOf([...TREE].reverse(), 'R'), ['A', 'A2']);
  assert.deepEqual(T.childrenOf(TREE, 'C'), []);
});

test('descendantsOf gives every doc below, level by level, and not the doc itself', () => {
  assert.deepEqual(T.descendantsOf(TREE, 'R'), ['A', 'A2', 'B', 'C']);
  assert.deepEqual(T.descendantsOf(TREE, 'A'), ['B', 'C']);
  assert.deepEqual(T.descendantsOf(TREE, 'C'), []);
  assert.deepEqual(T.descendantsOf(TREE, 'Q'), []);
});

test('isUnder is true for the root itself and for any doc below it, false for everything else', () => {
  assert.equal(T.isUnder(TREE, 'R', 'R'), true);
  assert.equal(T.isUnder(TREE, 'C', 'R'), true);
  assert.equal(T.isUnder(TREE, 'C', 'A'), true);
  assert.equal(T.isUnder(TREE, 'A', 'C'), false, 'a parent is not under its child');
  assert.equal(T.isUnder(TREE, 'Q', 'R'), false);
  assert.equal(T.isUnder(TREE, 'nope', 'R'), false);
});

test('canAddChild: a doc above level 4 takes a sub-page, a level-4 doc does not, a doc not in the list does not', () => {
  assert.equal(T.canAddChild(TREE, 'R'), true);
  assert.equal(T.canAddChild(TREE, 'B'), true);
  assert.equal(T.canAddChild(TREE, 'C'), false, 'level 4 takes no sub-page');
  assert.equal(T.canAddChild(TREE, 'nope'), false);
});

test('moveProblem: the top level is always allowed', () => {
  assert.equal(T.moveProblem(TREE, 'C', null), null);
  assert.equal(T.moveProblem(TREE, 'R', null), null);
});

test('moveProblem refuses a cycle: a doc under itself or under one of its sub-pages', () => {
  assert.equal(T.moveProblem(TREE, 'R', 'R'), 'itself');
  assert.equal(T.moveProblem(TREE, 'R', 'C'), 'itself', 'a top-level doc under its own grandchild');
  assert.equal(T.moveProblem(TREE, 'A', 'B'), 'itself');
});

test('moveProblem allows a move that stays within 4 levels', () => {
  // A (height 2: B and C below it) goes under the top-level Q: Q, A, B and C make 4 levels, which is allowed.
  assert.equal(T.moveProblem(TREE, 'A', 'Q'), null);
  // The top-level R (height 3) goes under Q: Q(1) + R(2) + A(3) + B(4) + C(5) would be 5, so it is refused.
  assert.equal(T.moveProblem(TREE, 'R', 'Q'), 'depth');
  // A sub-page with no children goes under any top-level doc.
  assert.equal(T.moveProblem(TREE, 'A2', 'Q'), null);
});

test('moveProblem refuses a move that would reach past 4 levels', () => {
  // B has a child (C) below it: height 1. Under Q (level 1) it would be at levels 2 and 3: fine.
  assert.equal(T.moveProblem(TREE, 'B', 'Q'), null);
  // D under C makes B's height 2. Under Q (level 1): 1 + 1 + 2 = 4 levels, still fine.
  const deeper = TREE.concat([doc('D', 'C', '2026-01-01T00:00:07Z')]);
  assert.equal(T.moveProblem(deeper, 'B', 'Q'), null);
  // A (height 3 now, with D) under Q: 1 + 1 + 3 = 5, refused.
  assert.equal(T.moveProblem(deeper, 'A', 'Q'), 'depth');
});

test('the rules end on a loop in the data (A and B point at each other)', () => {
  const loop = [doc('A', 'B'), doc('B', 'A'), doc('X', null)];
  assert.deepEqual(T.ancestorsOf(loop, 'A').sort(), ['A', 'B']);
  assert.ok(T.depthOf(loop, 'A') <= 2);
  assert.ok(T.heightOf(loop, 'A') <= 2);
  assert.deepEqual(T.descendantsOf(loop, 'A'), ['B']);
  assert.equal(T.isUnder(loop, 'X', 'A'), false);
  assert.equal(T.moveProblem(loop, 'B', 'A'), 'itself');
});

test('an empty list gives empty answers', () => {
  assert.deepEqual(T.ancestorsOf([], 'R'), []);
  assert.equal(T.heightOf([], 'R'), 0);
  assert.deepEqual(T.descendantsOf([], 'R'), []);
  assert.equal(T.moveProblem([], 'R', 'Q'), null);
});
