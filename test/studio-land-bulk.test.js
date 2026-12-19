'use strict';
// Tests for 3d_bulk (land-bulk.mjs and its command in registry.mjs): picking many props or collision circles by ids or an area,
// counts and dry runs, moving, deleting and resizing them, the filters, the caps and messages, one undo step per call, and the
// patch round trip. A made-up land (land-fixture.js) in temp folders; nothing touches a real Anvil or the game, and no browser is
// started.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeLand } = require('./land-fixture');

const REPO = path.join(__dirname, '..');
const studio = (name) => import(path.join(REPO, 'server', 'studio', name));
const S = {};

// Twenty more collision circles in a row at z = 60: twelve woods and eight cliff, all from the edge.
const extraCircles = (data) => {
  for (let i = 0; i < 20; i++) data.colliders.push({ id: `c${5 + i}`, x: 40 + i * 3.7, z: 60, r: 1, src: 'edge', owner: null, kind: i < 12 ? 'woods' : 'cliff' });
};

before(async () => {
  S.home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-land-bulk-'));
  writeLand(path.join(S.home, 'studio', 'lands', 'testland'), { change: extraCircles });
  S.L = await studio('land.mjs');
  S.B = await studio('land-bulk.mjs');
  S.land = S.L.createLands(path.join(S.home, 'studio', 'lands')).get('testland');
});

after(() => {
  if (S.studio) S.studio.close();
  fs.rmSync(S.home, { recursive: true, force: true });
});

const fresh = () => S.L.emptyEdits(S.land);
const ids = (items) => items.map((it) => it.id).sort();

// The ids inside an area or a circle, found by looking at every one: the answer the bulk logic is checked against.
function brute(target, edits, area) {
  const prop = target === 'prop';
  const all = prop ? [...S.land.props.keys(), ...edits.addedProps.map((p) => p.id)] : [...S.land.colliders.keys(), ...edits.addedColliders.map((c) => c.id)];
  const now = (id) => (prop ? S.L.propNow(S.land, edits, id) : S.L.colliderNow(S.land, edits, id));
  return all
    .filter((id) => {
      const it = now(id);
      if (!it || (!prop && it.on === false)) return false;
      if (area.radius !== undefined) return Math.hypot(it.x - area.x, it.z - area.z) <= area.radius;
      return Math.abs(it.x - area.x) <= area.w / 2 && Math.abs(it.z - area.z) <= area.h / 2;
    })
    .sort();
}

test('count and dry_run say what matches and change nothing', () => {
  const edits = fresh();
  const before = JSON.stringify(S.L.opsOf(edits));
  const area = { x: 60, z: 50, radius: 60 };
  const want = brute('prop', edits, area);
  assert.ok(want.length > 20, 'enough props in the area to show only the first 20');
  const count = S.B.plan(S.land, edits, { action: 'count', target: 'prop', area });
  assert.deepEqual(ids(count.items), want);
  assert.match(S.B.apply(S.land, edits, { action: 'count', target: 'prop', area }), new RegExp(`^${want.length} tree_oak match \\(first 20: p\\d+, .*\\)\\. Nothing changed\\.$`));
  assert.match(S.B.apply(S.land, edits, { action: 'move', target: 'prop', area, offset: [2, 0], dry_run: true }), /^Would move \d+ tree_oak \(first 20: .*\)\. Nothing changed\.$/);
  assert.equal(JSON.stringify(S.L.opsOf(edits)), before, 'the edits are as they were');
});

test('a move by area moves the props in it, their circles with them, and keeps each prop on the ground', () => {
  const edits = fresh();
  const p0 = S.L.propNow(S.land, edits, 'p0');
  assert.equal(S.B.apply(S.land, edits, { action: 'move', target: 'prop', area: { x: 10, z: -16, radius: 3 }, offset: [2, 0] }), 'Moved 1 cottage_thatch by [2, 0].');
  const moved = S.L.propNow(S.land, edits, 'p0');
  assert.equal(moved.x, 12);
  assert.equal(moved.z, -16);
  assert.equal(moved.y, S.L.heightAt(S.land, 12, -16) + (p0.y - S.L.heightAt(S.land, 10, -16)), 'still the same height above the ground');
  assert.equal(S.L.colliderNow(S.land, edits, 'c0').x, 14, 'its circle moved with it');

  // A three-value offset sets the height: [dx, dy, dz] lifts the prop by dy.
  const up = fresh();
  assert.equal(S.B.apply(S.land, up, { action: 'move', target: 'prop', ids: ['p4'], offset: [0, 1.5, 0] }), 'Moved 1 signpost by [0, 1.5, 0].');
  assert.equal(S.L.propNow(S.land, up, 'p4').y, 1.5);

  // A circle moves in x and z on its own.
  const c2 = fresh();
  assert.equal(S.B.apply(S.land, c2, { action: 'move', target: 'collider', area: { x: 23, z: -17, radius: 1 }, offset: [1, 0] }), 'Moved 1 collision circle by [1, 0].');
  assert.equal(S.L.colliderNow(S.land, c2, 'c2').x, 24);
});

test('ids: a collision circle given as a prop, an unknown id and a prop already gone are skipped and counted, not moved', () => {
  const edits = fresh();
  const c2 = S.L.colliderNow(S.land, edits, 'c2');
  assert.equal(S.B.apply(S.land, edits, { action: 'move', target: 'prop', ids: ['c2', 'p1', 'nope'], offset: [1, 0] }), 'Moved 1 tree_oak by [1, 0]. 2 skipped (not found, removed or already off).');
  assert.equal(S.L.propNow(S.land, edits, 'p1').x, -9);
  assert.equal(S.L.colliderNow(S.land, edits, 'c2').x, c2.x);
});

test('delete by area removes the props and turns their circles off; ids already gone are skipped', () => {
  const edits = fresh();
  assert.equal(S.B.apply(S.land, edits, { action: 'delete', target: 'prop', area: { x: 10, z: -14, radius: 4 } }), 'Deleted 1 cottage_thatch.');
  assert.equal(S.L.propNow(S.land, edits, 'p0'), null);
  assert.equal(S.L.colliderNow(S.land, edits, 'c0').on, false, 'its circle is off');
  assert.equal(S.B.apply(S.land, edits, { action: 'delete', target: 'prop', ids: ['p0', 'p1'] }), 'Deleted 1 tree_oak. 1 skipped (not found, removed or already off).');
  assert.equal(S.L.propNow(S.land, edits, 'p1'), null);

  const woods = { action: 'delete', target: 'collider', kind: 'woods', area: { x: 60, z: 60, w: 100, h: 10 } };
  assert.equal(S.B.apply(S.land, edits, woods), 'Deleted 12 collision circles. 7 left out by model, kind or src.');
  assert.equal(S.L.colliderNow(S.land, edits, 'c8').on, false);
  assert.equal(S.L.colliderNow(S.land, edits, 'c20').on, true, 'a cliff circle in the same area is not one of them');
  assert.equal(S.B.apply(S.land, edits, { action: 'delete', target: 'collider', ids: ['c5', 'c6', 'c99'] }), '0 match. Nothing changed. 3 skipped (not found, removed or already off).');
});

test('resize: props by scale or to, circles by radius_factor or to; a circle takes its prop size; the wrong field is refused', () => {
  const edits = fresh();
  assert.equal(S.B.apply(S.land, edits, { action: 'resize', target: 'prop', ids: ['p0'], scale: 2 }), 'Resized 1 cottage_thatch by a factor of 2.');
  assert.equal(S.L.propNow(S.land, edits, 'p0').scale, 2);
  assert.equal(S.L.colliderNow(S.land, edits, 'c0').r, 4, 'its circle grew with it');
  assert.equal(S.B.apply(S.land, edits, { action: 'resize', target: 'prop', ids: ['p1'], to: 0.5 }), 'Resized 1 tree_oak to 0.5.');
  assert.equal(S.L.propNow(S.land, edits, 'p1').scale, 0.5);
  S.B.apply(S.land, edits, { action: 'resize', target: 'collider', ids: ['c2'], radius_factor: 2 });
  assert.equal(S.L.colliderNow(S.land, edits, 'c2').r, 3);
  S.B.apply(S.land, edits, { action: 'resize', target: 'collider', ids: ['c3'], to: 4 });
  assert.equal(S.L.colliderNow(S.land, edits, 'c3').r, 4);

  const bad = (input, re) => assert.throws(() => S.B.apply(S.land, edits, input), re);
  bad({ action: 'resize', target: 'prop', ids: ['p0'], radius_factor: 2 }, /Props resize by "scale" or "to", not "radius_factor"/);
  bad({ action: 'resize', target: 'collider', ids: ['c2'], scale: 2 }, /Collision circles resize by "radius_factor" or "to"/);
  bad({ action: 'resize', target: 'prop', ids: ['p0'] }, /Resize takes one of/);
  bad({ action: 'resize', target: 'prop', ids: ['p0'], scale: 2, to: 3 }, /Resize takes one of/);
  bad({ action: 'resize', target: 'prop', ids: ['p0'], scale: 0 }, /"scale" is a number above 0/);
  bad({ action: 'resize', target: 'prop', ids: ['p0'], scale: 5000 }, /"scale" must be between/);
  bad({ action: 'resize', target: 'collider', ids: ['c2'], to: 60 }, /"radius" is between 0.05 and 50/);
});

test('model, kind and src filters pick only what they name; a filter the target cannot have is refused', () => {
  const edits = fresh();
  const everything = { x: 0, z: 0, radius: 2000 };
  const pick = (input) => S.B.plan(S.land, edits, { action: 'count', ...input });

  assert.deepEqual(ids(pick({ target: 'prop', area: everything, model: 'cottage_thatch' }).items), ['p0']);
  assert.deepEqual(ids(pick({ target: 'prop', area: everything, model: ['signpost', 'plank_bridge'] }).items), ['p2', 'p3', 'p4']);
  const trees = pick({ target: 'prop', area: everything, model: 'tree_oak' });
  assert.equal(trees.items.length, 301, 'one tree_oak by hand and 300 more');
  assert.deepEqual(ids(trees.items), brute('prop', edits, everything).filter((id) => S.L.propNow(S.land, edits, id).name === 'tree_oak'));

  const woods = pick({ target: 'collider', area: everything, kind: 'woods' });
  assert.equal(woods.items.length, 12);
  assert.equal(woods.filtered, 13, 'the other circles are counted as left out, not skipped');
  assert.equal(woods.skipped, 0);
  assert.equal(pick({ target: 'collider', area: everything, kind: 'cliff' }).items.length, 8);
  assert.deepEqual(ids(pick({ target: 'collider', area: everything, src: 'gate' }).items), ['c4']);

  const bad = (input, re) => assert.throws(() => S.B.plan(S.land, edits, { action: 'count', ...input }), re);
  bad({ target: 'collider', area: everything, model: 'tree_oak' }, /"model" is for props/);
  bad({ target: 'prop', area: everything, kind: 'woods' }, /"kind" is for collision circles/);
  bad({ target: 'prop', area: everything, src: 'edge' }, /"src" is for collision circles/);
});

test('caps and messages: more than 5000 ids is refused; a bad action, target, pick or offset is refused in one sentence', () => {
  const edits = fresh();
  const many = Array.from({ length: 5001 }, (_, i) => `p${i}`);
  assert.throws(() => S.B.plan(S.land, edits, { action: 'count', target: 'prop', ids: many }), { message: 'More than 5000 match; narrow the area or send fewer ids.' });
  const five = Array.from({ length: 5000 }, (_, i) => `q${i}`);
  assert.equal(S.B.plan(S.land, edits, { action: 'count', target: 'prop', ids: five }).skipped, 5000, 'exactly 5000 is allowed');

  const bad = (input, re) => assert.throws(() => S.B.plan(S.land, edits, input), re);
  bad({ action: 'explode', target: 'prop', ids: ['p0'] }, /"action" is move, delete, resize or count\./);
  bad({ action: 'move', target: 'tree', ids: ['p0'] }, /"target" is prop or collider\./);
  bad({ action: 'count', target: 'prop' }, /Give ids or area, exactly one/);
  bad({ action: 'count', target: 'prop', ids: ['p0'], area: { x: 0, z: 0, radius: 5 } }, /Give ids or area, exactly one/);
  bad({ action: 'count', target: 'prop', ids: ['p 0'] }, /"p 0" is not an id/);
  bad({ action: 'count', target: 'prop', ids: [] }, /list of one or more ids/);
  bad({ action: 'count', target: 'prop', area: { x: 0, z: 0, radius: 0 } }, /radius is above 0/);
  bad({ action: 'count', target: 'prop', area: { x: 0, z: 0, w: 5 } }, /sides above 0/);
  bad({ action: 'count', target: 'prop', area: { x: 0, z: 0, radius: 5, h: 3 } }, /not both/);
  bad({ action: 'count', target: 'prop', area: { x: 0, z: 0, radius: 5, extra: 1 } }, /Unknown area field "extra"/);
  bad({ action: 'count', target: 'prop', area: { x: 9000, z: 0, radius: 5 } }, /within 2000 of 0/);
  bad({ action: 'move', target: 'prop', ids: ['p0'] }, /needs "offset"/);
  bad({ action: 'move', target: 'collider', ids: ['c0'], offset: [1, 1, 1] }, /x and z only/);
  bad({ action: 'move', target: 'prop', ids: ['p0'], offset: [NaN, 0] }, /"offset" is \[dx, dz\]/);
  bad({ action: 'count', target: 'prop', ids: ['p0'], offset: [1, 0] }, /"offset" is for move/);
  bad({ action: 'count', target: 'prop', ids: ['p0'], scale: 2 }, /"scale" is for resize/);
  bad({ action: 'delete', target: 'prop', ids: ['p0'], dry_run: 'yes' }, /"dry_run" is true or false/);
  bad({ action: 'count', target: 'prop', ids: ['p0'], colour: 'red' }, /Unknown field "colour"/);
});

test('a refused input leaves the edits as they were, and a bulk change is patch ops that rebuild the same places', () => {
  const edits = fresh();
  const kept = JSON.stringify(S.L.opsOf(edits));
  assert.throws(() => S.B.apply(S.land, edits, { action: 'move', target: 'prop', ids: ['p0'] }));
  assert.equal(JSON.stringify(S.L.opsOf(edits)), kept);

  S.B.apply(S.land, edits, { action: 'move', target: 'prop', area: { x: 40, z: 50, radius: 40 }, offset: [1.5, -0.5] });
  S.B.apply(S.land, edits, { action: 'resize', target: 'prop', ids: ['p2', 'p3'], to: 2 });
  S.B.apply(S.land, edits, { action: 'delete', target: 'collider', kind: 'cliff', area: { x: 90, z: 60, w: 40, h: 10 } });
  S.B.apply(S.land, edits, { action: 'resize', target: 'collider', area: { x: 23, z: -17, radius: 5 }, radius_factor: 2 });
  const ops = S.L.opsOf(edits);
  const again = S.L.editsFromOps(S.land, JSON.parse(JSON.stringify(ops)));
  assert.deepEqual(S.L.opsOf(again), ops);
  for (const id of S.land.props.keys()) assert.deepEqual(S.L.propNow(S.land, again, id), S.L.propNow(S.land, edits, id), id);
  for (const id of S.land.colliders.keys()) assert.deepEqual(S.L.colliderNow(S.land, again, id), S.L.colliderNow(S.land, edits, id), id);
});

// The studio itself: the command as the PM calls it, and the history steps it makes.
async function studioNow() {
  if (S.studio) return S.studio;
  const bus = new EventEmitter();
  const { createStudio } = await studio('routes.mjs');
  S.studio = createStudio({ home: S.home, bus, clients: () => 1, mode: () => '3d', lookTimeout: 300 });
  await act('3d_open_land', { name: 'testland' });
  return S.studio;
}
const act = async (name, input, by = 'PM') => (await S.studio.action(name, input, by)).result;
const edits = () => S.studio.ws.state.landEdits.testland || S.L.emptyEdits(S.land);

test('3d_bulk in the studio: count and dry runs add no history step; one call is one named step that undo and redo move back and forth', async () => {
  await studioNow();
  const from = S.studio.ws.history.length;
  const area = { x: 40, z: 20, w: 10, h: 10 };
  assert.match(await act('3d_bulk', { action: 'count', target: 'prop', area }), /^2 tree_oak match \(p5, p6\)\. Nothing changed\.$/);
  assert.equal(await act('3d_bulk', { action: 'delete', target: 'prop', ids: ['p999'] }), '0 match. Nothing changed. 1 skipped (not found, removed or already off).');
  assert.match(await act('3d_bulk', { action: 'move', target: 'prop', area, offset: [2, 0], dry_run: true }), /^Would move 2 tree_oak \(p5, p6\)\. Nothing changed\.$/);
  assert.equal(S.studio.ws.history.length, from, 'count, dry runs and zero matches are not history steps');
  const before = JSON.stringify(S.L.opsOf(edits()));

  assert.equal(await act('3d_bulk', { action: 'move', target: 'prop', area, offset: [2, 0] }), 'Moved 2 tree_oak by [2, 0].');
  assert.equal(S.studio.ws.history.length, from + 1);
  assert.equal(S.studio.ws.history.at(-1).label, 'Move 2 tree_oak');
  const moved = JSON.stringify(S.L.opsOf(edits()));
  assert.notEqual(moved, before);

  await act('undo');
  assert.equal(JSON.stringify(S.L.opsOf(edits())), before, 'undo restores exactly');
  await act('redo');
  assert.equal(JSON.stringify(S.L.opsOf(edits())), moved, 'redo re-applies');
});

test('3d_bulk in the studio: a refused change leaves the land and the history as they were', async () => {
  await studioNow();
  const from = S.studio.ws.history.length;
  const kept = JSON.stringify(S.L.opsOf(edits()));
  // Two props, the first one moved off the land: the whole call is refused.
  await assert.rejects(act('3d_bulk', { action: 'move', target: 'prop', area: { x: 40, z: 40, radius: 40 }, offset: [1000, 0] }), /not on the land/);
  await assert.rejects(act('3d_bulk', { action: 'resize', target: 'prop', ids: ['p0'], radius_factor: 2 }), /Props resize by/);
  assert.equal(JSON.stringify(S.L.opsOf(edits())), kept);
  assert.equal(S.studio.ws.history.length, from, 'a refused change adds no step');
});

test('3d_bulk ids "selection": the box-selected ids are used; an empty selection is refused in one sentence', async () => {
  const picked = S.B.plan(S.land, fresh(), { action: 'count', target: 'prop', ids: 'selection' }, ['p5', 'p6']);
  assert.deepEqual(ids(picked.items), ['p5', 'p6']);
  assert.deepEqual(ids(S.B.plan(S.land, fresh(), { action: 'count', target: 'prop', ids: ['selection'] }, ['p5']).items), ['p5']);
  assert.throws(() => S.B.plan(S.land, fresh(), { action: 'delete', target: 'prop', ids: 'selection' }, []), /^Error: Nothing is box-selected: box-select items in 3D first, or give ids\.$/);
  assert.throws(() => S.B.plan(S.land, fresh(), { action: 'delete', target: 'prop', ids: ['selection'] }), /Nothing is box-selected/);
  // A circle id in a prop selection is skipped and counted, not moved.
  const mixed = S.B.plan(S.land, fresh(), { action: 'count', target: 'prop', ids: 'selection' }, ['p5', 'c5']);
  assert.deepEqual(ids(mixed.items), ['p5']);
  assert.equal(mixed.skipped, 1);
});

test('3d_bulk in the studio: the box selection moves the same items, and an empty selection is refused', async () => {
  await studioNow();
  S.studio.ws.setView((s) => (s.selectedMany3d = ['p5', 'p6']));
  const from = S.studio.ws.history.length;
  assert.match(await act('3d_bulk', { action: 'count', target: 'prop', ids: ['selection'] }), /^2 tree_oak match \(p5, p6\)\. Nothing changed\.$/);
  assert.equal(S.studio.ws.history.length, from, 'a count is not a history step');
  assert.equal(await act('3d_bulk', { action: 'move', target: 'prop', ids: ['selection'], offset: [2, 0] }), 'Moved 2 tree_oak by [2, 0].');
  assert.equal(S.studio.ws.history.length, from + 1);
  await act('undo');
  S.studio.ws.setView((s) => (s.selectedMany3d = []));
  await assert.rejects(act('3d_bulk', { action: 'delete', target: 'prop', ids: ['selection'] }), /Nothing is box-selected/);
  assert.equal(S.studio.ws.history.length, from, 'a refused selection adds no step');
});
