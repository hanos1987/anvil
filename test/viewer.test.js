'use strict';
// Tests for the zoom and pan math of the picture viewer (app/renderer/viewer.js): the fit scale, the clamp of the scale
// to [fit, 8], zooming about a point, the pan clamp (centred when small, edges kept when large), the fit <-> 100%
// toggle target, and the wheel direction. Loads the real file in a node:vm context with a stub window, since the math
// has no DOM in it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', 'viewer.js'), 'utf8');
const ctx = { window: { A: {} } };
vm.createContext(ctx);
vm.runInContext(src, ctx);
const m = ctx.window.A.viewer.math;

// The math runs in another realm, so its objects have another prototype; a JSON round trip makes them plain again.
const plain = (o) => JSON.parse(JSON.stringify(o));

test('the viewer loads without a DOM and exposes its math', () => {
  assert.equal(typeof ctx.window.A.viewer.open, 'function', 'open is there');
  assert.equal(m.MAX_SCALE, 8, 'the top zoom is 8 (800% of real pixels)');
});

test('fitScale fits the whole picture and never enlarges a small one', () => {
  assert.equal(m.fitScale(1000, 500, 500, 400), 0.5, 'width is the tight side');
  assert.equal(m.fitScale(500, 1000, 400, 500), 0.5, 'height is the tight side');
  assert.equal(m.fitScale(1000, 1000, 800, 900), 0.8, 'a square takes the smaller side');
  assert.equal(m.fitScale(200, 100, 800, 600), 1, 'a small picture stays at 100%');
  assert.equal(m.fitScale(0, 0, 800, 600), 1, 'a picture with no size is shown at 100%');
});

test('clampScale keeps the scale between fit and 8', () => {
  assert.equal(m.clampScale(0.1, 0.5), 0.5, 'below fit goes to fit');
  assert.equal(m.clampScale(0.7, 0.5), 0.7, 'in range is kept');
  assert.equal(m.clampScale(9, 0.5), 8, 'above 8 goes to 8');
  assert.equal(m.clampScale(8, 0.5), 8, 'exactly 8 is kept');
});

test('zoomAbout keeps the point under the cursor fixed', () => {
  const view = { scale: 1, x: 0, y: 0 };
  const v = m.zoomAbout(view, 2, 100, 50);
  assert.deepEqual(plain(v), { scale: 2, x: -100, y: -50 });
  // The picture point under (100, 50) before the zoom is still under it after.
  assert.equal((100 - v.x) / v.scale, (100 - view.x) / view.scale);
  assert.equal((50 - v.y) / v.scale, (50 - view.y) / view.scale);
});

test('zoomAbout holds for a picture already panned and zoomed', () => {
  const view = { scale: 0.5, x: -120, y: 30 };
  const px = 310;
  const py = 205;
  const v = m.zoomAbout(view, 3.5, px, py);
  assert.ok(Math.abs((px - v.x) / v.scale - (px - view.x) / view.scale) < 1e-9, 'x point fixed');
  assert.ok(Math.abs((py - v.y) / v.scale - (py - view.y) / view.scale) < 1e-9, 'y point fixed');
});

test('pan clamp centres a picture smaller than the stage', () => {
  assert.deepEqual(plain(m.clampPan(-50, 900, 200, 100, 800, 600)), { x: 300, y: 250 });
});

test('pan clamp keeps the edges of a picture bigger than the stage on the stage', () => {
  assert.deepEqual(plain(m.clampPan(100, -2000, 1600, 1200, 800, 600)), { x: 0, y: -600 }, 'too far left and up is pulled back');
  assert.deepEqual(plain(m.clampPan(-300, -200, 1600, 1200, 800, 600)), { x: -300, y: -200 }, 'a pan inside the edges is kept');
  assert.deepEqual(plain(m.clampPan(-2000, 50, 1600, 1200, 800, 600)), { x: -800, y: 0 }, 'the right and bottom edges stop too');
});

test('the toggle goes from fit to 100%, and from anywhere else back to fit', () => {
  assert.equal(m.toggleTarget(0.5, 0.5), 1, 'at fit goes to 100%');
  assert.equal(m.toggleTarget(1, 0.5), 0.5, 'at 100% goes to fit');
  assert.equal(m.toggleTarget(3, 0.5), 0.5, 'zoomed in goes to fit');
  assert.equal(m.toggleTarget(1, 1), 1, 'a small picture at fit stays at 100%');
});

test('the wheel zooms in when it goes up and out when it goes down', () => {
  assert.ok(m.wheelFactor(-100, 0, 600) > 1, 'up is in');
  assert.ok(m.wheelFactor(100, 0, 600) < 1, 'down is out');
  assert.equal(m.wheelFactor(0, 0, 600), 1, 'no movement is no zoom');
});

test('the wheel converts lines and pages to pixels', () => {
  assert.equal(m.wheelFactor(3, 1, 800), m.wheelFactor(48, 0, 800), 'three lines are 48 px');
  assert.equal(m.wheelFactor(1, 2, 500), m.wheelFactor(500, 0, 500), 'one page is the stage height');
});

test('wantsOriginal asks once, and only when the zoom is past the display copy\'s own pixels', () => {
  const none = { asked: false };
  assert.equal(m.wantsOriginal(1, 1, true, none), false, 'at 100% on a normal screen the copy is enough');
  assert.equal(m.wantsOriginal(1.5, 1, true, none), true, 'zoomed past 100% asks');
  assert.equal(m.wantsOriginal(0.5, 2, true, none), false, 'a half-size picture on a retina screen is 100% device pixels: no ask');
  assert.equal(m.wantsOriginal(1, 2, true, none), true, 'at 100% on a retina screen the copy has fewer pixels than the screen');
  assert.equal(m.wantsOriginal(3, 1, false, none), false, 'with no loader there is nothing to ask');
  assert.equal(m.wantsOriginal(3, 1, true, { asked: true }), false, 'once asked, it is not asked again');
  assert.equal(m.wantsOriginal(3, 1, true), true, 'no state given is a first ask');
});

test('sameShape accepts an original within 2% of the copy\'s shape and refuses a different one', () => {
  assert.equal(m.sameShape(2000, 1500, 1568, 1176), true, 'the same 4:3 shape, a different size');
  assert.equal(m.sameShape(1000, 1000, 1010, 1000), true, '1% off is within the tolerance');
  assert.equal(m.sameShape(1000, 1000, 1030, 1000), false, '3% off is refused');
  assert.equal(m.sameShape(1500, 2000, 1568, 1176), false, 'a portrait original is refused for a landscape copy');
  assert.equal(m.sameShape(0, 1500, 1568, 1176), false, 'a picture with no size is refused');
});

test('boxFrom gives x, y, width and height from two corners in either order', () => {
  const near = (box) => box.map((v) => Math.round(v * 1e6) / 1e6);
  assert.deepEqual(near(plain(m.boxFrom([0.2, 0.3], [0.6, 0.9]))), [0.2, 0.3, 0.4, 0.6]);
  assert.deepEqual(near(plain(m.boxFrom([0.6, 0.9], [0.2, 0.3]))), [0.2, 0.3, 0.4, 0.6], 'the other way round is the same box');
});

test('sameStrokes is true only for the same marks in the same order', () => {
  const a = [{ id: 's-1', k: 'box', r: [0.1, 0.1, 0.2, 0.2] }];
  assert.equal(m.sameStrokes(a, [{ id: 's-1', k: 'box', r: [0.1, 0.1, 0.2, 0.2] }]), true);
  assert.equal(m.sameStrokes(a, []), false);
  assert.equal(m.sameStrokes([], []), true);
});

test('the mark history: push, undo and redo move whole lists, and a new step drops the redo steps', () => {
  const h = m.history;
  const one = [{ id: 'a' }];
  const two = [{ id: 'a' }, { id: 'b' }];
  let s = h.start([]);
  assert.equal(h.canUndo(s), false, 'nothing to undo at the start');
  s = h.push(s, one);
  s = h.push(s, two);
  assert.deepEqual(plain(s.list), plain(two));
  s = h.undo(s);
  assert.deepEqual(plain(s.list), plain(one), 'undo goes back one step');
  assert.equal(h.canRedo(s), true);
  s = h.redo(s);
  assert.deepEqual(plain(s.list), plain(two), 'redo goes forward again');
  s = h.undo(s);
  s = h.push(s, [{ id: 'c' }]);
  assert.equal(h.canRedo(s), false, 'a new step after an undo drops what could be redone');
  assert.equal(h.redo(s), s, 'redo with nothing to redo changes nothing');
  assert.equal(h.undo(h.start([])).list.length, 0, 'undo at the start changes nothing');
});

test('clear is one undoable step, and clearing no marks is no step at all', () => {
  const h = m.history;
  const list = [{ id: 'a' }];
  const s = h.push(h.start([]), list);
  const cleared = h.clear(s);
  assert.deepEqual(plain(cleared.list), []);
  assert.deepEqual(plain(h.undo(cleared).list), plain(list), 'undo brings the marks back');
  assert.equal(h.clear(h.start([])).undo.length, 0, 'clear with no marks adds no step');
});

test('the mark history keeps at most 200 undo steps', () => {
  const h = m.history;
  let s = h.start([]);
  for (let i = 0; i < 250; i++) s = h.push(s, [{ id: 'n' + i }]);
  assert.equal(s.undo.length, 200, 'the oldest steps are dropped');
  assert.deepEqual(plain(s.list), [{ id: 'n249' }], 'the current list is the last one pushed');
});

test('the history does not change the lists it is given', () => {
  const h = m.history;
  const list = [{ id: 'a' }];
  const s = h.push(h.start([]), list);
  list.push({ id: 'x' });
  assert.equal(s.list.length, 1, 'a list pushed is copied');
});
