'use strict';
// Tests for box select in 3D mode on the server (box-select.mjs, the 3d_select_many command, and where the picked list shows):
// a rectangle, a circle, a polygon or ids pick props and collision circles on the open land; layers that are off pick nothing;
// the modes (replace, add, remove, clear); the list in 3d_get and get_state and in the page's state; a plain select or closing
// the land clears it; undo and redo leave it alone. A made-up land (land-fixture.js) in temp folders; nothing touches a real
// Anvil or the game, and no browser is started.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeLand } = require('./land-fixture');

const REPO = path.join(__dirname, '..');
const studio = (name) => import(path.join(REPO, 'server', 'studio', name));
const S = { clients: 1 };

async function make() {
  const bus = new EventEmitter();
  const { createStudio } = await studio('routes.mjs');
  return createStudio({ home: S.home, bus, clients: () => S.clients, mode: () => '3d', lookTimeout: 300 });
}

before(async () => {
  S.home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-studio-boxselect-'));
  S.studio = await make();
  S.dir = path.join(S.home, 'studio', 'lands', 'testland');
  writeLand(S.dir);
});

after(() => {
  if (S.studio) S.studio.close();
  fs.rmSync(S.home, { recursive: true, force: true });
});

const act = async (name, input, by = 'PM') => (await S.studio.action(name, input, by)).result;
const picked = () => S.studio.ws.state.selectedMany3d;
const labels = () => S.studio.ws.history.map((h) => `${h.label} (${h.by})`);

// The fixture: p0 is the cottage at (10, -16) with its circle c0 at (12, -16); p1 is a tree at (-10, -12) with circle c1; c3 is
// a bare water circle at (-55, -20); p2 and p3 are bridge pieces at (-57, 2) and (-51, 2). Default layers: props on, colliders
// and bare circles off.

test('nothing is picked until a land is open, and a bad pick is refused with a plain sentence', async () => {
  await assert.rejects(act('3d_select_many', { ids: ['p0'] }), /No land is open/);
  await act('3d_open_land', { name: 'testland' });
  await assert.rejects(act('3d_select_many', { ids: ['o3'] }), /not a prop or a collision circle id/);
  await assert.rejects(act('3d_select_many', { ids: ['b0'] }), /not a prop or a collision circle id/);
  await assert.rejects(act('3d_select_many', { ids: ['p999'] }), /No prop or collision circle has the id p999 on the land now/);
  await assert.rejects(act('3d_select_many', { mode: 'replace' }), /Give one of "ids", "area" or "polygon"/);
  await assert.rejects(act('3d_select_many', { area: { x: 0, z: 0, w: -1, h: 2 } }), /rectangle area is/);
  await assert.rejects(act('3d_select_many', { polygon: [[0, 0], [1, 1]] }), /needs 3 items/);
  await assert.rejects(act('3d_select_many', { area: { x: 0, z: 0, w: 2, h: 2 }, ids: ['p0'] }), /Give one of/);
  await assert.rejects(act('3d_select_many', { area: { x: 0, z: 0, w: 2, h: 2, bogus: 1 } }), /Unknown field "bogus"/);
  assert.deepEqual(picked(), [], 'a refused pick leaves the selection as it was');
  assert.equal(S.studio.ws.history.length, 0, 'a box selection is not a history step');
});

test('a rectangle picks the props inside it; circles only when the colliders layer is on', async () => {
  // Around the cottage and its circle c0 at (12, -16): the prop is picked, the circle is not (colliders are off).
  assert.match(await act('3d_select_many', { area: { x: 5, z: -20, w: 10, h: 10 } }), /^Picked 1 \(replace\)\. Box selection: 1 things \(1 prop\)\. Ids: p0\.$/);
  assert.deepEqual(picked(), ['p0']);
  await act('3d_layers', { layer: 'colliders', on: true });
  assert.equal(await act('3d_select_many', { area: { x: 5, z: -20, w: 10, h: 10 } }).then((t) => /Ids: p0, c0\./.test(t)), true);
  assert.deepEqual(picked(), ['p0', 'c0']);
  await act('3d_layers', { layer: 'colliders', on: false });
});

test('a bare circle needs its layer, and an area never picks what its layer hides', async () => {
  await act('3d_select_many', { area: { x: -58, z: -22, w: 6, h: 4 } });
  assert.deepEqual(picked(), [], 'the bare water circle is hidden with the bare layer off');
  await act('3d_layers', { layer: 'bare', on: true });
  await act('3d_select_many', { area: { x: -58, z: -22, w: 6, h: 4 } });
  assert.deepEqual(picked(), ['c3']);
  await act('3d_layers', { layer: 'bare', on: false });
  await act('3d_layers', { layer: 'props', on: false });
  await act('3d_select_many', { area: { x: 5, z: -20, w: 10, h: 10 } });
  assert.deepEqual(picked(), [], 'props off: nothing inside is picked');
  await act('3d_layers', { layer: 'props', on: true });
});

test('a circle area and a polygon pick the same as the rectangle around them', async () => {
  await act('3d_layers', { layer: 'colliders', on: true });
  await act('3d_select_many', { area: { x: -10, z: -12, radius: 1 } });
  assert.deepEqual(picked(), ['p1', 'c1'], 'the tree and its circle, nearest first');
  // A diamond around the cottage: the corners are on the ground, as a dragged box's are.
  await act('3d_select_many', { polygon: [[5, -16], [10, -21], [15, -16], [10, -11]] });
  assert.deepEqual(picked(), ['p0', 'c0']);
  // A triangle north of the cottage: its box holds the cottage, its shape does not.
  await act('3d_select_many', { polygon: [[0, -30], [30, -30], [0, -25]] });
  assert.deepEqual(picked(), [], 'a triangle that misses leaves nothing, though its box holds the cottage');
  await act('3d_layers', { layer: 'colliders', on: false });
});

test('modes: replace, add, remove and clear; a list over the cap is refused', async () => {
  await act('3d_select_many', { ids: ['p0'] });
  assert.match(await act('3d_select_many', { ids: ['p1'], mode: 'add' }), /^Picked 1 \(add\)\. Box selection: 2 things \(2 prop\)\. Ids: p0, p1\.$/);
  assert.deepEqual(picked(), ['p0', 'p1']);
  await act('3d_select_many', { ids: ['p0', 'p0'], mode: 'add' });
  assert.deepEqual(picked(), ['p0', 'p1'], 'an id is listed once');
  await act('3d_select_many', { ids: ['p0'], mode: 'remove' });
  assert.deepEqual(picked(), ['p1']);
  assert.equal(await act('3d_select_many', { mode: 'clear' }), 'Box selection cleared.');
  assert.deepEqual(picked(), []);
  const { combine, MAX_SELECTED } = await studio('box-select.mjs');
  const full = Array.from({ length: MAX_SELECTED }, (_, i) => `p${i}`);
  assert.equal(combine([], full, 'replace').length, MAX_SELECTED);
  assert.throws(() => combine(full, ['p-extra'], 'add'), /at most 5000 things/);
  assert.throws(() => combine([], ['p1'], 'pick'), /"mode" is one of/);
});

test('3d_get and get_state list the picked ids, a count and the kinds', async () => {
  await act('3d_layers', { layer: 'colliders', on: true });
  await act('3d_select_many', { area: { x: 5, z: -20, w: 10, h: 10 } });
  const text = await act('3d_get');
  assert.match(text, /Box selection: 2 things \(1 prop, 1 collider\)\. Ids: p0, c0\./);
  const state = S.studio.ws.stateText('3d');
  assert.match(state, /Box selection: 2 things/);
  assert.match(state, /Ids: p0, c0\./);
  assert.equal(S.studio.ws.publicState().selectedMany3d.length, 2, 'the page is told the ids');
  assert.equal(S.studio.publicState().land.selected.length, 2, 'the page gets where each picked thing is');
  await act('3d_layers', { layer: 'colliders', on: false });
});

test('a box selection is view state: undo and redo leave it alone, and a plain select clears it', async () => {
  await act('3d_select_many', { ids: ['p0', 'p1'] });
  const before = labels().length;
  await act('3d_add', { kind: 'box' });
  assert.equal(labels().length, before + 1, 'adding a shape is one history step');
  await act('undo');
  assert.deepEqual(picked(), ['p0', 'p1'], 'undo does not touch the picked list');
  await act('redo');
  assert.deepEqual(picked(), ['p0', 'p1'], 'redo does not touch it either');
  await act('3d_select', { id: 'p4' });
  assert.deepEqual(picked(), [], 'a plain select clears the box selection');
  await act('3d_select_many', { ids: ['p0'] });
  await act('3d_select', { id: '' });
  assert.deepEqual(picked(), [], 'clearing the point clears the box selection');
  await act('3d_select_many', { ids: ['p0'] });
  await act('3d_close_land');
  assert.deepEqual(picked(), [], 'closing the land clears it');
  assert.equal(S.studio.publicState().land, null);
  await act('3d_open_land', { name: 'testland' });
  assert.deepEqual(picked(), [], 'a land opened again starts with nothing picked');
});

test('the box select tool is one of the 3D tools; the command is in the PM tool list', async () => {
  const { TOOLS } = await studio('workspace.mjs');
  assert.ok(TOOLS['3d'].includes('box_select'));
  const { toolDefs, selectionIds } = await studio('registry.mjs');
  const def = toolDefs().find((t) => t.name === '3d_select_many');
  assert.ok(def, '3d_select_many is a tool');
  assert.deepEqual(Object.keys(def.input_schema.properties).sort(), ['area', 'ids', 'mode', 'polygon']);
  assert.deepEqual(selectionIds(S.studio.ws), S.studio.ws.state.selectedMany3d);
  await act('3d_select_many', { ids: ['p0'] });
  assert.deepEqual(selectionIds(S.studio.ws), ['p0'], 'the copy 3d_bulk will read as "selection"');
  await act('3d_select_many', { mode: 'clear' });
});
