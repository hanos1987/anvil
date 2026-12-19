'use strict';
// Tests for 3D mode's shapes on an open land (land-shapes.mjs and 3d_shape): the regions of the ground and the biomes with
// their outlines, the roads and cover, the edits as named steps (undo, redo, refusals), what the page and the queries see,
// edge circles made again, the patch file read back after a new export. A made-up land (land-fixture.js) in temp folders;
// nothing touches a real Anvil or the game, and no browser is started.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeLand } = require('./land-fixture');

const REPO = path.join(__dirname, '..');
const studio = (name) => import(path.join(REPO, 'server', 'studio', name));
const S = { asks: [], clients: 1 };

async function make() {
  const bus = new EventEmitter();
  bus.on('studio.image_op', (op) => { S.asks.push(op); if (S.onAsk) S.onAsk(op); });
  const { createStudio } = await studio('routes.mjs');
  return createStudio({ home: S.home, bus, clients: () => S.clients, mode: () => '3d', lookTimeout: 300 });
}

before(async () => {
  S.home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-studio-shapes-'));
  S.studio = await make();
  S.dir = path.join(S.home, 'studio', 'lands', 'testland');
  writeLand(S.dir);
});

after(() => {
  if (S.studio) S.studio.close();
  fs.rmSync(S.home, { recursive: true, force: true });
});

const act = async (name, input, by = 'PM') => (await S.studio.action(name, input, by)).result;
const shape = (input) => act('3d_shape', input);
const patch = () => JSON.parse(fs.readFileSync(path.join(S.dir, 'edits.json'), 'utf8'));
const labels = () => S.studio.ws.history.map((h) => h.label);
const land = () => S.studio.publicState().land;
const groundAt = async (x, z) => /ground ([^,]+),/.exec(await act('3d_land_get', { x, z, radius: 1 }))[1];
const cellsIn = (runs) => runs.reduce((n, r) => n + r[1], 0);

test('the land lists its shapes: ground and biome regions with outlines, roads and cover', async () => {
  await act('3d_open_land', { name: 'testland' });
  assert.match(await shape({ action: 'list', kind: 'water' }), /^2 shapes of kind water\.\n {2}water:0: water, \d+ points, [\d.]+ m2[\s\S]*water:1: water/);
  const water = await shape({ action: 'get', shape: 'water:0' });
  assert.match(water, /^water:0: water, \d+ points/);
  assert.match(water, /Outline: \[\[-?\d+,-?\d+\],/);
  assert.match(await shape({ action: 'list', kind: 'building' }), /building:0: building, 4 points, 36 m2/);
  assert.match(await shape({ action: 'list', kind: 'biome' }), /^2 shapes of kind biome\./);
  assert.match(await shape({ action: 'list', kind: 'road' }), /road:road0: road main, 3 points, 240 m long, 8 m wide/);
  assert.match(await shape({ action: 'get', shape: 'road0' }), /^road:road0: /, 'a road is also named by its land id');
  assert.match(await shape({ action: 'list', kind: 'cover' }), /cover:cover0: cover wheat, 4 points/);
  assert.match(await shape({ action: 'list' }), /^\d+ shapes\./);
  assert.equal(S.studio.ws.history.length, 0, 'reading is not a history step');
});

test('refused changes leave nothing behind', async () => {
  const before = labels().length;
  await assert.rejects(shape({ action: 'get', shape: 'nope:9' }), /No shape nope:9 here/);
  await assert.rejects(shape({ action: 'set_points', shape: 'water:0', points: [[0, 0], [500, 0], [0, 5]] }), /is not on the land/);
  await assert.rejects(shape({ action: 'set_points', shape: 'water:0', points: [[0, 0]] }), /takes 3 to 2000 points/);
  await assert.rejects(shape({ action: 'add', kind: 'lava', points: [[0, 0], [4, 0], [4, 4]] }), /Shapes are: /);
  await assert.rejects(shape({ action: 'add', kind: 'water', points: [[-10, -10], [-8, -10], [-6, -10]] }), /encloses no area/);
  await assert.rejects(shape({ action: 'move_points', shape: 'water:0', offset: [1, 0], indexes: [5000] }), /point numbers/);
  await assert.rejects(shape({ action: 'set_points', shape: 'road:road0', points: [[0, 2]] }), /takes 2 to 2000 points/);
  await assert.rejects(shape({ action: 'explode', shape: 'water:0' }), /must be one of/);
  assert.equal(labels().length, before);
  assert.equal(land().changes.shapes, undefined);
});

test('a new shape is one named step: the page and the queries see its ground, and undo and redo bring it back', async () => {
  assert.equal(await groundAt(-35, -95), 'field');
  assert.equal(await shape({ action: 'add', kind: 'water', points: [[-40, -100], [-30, -100], [-30, -90], [-40, -90]] }), 'Added water:new1 with 4 points.');
  assert.equal(labels().at(-1), 'Add water shape');
  const runs = land().changes.shapes.ground;
  assert.equal(cellsIn(runs), 25, 'a 10 m square is 25 cells of 2 m');
  assert.equal(await groundAt(-35, -95), 'water');
  assert.match(await act('3d_get', {}), /Changed shapes: 1\./);
  assert.match(await act('3d_land_get', { x: -35, z: -95, radius: 1 }), /Changed shapes: 1\./);
  await act('undo');
  assert.equal(land().changes.shapes, undefined, 'undo takes the shape back');
  assert.equal(await groundAt(-35, -95), 'field');
  await act('redo');
  assert.equal(cellsIn(land().changes.shapes.ground), 25, 'redo puts it back exactly');
  assert.equal(await groundAt(-35, -95), 'water');
});

test('a region cleared by delete goes to the ground around it; a road can be reshaped point by point', async () => {
  assert.equal(await groundAt(21, -19), 'building');
  assert.equal(await shape({ action: 'delete', shape: 'building:0' }), 'Deleted building:0.');
  assert.equal(await groundAt(21, -19), 'field', 'the painted building cells take the field around them');
  assert.equal(cellsIn(land().changes.shapes.ground), 25 + 9, 'the new water and the nine building cells');
  assert.match(await shape({ action: 'set_points', shape: 'road0', points: [[-120, 2], [0, 2], [119, 20]] }), /^Reshaped road:road0 to 3 points\./);
  assert.match(await shape({ action: 'get', shape: 'road:road0' }), /road:road0: road main, 3 points, [\d.]+ m long, 8 m wide[\s\S]*, edited\./);
  assert.match(await shape({ action: 'add_point', shape: 'road:road0', index: 1, point: [-60, 2] }), /^Added point 1 to road:road0\./);
  assert.match(await shape({ action: 'delete_point', shape: 'road:road0', index: 0 }), /^Removed point 0 of road:road0\./);
  assert.equal(land().changes.shapes.roads.find((r) => r.id === 'road0').points.length, 3);
  assert.match(await shape({ action: 'list', kind: 'cover' }), /cover:cover0: cover wheat/, 'the cover is still there');
});

test('moving, scaling and adding points of a region, with regen, draws the edge circles along the new outline', async () => {
  const before = land().changes.addedColliders.length;
  const moved = await shape({ action: 'move_points', shape: 'water:0', offset: [0, 0], scale: 1, regen: true });
  assert.match(moved, /^Moved \d+ of water:0's \d+ points\. Collision circles: \d+ off, \d+ made along the edge \(1\.5 m across, every 2 m\)\.$/);
  assert.match(moved, /Collision circles: \d+ off, \d+ made along the edge/);
  const added = land().changes.addedColliders.filter((c) => c.kind === 'water');
  assert.ok(added.length >= 100, `made ${added.length} circles`);
  assert.ok(added.every((c) => c.shape === 'water:0'), 'each circle says which shape it belongs to');
  assert.ok(land().changes.addedColliders.length > before);
  const ops = patch().ops.filter((o) => o.op === 'collider_add' && o.shape === 'water:0');
  assert.equal(ops.length, added.length, 'the patch file keeps the circles with their shape');
  assert.equal(ops[0].kind, 'water');
  assert.match(await shape({ action: 'get', shape: 'water:0' }), /Edge collision circles along it: \d+ \(nc1, nc2/);
  await act('undo');
  assert.equal(land().changes.addedColliders.length, before, 'undo takes the circles back in the same step');
  await assert.rejects(shape({ action: 'regen_colliders', shape: 'field:0' }), /has no edge circles to make again/);
});

test('the patch file: shape edits are written as operations and read back after a new export', async () => {
  const { createLands, editsFromOps, opsOf } = await studio('land.mjs');
  const lands = createLands(path.join(S.home, 'studio', 'lands'));
  const now = lands.get('testland');
  const edits = editsFromOps(now, patch().ops);
  assert.equal(opsOf(edits).length, patch().ops.length, 'every operation is read back');
  assert.equal(edits.unmatched.length, 0);
  const kinds = new Set(patch().ops.map((o) => o.op));
  for (const k of ['shape_add', 'shape_set', 'shape_delete']) assert.ok(kinds.has(k), `${k} is in the file`);

  // A new export of the same land (another game commit): the shapes come back from the file.
  writeLand(S.dir, { gameCommit: 'a-new-export' });
  await act('3d_open_land', { name: 'testland' });
  assert.equal(land().changes.shapes.ground.length > 0, true);
  assert.match(await shape({ action: 'list', kind: 'building' }), /^0 shapes of kind building\./, 'the deleted building stays deleted');
  assert.match(await shape({ action: 'get', shape: 'water:new1' }), /water:new1: water, 4 points/);
});

test('the shapes that are not there any more are kept aside, and the rest still reads', async () => {
  const { createLands, editsFromOps, opsOf } = await studio('land.mjs');
  const lands = createLands(path.join(S.home, 'studio', 'lands'));
  const now = lands.get('testland');
  const ops = [
    { op: 'shape_delete', target: 'shape', id: 'woods:99', kind: 'woods', class: 'woods', bounds: [0, 0, 1, 1] },
    { op: 'shape_add', target: 'shape', id: 'water:new7', kind: 'water', class: 'water', points: [{ x: -10, z: 0 }, { x: -4, z: 0 }, { x: -4, z: 6 }] },
    { op: 'shape_add', target: 'shape', id: 'water:new8', kind: 'water', class: 'water', points: [{ x: -10, z: 0 }, { x: 900, z: 0 }, { x: -4, z: 6 }] },
  ];
  const edits = editsFromOps(now, ops);
  assert.equal(edits.unmatched.length, 2, 'a shape gone from the export, and one off the land');
  assert.deepEqual(edits.addedShapes.map((s) => s.id), ['water:new7']);
  assert.equal(edits.nextShape, 8, 'a new shape after the ones read gets a free number');
  assert.equal(opsOf(edits).length, 3);
});
