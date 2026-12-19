'use strict';
// Tests for the water layer when 3D mode opens a land (3d_open_land in registry.mjs): a new view starts with the water on when
// the land's edits have it on (a land reopened after a close, or after a restart, shows the water that was set), a view that is
// already open keeps its layers, and a land with no water on starts with it off. A made-up land (land-fixture.js) in temp
// folders; nothing touches a real Anvil or the game, and no browser is started (test/e2e/studio-3d-land-packed.test.js does that).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeLand } = require('./land-fixture');

const REPO = path.join(__dirname, '..');
const studio = (name) => import(path.join(REPO, 'server', 'studio', name));
const S = { open: [], homes: [] };

// A studio on a new folder with the made-up land in it, and edits.json with these operations when they are given.
async function fresh(ops) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-studio-open-water-'));
  S.homes.push(home);
  const dir = path.join(home, 'studio', 'lands', 'testland');
  writeLand(dir);
  if (ops) fs.writeFileSync(path.join(dir, 'edits.json'), JSON.stringify({ format: 1, land: 'testland', gameCommit: 'fixture', ops }), { mode: 0o600 });
  const bus = new EventEmitter();
  const { createStudio } = await studio('routes.mjs');
  const s = createStudio({ home, bus, clients: () => 1, mode: () => '3d', lookTimeout: 300 });
  S.open.push(s);
  return s;
}

const act = async (s, name, input, by = 'PM') => (await s.action(name, input, by)).result;
const layers = (s) => s.publicState().land.layers;
const WATER_ON = { op: 'water', level: -0.25, on: true };

after(() => {
  for (const s of S.open) s.close();
  for (const home of S.homes) fs.rmSync(home, { recursive: true, force: true });
});

test('a new view of a land with the water on starts with the water layer on, and the other layers as before', async () => {
  const s = await fresh([WATER_ON]);
  await act(s, '3d_open_land', { name: 'testland' });
  const { defaultLayers } = await studio('land.mjs');
  assert.deepEqual(layers(s), { ...defaultLayers(), water: true });
  // Closed and opened again (a new view): the water is still on.
  await act(s, '3d_close_land', {});
  await act(s, '3d_open_land', { name: 'testland' });
  assert.equal(layers(s).water, true);
});

test('a land with the water off, or with no water in its edits, starts with the water layer off', async () => {
  const off = await fresh([{ op: 'water', level: -0.25, on: false }]);
  await act(off, '3d_open_land', { name: 'testland' });
  assert.equal(layers(off).water, false);
  const none = await fresh(undefined);
  await act(none, '3d_open_land', { name: 'testland' });
  assert.equal(layers(none).water, false);
});

test('an open view keeps its layers when the same land is opened again', async () => {
  const s = await fresh([WATER_ON]);
  await act(s, '3d_open_land', { name: 'testland' });
  await act(s, '3d_layers', { layer: 'water', on: false });
  await act(s, '3d_open_land', { name: 'testland' });
  assert.equal(layers(s).water, false);
});

test('water set with 3d_water is kept: a new view after a close shows it', async () => {
  const s = await fresh(undefined);
  await act(s, '3d_open_land', { name: 'testland' });
  assert.equal(layers(s).water, false);
  await act(s, '3d_water', { level: -0.25, on: true });
  assert.equal(layers(s).water, true);
  await act(s, '3d_close_land', {});
  await act(s, '3d_open_land', { name: 'testland' });
  assert.equal(layers(s).water, true);
});
