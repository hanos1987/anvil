'use strict';
// Tests for a land's edits.json when another writer (the map lead) changes it while the studio has the land in memory:
// 3d_open_land reads the file again when it changed since this process last read or wrote it, a studio edit never writes the
// older in-memory copy over a changed file, a file that has not changed is not read again, and a terrain edit of more than
// 100 height points comes back whole after the reload. A made-up land (land-fixture.js) in temp folders; nothing touches a
// real Anvil or the game, and no browser is started (test/e2e/studio-3d-land-packed.test.js does that).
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

const WATER = (level) => ({ op: 'water', level, on: true });
// Height points as [index, centimetres] pairs: n of them, step apart in index.
const pairs = (n, step, base) => Array.from({ length: n }, (_, i) => [i * step, base - (i % 40)]);

// A studio on a new folder with the made-up land in it, and edits.json with these operations when they are given.
async function fresh(ops) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-studio-land-reload-'));
  S.homes.push(home);
  const dir = path.join(home, 'studio', 'lands', 'testland');
  writeLand(dir);
  if (ops) writeOps(dir, ops);
  const bus = new EventEmitter();
  const { createStudio } = await studio('routes.mjs');
  const s = createStudio({ home, bus, clients: () => 1, mode: () => '3d', lookTimeout: 300 });
  S.open.push(s);
  s.dir = dir;
  return s;
}

// The file as another writer leaves it. Its time is moved on, so the file's signature changes even when its size does not.
function writeOps(dir, ops, otherWriter = false) {
  const file = path.join(dir, 'edits.json');
  fs.writeFileSync(file, JSON.stringify({ format: 1, land: 'testland', gameCommit: 'fixture', ops }), { mode: 0o600 });
  if (otherWriter) {
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file, later, later);
  }
}

const readDisk = (s) => JSON.parse(fs.readFileSync(path.join(s.dir, 'edits.json'), 'utf8'));
const act = async (s, name, input, by = 'PM') => (await s.action(name, input, by)).result;
const view = (s) => s.publicState().land;

after(() => {
  for (const s of S.open) s.close();
  for (const home of S.homes) fs.rmSync(home, { recursive: true, force: true });
});

test('a land opened again after its edits.json was rewritten shows the rewritten edits', async () => {
  const { packPairs, unpackPairs } = await studio('land-water.mjs');
  const s = await fresh([WATER(-0.25), { op: 'terrain', sink: '', edit: packPairs(pairs(2, 7, -5)) }]);
  await act(s, '3d_open_land', { name: 'testland' });
  assert.equal(view(s).water.level, -0.25);
  assert.equal(unpackPairs(view(s).terrain).length, 2);
  // Another writer rewrites the file: more water and more height points.
  writeOps(s.dir, [WATER(-0.5), { op: 'terrain', sink: '', edit: packPairs(pairs(5, 7, -5)) }], true);
  await act(s, '3d_open_land', { name: 'testland' });
  assert.equal(view(s).water.level, -0.5);
  assert.equal(unpackPairs(view(s).terrain).length, 5);
});

test('a studio edit after the file was rewritten does not write the older copy over it', async () => {
  const s = await fresh([WATER(-0.25)]);
  await act(s, '3d_open_land', { name: 'testland' });
  writeOps(s.dir, [WATER(-0.5)], true);
  await act(s, '3d_water', { level: -0.3, on: true });
  const ops = readDisk(s).ops;
  assert.ok(ops.some((o) => o.op === 'water' && o.level === -0.5), JSON.stringify(ops));
  assert.ok(!ops.some((o) => o.op === 'water' && o.level === -0.3), 'the older copy was not written');
  // The open land shows the file's edits, not the studio copy from before the rewrite.
  assert.equal(view(s).water.level, -0.5);
});

test('a file that has not changed is not read again: the copy the studio wrote survives a reopen', async () => {
  const s = await fresh([WATER(-0.25)]);
  await act(s, '3d_open_land', { name: 'testland' });
  await act(s, '3d_water', { level: -0.3, on: true });
  const edits = s.ws.state.landEdits.testland;
  await act(s, '3d_close_land', {});
  await act(s, '3d_open_land', { name: 'testland' });
  assert.equal(view(s).water.level, -0.3);
  assert.equal(s.ws.state.landEdits.testland, edits, 'the same in-memory edits, not read from the file again');
});

test('a terrain edit of more than 100 height points comes back whole after the file is rewritten', async () => {
  const { packPairs, unpackPairs } = await studio('land-water.mjs');
  const first = pairs(150, 7, -5);
  const s = await fresh([{ op: 'terrain', sink: '', edit: packPairs(first) }]);
  await act(s, '3d_open_land', { name: 'testland' });
  assert.deepEqual(unpackPairs(view(s).terrain), first);
  const second = pairs(120, 11, 50);
  writeOps(s.dir, [{ op: 'terrain', sink: '', edit: packPairs(second) }], true);
  await act(s, '3d_open_land', { name: 'testland' });
  assert.deepEqual(unpackPairs(view(s).terrain), second);
  // A studio edit after that writes all of them back to the file.
  await act(s, '3d_water', { level: -0.3, on: true });
  const op = readDisk(s).ops.find((o) => o.op === 'terrain');
  assert.deepEqual(unpackPairs(op.edit), second);
});

test('an undo that would take a closed land back to its older copy does not overwrite the file changed on disk', async () => {
  const s = await fresh([WATER(-0.25)]);
  await act(s, '3d_open_land', { name: 'testland' });
  await act(s, '3d_water', { level: -0.3, on: true });
  await act(s, '3d_close_land', {});
  writeOps(s.dir, [WATER(-0.5)], true);
  const logged = [];
  const error = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    await act(s, 'undo');
  } finally {
    console.error = error;
  }
  assert.deepEqual(logged, ['studio: testland/edits.json changed on disk; reloaded it instead of overwriting']);
  assert.ok(readDisk(s).ops.some((o) => o.op === 'water' && o.level === -0.5), 'the file keeps its newer edits');
  await act(s, '3d_open_land', { name: 'testland' });
  assert.equal(view(s).water.level, -0.5);
});
