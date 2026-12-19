'use strict';
// Tests for the window check (window-check.mjs, 3d_window_check): the bed class (the server's copy agrees with the page's bedClass in
// studio-3d-land.js, on a table of depths), the points asked about, and the report of a window's answer. The window is a stub that
// answers from the server's own numbers, with a mismatch seeded on purpose; no browser is started. The made-up land (land-fixture.js)
// is in a temp folder; nothing touches a real Anvil or a real land.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { writeLand } = require('./land-fixture');

const REPO = path.join(__dirname, '..');
const studio = (name) => import(path.join(REPO, 'server', 'studio', name));
const S = { asks: [], clients: 1, answer: null };

async function make() {
  const bus = new EventEmitter();
  bus.on('studio.image_op', (op) => {
    S.asks.push(op);
    if (S.answer) S.studio.imageAnswer({ id: op.id, ...S.answer(op) });
  });
  const { createStudio } = await studio('routes.mjs');
  return createStudio({ home: S.home, bus, clients: () => S.clients, mode: () => '3d', lookTimeout: 300 });
}

before(async () => {
  S.home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-window-check-'));
  S.studio = await make();
  writeLand(path.join(S.home, 'studio', 'lands', 'testland'));
  S.land = await studio('land.mjs');
  S.lands = S.land.createLands(path.join(S.home, 'studio', 'lands'));
  S.wc = await studio('window-check.mjs');
  S.water = await studio('land-water.mjs');
  await act('3d_open_land', { name: 'testland' });
  await act('3d_water', { level: 1, on: true });
});

after(() => {
  if (S.studio) S.studio.close();
  fs.rmSync(S.home, { recursive: true, force: true });
});

const act = async (name, input, by = 'PM') => (await S.studio.action(name, input, by));
const check = (input) => act('3d_window_check', input).then((r) => r.result);
const edits = () => S.studio.ws.state.landEdits.testland || S.land.emptyEdits(S.lands.get('testland'));
const land = () => S.water.liveLand(S.lands.get('testland'), structuredClone(edits()));

// The client's copy of bedClass, loaded from the page file the way the page loads it (in a window-less context).
const clientBed = (() => {
  const ctx = { window: { A: {} } };
  vm.runInNewContext(fs.readFileSync(path.join(REPO, 'app', 'renderer', 'studio-3d-land.js'), 'utf8'), ctx);
  return ctx.window.A.studioLand.bedClass;
})();

test('the bed class: the server and the page agree on a table of depths, wet and banks', () => {
  const depths = [-2, -0.9, -0.6, -0.3, 0, 0.1, 0.25, 0.35, 0.45, 0.8, 1.2, 1.4, 1.6, 3];
  for (const d of depths) {
    for (const wet of [false, true]) {
      for (const bank of [0, 0.5, 1]) {
        assert.equal(S.wc.bedClass(d, wet, bank), clientBed(d, wet, bank), `depth ${d}, wet ${wet}, bank ${bank}`);
      }
    }
  }
  assert.equal(S.wc.bedClass(0.2, true), 'sand');
  assert.equal(S.wc.bedClass(0.8, true), 'silt');
  assert.equal(S.wc.bedClass(2, true), 'deepSilt');
  assert.equal(S.wc.bedClass(-0.2, false, 1), 'mud');
  assert.equal(S.wc.bedClass(-2, false, 1), 'dry', 'a bank far above the water is dry');
  assert.equal(S.wc.bedClass(0.5, false, 0), 'dry');
});

test('the points: the default, a point, a line sampled every step, and the caps', () => {
  const l = land();
  const def = S.wc.pointsOf(l, {});
  assert.equal(def.length, 5, 'four corners inside and the centre');
  assert.deepEqual(S.wc.pointsOf(l, { x: 10, z: -4 }), [[10, -4]]);
  assert.deepEqual(S.wc.pointsOf(l, { x: 0, z: 0, x2: 100, z2: 0, step: 20 }).map((p) => p[0]), [0, 20, 40, 60, 80, 100]);
  assert.equal(S.wc.pointsOf(l, { points: [[1, 2]] }).length, 1);
  assert.throws(() => S.wc.pointsOf(l, { points: Array.from({ length: 41 }, () => [0, 0]) }), /up to 40/);
  assert.throws(() => S.wc.pointsOf(l, { x: 0, z: 0, x2: 1000, z2: 0, step: 2 }), /at most 60 samples/);
  assert.throws(() => S.wc.pointsOf(l, { points: [[0, 0]], x: 0, z: 0 }), /not both/);
  assert.throws(() => S.wc.pointsOf(l, { x: 0 }), /A point needs/);
});

// A window's answer built from the server's own numbers (so it agrees), with what a test seeds changed.
function answerFor(points, seed = {}) {
  const l = land();
  const server = S.wc.serverPoints(l, edits(), points);
  const d = S.lands.get('testland').d;
  const samples = server.map((s) => ({ x: s.x, z: s.z, height: s.height, textureHeight: s.height, depth: s.depth, cls: s.cls, wet: s.wet, bank: s.bank, bed: s.bed }));
  const tile = (row, col, over = {}) => ({
    row, col, x0: 0, z0: 0, x1: 100, z1: 100, lod: 0, visible: true, dist: 300, builtAt: '2026-12-12T10:00:00.000Z',
    pairs: 0, min: 0, max: 1, mean: 0.5, nearVertices: 10201, farVertices: 2601, meshHeightMismatch: 0, ...over,
  });
  return {
    rebuildMs: seed.rebuildMs ?? null,
    window: { href: 'http://example.test/', userAgent: 'stub', hidden: false, innerWidth: 800, innerHeight: 600, devicePixelRatio: 1, screen: '1920x1080', slow: true, uptimeMs: 5000, loadedAt: '2026-12-12T09:00:00.000Z' },
    renderer: { gpu: 'stub GPU', vendor: 'stub', version: 'WebGL 2.0', maxTexture: 8192, maxRenderbuffer: 8192, maxVertexTextureUnits: 16, maxTextureUnits: 16, extensions: { EXT_color_buffer_float: true, OES_texture_float_linear: false } },
    land: {
      name: 'testland', groundKeyLength: 0, pairsApplied: seed.pairsApplied ?? 0, n: d.heights.n, step: d.heights.step, origin: { x: d.origin.x, z: d.origin.z },
      sizeM: d.sizeM, water: { level: 1, on: true }, layers: ['terrain', 'water'], changesKeyLength: 2, shapeRuns: 0,
      cells: { field: 10, water: 3 }, coarseAt: 130, builtAt: '2026-12-12T10:00:00.000Z', terrainAt: '2026-12-12T09:59:00.000Z',
      textures: { uHeights: { size: '121x121', format: 1028, type: 1015 }, uWaterCells: { size: '60x60', format: 1023, type: 1009 }, ground: null, art: null },
    },
    tiles: seed.tiles || [
      tile(0, 0, { lod: 1, dist: 50, builtAt: '2026-12-12T09:00:00.000Z' }),
      tile(0, 1), tile(1, 0), tile(1, 1),
    ],
    samples: seed.samples || samples,
  };
}

test('the report: a seeded 1 m height error and a stale far tile are flagged, and the summary counts them', async () => {
  const pts = [[-100, -100], [-20, -90], [50, 50]];
  S.asks.length = 0;
  S.answer = (op) => {
    const a = answerFor(op.args.points);
    a.samples[1] = { ...a.samples[1], height: a.samples[1].height + 1, depth: a.samples[1].depth - 1 };
    return a;
  };
  const text = await check({ points: pts });
  S.answer = null;
  assert.equal(S.asks[0].op, '3d_window_check');
  assert.deepEqual(S.asks[0].args.points, pts);
  assert.equal(S.asks[0].args.rebuild, false);
  assert.match(text, /Tiles \(4, server 4\)/);
  assert.match(text, /r0 c0 .*FLAG: far level but 50\.00 m from the camera; built before the last terrain change/);
  assert.doesNotMatch(text, /r1 c1 .*FLAG/, 'a good tile is not flagged');
  const rows = text.split('\n').filter((l) => /^  -?\d/.test(l));
  assert.equal(rows.length, 3, 'one row per point');
  assert.doesNotMatch(rows[0], /MISMATCH/);
  assert.match(rows[1], /MISMATCH: height/);
  assert.doesNotMatch(rows[2], /MISMATCH/);
  assert.match(text, /Points: 1 MISMATCH of 3\./);
  assert.match(text, /Summary: server has 0 terrain pairs, the window applied 0\. Tiles: window 4, server 4; flagged 1\./);
});

test('the report: a tile whose drawn mesh is off, or whose pairs differ from the server, is flagged', async () => {
  S.answer = () => answerFor([[0, 0]], {
    pairsApplied: 3,
    tiles: [
      { ...answerFor([[0, 0]]).tiles[0], lod: 0, dist: 300, builtAt: '2026-12-12T10:00:00.000Z', meshHeightMismatch: 0.5 },
      { ...answerFor([[0, 0]]).tiles[1], pairs: 3 },
      answerFor([[0, 0]]).tiles[2],
      answerFor([[0, 0]]).tiles[3],
    ],
  });
  const text = await check({ points: [[0, 0]] });
  S.answer = null;
  assert.match(text, /drawn mesh 0\.50 m off its heights/);
  assert.match(text, /pairs 3, server 0/);
  assert.match(text, /applied 3 \(MISMATCH\)/);
  assert.match(text, /flagged 2\./);
});

test('the report: a rebuild is asked for and its time reported; no page gives the window message', async () => {
  S.answer = (op) => ({ ...answerFor(op.args.points, { rebuildMs: 12.5 }), tiles: [] });
  const text = await check({ x: 5, z: 5, rebuild: true, tiles: false });
  S.answer = null;
  assert.equal(S.asks.at(-1).args.rebuild, true);
  assert.equal(S.asks.at(-1).args.tiles, false);
  assert.match(text, /rebuilt first in 12\.5 ms/);
  assert.doesNotMatch(text, /^  r\d/m, 'no tile rows when tiles are left out');
  S.clients = 0;
  await assert.rejects(check({ points: [[0, 0]] }), /No Anvil window is open/);
  S.clients = 1;
});

test('the report: the server\'s pair count is the one the window must have applied', async () => {
  await act('3d_terrain', { action: 'set', amount: -1, area: { x: -30, z: 60, w: 10, h: 10 }, falloff: 0 });
  const pairs = S.water.terrainPairs(edits()).length;
  assert.ok(pairs > 0, 'the edit changed some height points');
  // The edit is at x -30, z 60: height point (45, 90), which is in the tile at row 0, column 0.
  S.answer = () => {
    const a = answerFor([[0, 0]], { pairsApplied: pairs });
    a.tiles[0] = { ...a.tiles[0], lod: 0, dist: 300, builtAt: '2026-12-12T10:00:00.000Z', pairs };
    return a;
  };
  const text = await check({ points: [[0, 0]] });
  S.answer = null;
  assert.match(text, new RegExp(`Summary: server has ${pairs} terrain pairs, the window applied ${pairs}\\.`));
  assert.doesNotMatch(text, /MISMATCH\./);
  assert.match(text, /Points: 0 MISMATCH of 1\./);
  assert.match(text, /r0 c0 .*pairs 36\/36/);
});

test('the window with no land drawn says so', async () => {
  S.answer = () => ({ rebuildMs: null, window: {}, renderer: {}, land: null, tiles: [], samples: [] });
  const text = await check({ points: [[0, 0]] });
  S.answer = null;
  assert.match(text, /shows no land/);
});
