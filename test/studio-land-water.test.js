'use strict';
// Tests for the water layer and the ground edits on 3D mode's open land (land-water.mjs, and the 3d_water and 3d_terrain
// commands): the measured level, the level and the layer, the sink under the water and up the banks, the props left on sunk
// ground and drop_props, the hand edits to the ground, undo and redo, edits.json, and the refusals. A made-up land
// (land-fixture.js) in temp folders; nothing touches a real Anvil or a real land, and no browser is started.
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
  S.home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-studio-water-'));
  S.studio = await make();
  S.dir = path.join(S.home, 'studio', 'lands', 'testland');
  writeLand(S.dir);
  S.land = await studio('land.mjs');
  S.lands = S.land.createLands(path.join(S.home, 'studio', 'lands'));
  S.water = await studio('land-water.mjs');
  await act('3d_open_land', { name: 'testland' });
});

after(() => {
  if (S.studio) S.studio.close();
  fs.rmSync(S.home, { recursive: true, force: true });
});

const act = async (name, input, by = 'PM') => (await S.studio.action(name, input, by)).result;
const labels = () => S.studio.ws.history.map((h) => h.label);
const view = () => S.studio.publicState().land;
const edits = () => S.studio.ws.state.landEdits.testland;
const raw = () => S.lands.get('testland');
const live = () => S.water.liveLand(raw(), edits());
const at = (x, z) => S.land.heightAt(live(), x, z);
const patchOps = () => S.studio.ws.state.landEdits.testland && S.land.opsOf(edits());
const level = () => S.water.measuredLevel(raw()).level;

// The plains' median as the fixture makes it, from land.json: the cells that are not water, cliff or building, each at its
// centre (the mean of the four height points around it).
function plainsMedianByHand() {
  const d = JSON.parse(fs.readFileSync(path.join(S.dir, 'land.json'), 'utf8'));
  const heights = Buffer.from(d.heights.data, 'base64');
  const cells = Buffer.from(d.ground.data, 'base64');
  const n = d.heights.n;
  const hh = (i, j) => heights.readInt16LE((j * n + i) * 2) / 100;
  const vals = [];
  for (let row = 0; row < d.ground.cols; row++) {
    for (let col = 0; col < d.ground.cols; col++) {
      const cls = d.ground.classes[cells[row * d.ground.cols + col]];
      if (['water', 'cliff', 'building'].includes(cls)) continue;
      vals.push((hh(col, row) + hh(col + 1, row) + hh(col, row + 1) + hh(col + 1, row + 1)) / 4);
    }
  }
  vals.sort((a, b) => a - b);
  const mid = vals.length >> 1;
  return vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
}

test('the measured level: the plains median less 0.3 m, rounded to 0.05 m, from the land itself', () => {
  const median = plainsMedianByHand();
  const want = Math.round(((median - 0.3) / 0.05) * 0.05 * 100) / 100;
  const m = S.water.measuredLevel(raw());
  assert.ok(Math.abs(m.median - median) < 0.001, `median ${m.median} vs ${median}`);
  assert.equal(m.level, want);
  assert.equal(level(), want);
  assert.equal(S.studio.ws.history.length, 0, 'measuring is not a step');
});

test('3d_water measure reports and changes nothing; the layer is off until the water is set', async () => {
  const text = await act('3d_water', { measure: true });
  assert.match(text, /Water level -?\d+(\.\d+)? m \(measured;/);
  assert.match(text, /Sink off/);
  assert.equal(view().layers.water, false);
  assert.equal(S.studio.ws.history.length, 0);
  assert.equal(view().water.set, false);
});

test('3d_water sets the level, turns the layer on, and undo and redo bring it back', async () => {
  const before = labels().length;
  assert.match(await act('3d_water', { level: 0.5 }), /^Water level 0\.5 m \(set;/);
  assert.equal(view().layers.water, true);
  assert.equal(view().water.level, 0.5);
  assert.equal(labels().length, before + 1);
  assert.match(labels().at(-1), /Water to 0\.5 m/);
  assert.deepEqual(patchOps().filter((o) => o.op === 'water'), [{ op: 'water', level: 0.5 }]);
  await act('undo');
  assert.equal(edits().water, undefined);
  assert.equal(view().water.level, level());
  await act('redo');
  assert.equal(view().water.level, 0.5);
});

test('3d_water on:false hides the layer; reset goes back to the measured level', async () => {
  await act('3d_water', { on: false });
  assert.equal(view().layers.water, false);
  await act('3d_water', { on: true, level: -0.4 });
  assert.equal(view().water.level, -0.4);
  await act('3d_water', { reset: true });
  assert.equal(view().water.set, false);
  assert.equal(view().water.level, level());
});

test('3d_water refuses bad numbers and combinations, and leaves nothing behind', async () => {
  const count = S.studio.ws.history.length;
  await assert.rejects(act('3d_water', { level: 900 }), /between -200 and 500/);
  await assert.rejects(act('3d_water', { sink: true, depth: 3 }), /between 1\.5 and 2 meters/);
  await assert.rejects(act('3d_water', { level: 0, reset: true }), /level or reset, not both/);
  await assert.rejects(act('3d_water', { drop_props: true }), /turn sink on/);
  assert.equal(S.studio.ws.history.length, count);
});

test('sink: the water cells go to the level less the depth, and the banks slope up from them', async () => {
  await act('3d_water', { level: -0.25, sink: true, depth: 1.75 });
  const bottom = Math.round((-0.25 - 1.75) * 100) / 100;
  // x -54, z -100 is inside the water strip (water cells run from x -60 to -48, off the road).
  assert.ok(Math.abs(at(-54, -100) - bottom) < 0.011, `water ground ${at(-54, -100)} vs ${bottom}`);
  // The bank a few meters out: under its own ground, above the bottom.
  const raw0 = S.land.heightAt(raw(), -46, -100);
  const bank = at(-46, -100);
  assert.ok(bank < raw0 - 0.005, `bank ${bank} should be lower than ${raw0}`);
  assert.ok(bank > bottom, `bank ${bank} should be above ${bottom}`);
  // Far from the water nothing moves.
  assert.equal(at(-30, -100), S.land.heightAt(raw(), -30, -100));
  assert.ok(Object.keys(edits().terrain.sink).length > 50);
  assert.match(S.studio.ws.stateText('3d'), /Sink on: depth 1\.75 m, \d+ height points lowered/);
  await act('undo');
  assert.equal(at(-54, -100), S.land.heightAt(raw(), -54, -100), 'undo puts the ground back exactly');
});

test('sink: props standing on sunk ground stay put unless drop_props moves them, which is a step of its own', async () => {
  const bridge = raw().d.props.find((p) => p.id === 'p2');
  assert.equal(bridge.name, 'plank_bridge');
  await act('3d_water', { level: -0.25, sink: true });
  const text = await act('3d_water', { measure: true });
  const under = Number(text.match(/(\d+) props stand on sunk ground/)[1]);
  assert.ok(under >= 1, text);
  assert.equal(S.studio.ws.state.landEdits.testland.props?.p2, undefined, 'not moved yet');
  const count = labels().length;
  const moved = await act('3d_water', { drop_props: true });
  assert.match(moved, /props moved onto the new ground/);
  assert.equal(labels().length, count + 1);
  const p = S.studio.ws.state.landEdits.testland.props.p2;
  const lift = bridge.y - S.land.heightAt(raw(), bridge.x, bridge.z);
  assert.ok(Math.abs(p.y - (at(bridge.x, bridge.z) + lift)) < 0.011, 'moved onto the new ground, same lift');
  assert.ok(patchOps().some((o) => o.op === 'move' && o.id === 'p2'), 'an ordinary move op');
  await act('undo');
  assert.equal(S.studio.ws.state.landEdits.testland.props?.p2, undefined);
  await act('3d_water', { sink: false });
  assert.equal(edits().terrain, undefined, 'sink off takes the terrain back');
});

test('3d_terrain: raise, set and smooth change the ground in an area, fade out past its edge, and are one undo step each', async () => {
  const hill = (x, z) => S.land.heightAt(raw(), x, z);
  const before = labels().length;
  await act('3d_terrain', { action: 'raise', amount: 2, area: { x: 20, z: -40, radius: 5 }, falloff: 0 });
  assert.ok(Math.abs(at(20, -40) - (hill(20, -40) + 2)) < 0.011);
  assert.equal(at(40, -40), hill(40, -40), 'outside the area nothing moves');
  assert.equal(labels().length, before + 1);
  assert.match(labels().at(-1), /Raise the ground/);
  await act('undo');
  assert.equal(at(20, -40), hill(20, -40));

  await act('3d_terrain', { action: 'set', amount: 3, area: { x: 0, z: -60, w: 4, h: 4 }, falloff: 0 });
  assert.ok(Math.abs(at(2, -58) - 3) < 0.011, `set point ${at(2, -58)}`);
  await act('undo');

  // A falloff: a point 3 m past the edge of a 5 m radius (so 8 m out, with a 6 m falloff) is lowered a part of the way.
  await act('3d_terrain', { action: 'lower', amount: 4, area: { x: -20, z: 60, radius: 5 }, falloff: 6 });
  const inside = at(-20, 60) - hill(-20, 60);
  const past = at(-20, 68) - hill(-20, 68);
  assert.ok(Math.abs(inside + 4) < 0.011, `inside ${inside}`);
  assert.ok(past < 0 && past > -4, `past the edge ${past}`);
  await act('undo');

  assert.match(await act('3d_terrain', { action: 'smooth', amount: 0.5, area: { x: 50, z: -70, w: 20, h: 20 } }), /height points changed/);
  await act('undo');
  assert.equal(edits().terrain, undefined, 'nothing left after the undos');
});

test('3d_terrain refuses what it should', async () => {
  const count = S.studio.ws.history.length;
  await assert.rejects(act('3d_terrain', { action: 'raise', amount: 80, area: { x: 0, z: 0, radius: 2 } }), /0 to 50/);
  await assert.rejects(act('3d_terrain', { action: 'smooth', amount: 2, area: { x: 0, z: 0, radius: 2 } }), /0 to 1/);
  await assert.rejects(act('3d_terrain', { action: 'dig', amount: 1, area: { x: 0, z: 0, radius: 2 } }), /raise, lower, set, smooth/);
  await assert.rejects(act('3d_terrain', { action: 'raise', amount: 1, area: { x: 900, z: 900, w: 1, h: 1 } }), /not on the land/);
  await assert.rejects(act('3d_terrain', { action: 'raise', amount: 1, area: { x: 0, z: 0, radius: 2 }, falloff: 500 }), /falloff/);
  assert.equal(S.studio.ws.history.length, count);
});

test('the patch keeps the water and the ground: reading the ops back gives the same edits', async () => {
  await act('3d_water', { level: -0.3, sink: true, depth: 1.5 });
  await act('3d_terrain', { action: 'raise', amount: 1, area: { x: 20, z: -40, radius: 4 }, falloff: 2 });
  const ops = patchOps();
  assert.ok(ops.some((o) => o.op === 'water' && o.level === -0.3 && o.sink === true && o.depth === 1.5));
  assert.ok(ops.some((o) => o.op === 'terrain' && o.sink.length > 0 && o.edit.length > 0));
  const back = S.land.editsFromOps(raw(), JSON.parse(JSON.stringify(ops)));
  assert.deepEqual(back.water, edits().water);
  assert.deepEqual(back.terrain, edits().terrain);
  assert.ok(fs.existsSync(path.join(S.dir, 'edits.json')));
  const written = JSON.parse(fs.readFileSync(path.join(S.dir, 'edits.json'), 'utf8'));
  assert.ok(written.ops.some((o) => o.op === 'terrain'));
  // What the page is given: the level, and the changed heights as pairs.
  assert.equal(view().water.level, -0.3);
  assert.ok(typeof view().terrain === 'string' && view().terrain.length > 0, 'packed, not nested JSON');
  assert.deepEqual(S.water.unpackPairs(view().terrain), S.water.terrainPairs(edits()));
  await act('3d_water', { sink: false });
  await act('undo');
  await act('undo');
});

test('the packed pairs read back exactly, and are much smaller than nested JSON', () => {
  const pairs = [[0, -100], [1, 5], [200, -32768], [70000, 32767], [70001, -1]];
  const packed = S.water.packPairs(pairs);
  assert.deepEqual(S.water.unpackPairs(packed), pairs);
  const many = Array.from({ length: 5000 }, (_, k) => [k * 3, -100 - (k % 7)]);
  assert.ok(S.water.packPairs(many).length < JSON.stringify(many).length / 3);
});

test('3d_terrain cells: a depth map puts a sandbar just under the water level, and null cells are skipped', async () => {
  await act('3d_water', { reset: true });
  const level = S.water.levelOf(raw(), edits());
  const before = labels().length;
  const values = Array.from({ length: 10 }, (_, r) => Array.from({ length: 10 }, (_, c) => (c === 9 ? null : 0.2)));
  const text = await act('3d_terrain', { cells: { x0: 20, z0: -80, cols: 10, rows: 10, cellM: 2, mode: 'depth', values }, falloff: 0 });
  assert.match(text, /height points changed/);
  assert.equal(labels().length, before + 1);
  assert.ok(Math.abs(at(25, -75) - (level - 0.2)) < 0.011, `sandbar ${at(25, -75)} vs ${level - 0.2}`);
  assert.equal(at(40, -75), S.land.heightAt(raw(), 40, -75), 'a null column is left alone');
  await act('undo');
});

test('3d_terrain cells: a height map sets the ground; a bad map is refused and changes nothing', async () => {
  const count = S.studio.ws.history.length;
  await act('3d_terrain', { cells: { x0: 0, z0: -60, cols: 2, rows: 2, cellM: 2, mode: 'height', values: [[3, 3], [3, 3]] }, falloff: 0 });
  assert.ok(Math.abs(at(2, -58) - 3) < 0.011);
  await act('undo');
  await assert.rejects(act('3d_terrain', { cells: { x0: 0, z0: 0, cols: 2, rows: 2, mode: 'height', values: [[1, 2, 3]] } }), /has 4 entries/);
  await assert.rejects(act('3d_terrain', { cells: { x0: 0, z0: 0, cols: 2, rows: 2, mode: 'slope', values: [1, 2, 3, 4] } }), /must be one of: depth, height/);
  await assert.rejects(act('3d_terrain', { cells: { x0: 0, z0: 0, cols: 600, rows: 600, mode: 'height', values: [] } }), /at most 250000/);
  await assert.rejects(act('3d_terrain', { cells: { x0: 0, z0: 0, cols: 1, rows: 1, mode: 'height', values: [1] }, falloff: 999 }), /falloff/);
  assert.equal(S.studio.ws.history.length, count);
});

test('3d_terrain cells: values_file is read only from inside the land folder', async () => {
  fs.writeFileSync(path.join(S.dir, 'bar.json'), JSON.stringify({ x0: 0, z0: -60, cols: 2, rows: 2, mode: 'height', values: [2, 2, 2, 2] }));
  const outside = path.join(S.home, 'outside.json');
  fs.writeFileSync(outside, JSON.stringify({ values: [1, 1, 1, 1] }));
  const count = S.studio.ws.history.length;
  await assert.rejects(act('3d_terrain', { cells: { x0: 0, z0: -60, cols: 2, rows: 2, mode: 'height', values_file: '../../../outside.json' } }), /inside the land's folder|no such|There is no/);
  await assert.rejects(act('3d_terrain', { cells: { x0: 0, z0: -60, cols: 2, rows: 2, mode: 'height', values_file: 'missing.json' } }), /There is no missing\.json/);
  assert.equal(S.studio.ws.history.length, count);
  const text = await act('3d_terrain', { cells: { x0: 0, z0: -60, cols: 2, rows: 2, mode: 'height', values_file: 'bar.json' }, falloff: 0 });
  assert.match(text, /height points changed/);
  assert.ok(Math.abs(at(2, -58) - 2) < 0.011);
  await act('undo');
  fs.rmSync(path.join(S.dir, 'bar.json'));
});
