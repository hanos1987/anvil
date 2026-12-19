'use strict';
// Tests for the land probe (land-probe.mjs): 3d_probe as text (a point, a line, a small area, their caps and refusals) and
// 3d_look's data pictures (height, depth, classes), which are drawn here as PNGs with no page asked. The made-up land
// (land-fixture.js) is in a temp folder; nothing touches a real Anvil or a real land, and no browser is started.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { writeLand } = require('./land-fixture');

const REPO = path.join(__dirname, '..');
const studio = (name) => import(path.join(REPO, 'server', 'studio', name));
const S = { asks: [], clients: 1 };

async function make() {
  const bus = new EventEmitter();
  bus.on('studio.image_op', (op) => { S.asks.push(op); });
  const { createStudio } = await studio('routes.mjs');
  return createStudio({ home: S.home, bus, clients: () => S.clients, mode: () => '3d', lookTimeout: 300 });
}

before(async () => {
  S.home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-land-probe-'));
  S.studio = await make();
  S.dir = path.join(S.home, 'studio', 'lands', 'testland');
  writeLand(S.dir);
  S.land = await studio('land.mjs');
  S.lands = S.land.createLands(path.join(S.home, 'studio', 'lands'));
  S.water = await studio('land-water.mjs');
  await act('3d_open_land', { name: 'testland' });
  // The water: a level of 1 m (the plains are at 0 m, so they are under it), with a carved sandbar 0.2 m under it and a channel
  // 2 m under it, both on the plains where the fixture has no other props or shapes.
  await act('3d_water', { level: 1, on: true });
  await act('3d_terrain', { action: 'set', amount: 0.8, area: { x: -90, z: -90, w: 10, h: 10 }, falloff: 0 });
  await act('3d_terrain', { action: 'set', amount: -1, area: { x: -30, z: 60, w: 10, h: 10 }, falloff: 0 });
});

after(() => {
  if (S.studio) S.studio.close();
  fs.rmSync(S.home, { recursive: true, force: true });
});

const act = async (name, input, by = 'PM') => (await S.studio.action(name, input, by));
const probe = (input) => act('3d_probe', input).then((r) => r.result);
const edits = () => S.studio.ws.state.landEdits.testland;
const live = () => S.water.liveLand(S.lands.get('testland'), structuredClone(edits()));

// A PNG's size and its pixels: the picture is written with filter 0 on every row, so a pixel is at a fixed offset.
function decodePng(buf) {
  assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'PNG signature');
  let at = 8;
  let w = 0;
  let h = 0;
  const idat = [];
  while (at < buf.length) {
    const len = buf.readUInt32BE(at);
    const type = buf.subarray(at + 4, at + 8).toString('latin1');
    const body = buf.subarray(at + 8, at + 8 + len);
    assert.equal(buf.readUInt32BE(at + 8 + len), zlib.crc32(buf.subarray(at + 4, at + 8 + len)), `${type} crc`);
    if (type === 'IHDR') {
      w = body.readUInt32BE(0);
      h = body.readUInt32BE(4);
      assert.deepEqual([...body.subarray(8)], [8, 2, 0, 0, 0], '8 bits, RGB');
    }
    if (type === 'IDAT') idat.push(body);
    at += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  assert.equal(raw.length, h * (1 + w * 3), 'every row is there');
  return { w, h, px: (x, y) => [...raw.subarray(y * (1 + w * 3) + 1 + x * 3, y * (1 + w * 3) + 4 + x * 3)] };
}

// Picture pixel of a land point, for a picture of the whole land (centre 0, 0; 240 m across).
const pixelOf = (size, x, z) => {
  const mpp = 240 / size;
  return [Math.floor((x + 120) / mpp), Math.floor((z + 120) / mpp)];
};

test('probe point: the ground, the water and the depth under it, the class, the props and the circles', async () => {
  const wet = await probe({ x: -54, z: 20 });
  assert.match(wet, /Point -54, 20: ground -1\.00 m, water level 1\.00 m \(set\), 2\.00 m under the water\./);
  assert.match(wet, /Ground: water, biome Golden fields\./);
  assert.match(wet, /Props within 2 m: none\./);
  const house = await probe({ x: 10, z: -16 });
  assert.match(house, /Props within 2 m: p0 cottage_thatch at 10, -16\./);
  assert.match(house, /Collision circles within 2 m: c0 prop r 2\.00\./);
  assert.match(await probe({ x: 0, z: 2 }), /road0 \(road, main\)/);
  assert.match(await probe({ x: -85, z: -85 }), /cover0 \(cover, wheat\)/);
  assert.match(await probe({ x: 500, z: 500 }), /off the land/);
});

test('probe point: the sandbar and the channel read as carved', async () => {
  const sand = await probe({ x: -85, z: -85 });
  assert.match(sand, /ground 0\.80 m, water level 1\.00 m \(set\), 0\.20 m under the water\./);
  const channel = await probe({ x: -25, z: 65 });
  assert.match(channel, /ground -1\.00 m, water level 1\.00 m \(set\), 2\.00 m under the water\./);
  // The ground is the live land: what the edits did, not the snapshot's heights.
  const at = S.land.heightAt(live(), -25, 65);
  assert.ok(Math.abs(at + 1) < 0.01);
});

test('probe line: a row per sample, the water as its class, the profile on one line', async () => {
  const text = await probe({ x: -70, z: 20, x2: -40, z2: 20, step: 2 });
  const rows = text.split('\n').filter((l) => /^\s*\d+\.\d m /.test(l));
  assert.equal(rows.length, 16);
  assert.equal(rows.filter((l) => / water$/.test(l)).length, 6);
  assert.match(text, /10\.0 m\s+-60\s+20\s+-1\.00\s+2\.00\s+water/);
  assert.match(text, /16 samples, 2 m apart\./);
  assert.match(text, /Profile, low to high \(-1\.00 to 0\.00 m\): /);
  const profile = text.split('\n').find((l) => l.startsWith('Profile')).split(': ')[1];
  assert.equal(profile.length, 16);
  assert.match(profile, /~/);
});

test('probe line: at most 200 samples, however fine the step', async () => {
  const text = await probe({ x: -120, z: -100, x2: 120, z2: 100, step: 0.5 });
  const rows = text.split('\n').filter((l) => /^\s*\d+\.\d m /.test(l));
  assert.equal(rows.length, 200);
  assert.match(text, /the step is \d+\.\d+ m to keep 200 samples/);
});

test('probe line: a line needs both ends, and not a radius too', async () => {
  await assert.rejects(act('3d_probe', { x: 0, z: 0, x2: 5 }), /needs "x2" and "z2"/);
  await assert.rejects(act('3d_probe', { x: 0, z: 0, x2: 5, z2: 5, radius: 3 }), /not both/);
});

test('probe area: a grid with the letters, and the caps', async () => {
  const text = await probe({ x: -54, z: 20, radius: 6, step: 2 });
  assert.match(text, /7 x 7 samples, 2 m apart/);
  const grid = text.split('\n').filter((l) => l.startsWith('z ')).slice(0, 7);
  assert.equal(grid.length, 7);
  assert.equal((grid[3].match(/-10W/g) || []).length, 6, 'the water columns');
  assert.equal((grid[3].match(/0F/g) || []).length, 1, 'the field column');
  assert.match(text, /Letters: W water, F field\./);
  // Radius 100 is held to 40 m, and the grid to 25 by 25.
  const big = await probe({ x: 0, z: 0, radius: 100, step: 0.5 });
  assert.match(big, /The radius is capped at 40 m\./);
  assert.match(big, /25 x 25 samples/);
  assert.equal(big.split('\n').filter((l) => l.startsWith('z ')).length, 50, 'the heights grid and the depth grid');
  await assert.rejects(act('3d_probe', { x: 0, z: 0, radius: 3, step: 0.1 }), /"step" is 0.5 to 100 meters/);
  await assert.rejects(act('3d_probe', { x: 0, z: 0, radius: 0 }), /"radius" is more than 0/);
  await assert.rejects(act('3d_probe', { z: 0 }), /Missing "x"/);
});

test('3d_look data modes: a PNG of the whole land, drawn with no page asked', async () => {
  const asks = S.asks.length;
  S.clients = 0; // no Anvil window is open
  try {
    for (const mode of ['height', 'depth', 'classes']) {
      const r = await act('3d_look', { mode });
      assert.equal(r.images.length, 1);
      assert.equal(r.images[0].mime, 'image/png');
      const img = decodePng(Buffer.from(r.images[0].data, 'base64'));
      assert.equal(img.w, 512, mode);
      assert.ok(img.h > img.w, `${mode}: the legend is under the map`);
      assert.match(r.result, /view/i);
    }
    const small = await act('3d_look', { mode: 'height', size: 100 });
    assert.equal(decodePng(Buffer.from(small.images[0].data, 'base64')).w, 256, 'the size is held to 256 px');
  } finally {
    S.clients = 1;
  }
  assert.equal(S.asks.length, asks, 'no page was asked');
});

test('3d_look depth: the carved sandbar, the 2 m channel and the plains read as three different colours', async () => {
  S.clients = 0;
  try {
    const r = await act('3d_look', { mode: 'depth', size: 512 });
    const img = decodePng(Buffer.from(r.images[0].data, 'base64'));
    const [sx, sy] = pixelOf(512, -85, -85);
    const [cx, cy] = pixelOf(512, -25, 65);
    const [px, py] = pixelOf(512, -100, 30);
    const sand = img.px(sx, sy);
    const channel = img.px(cx, cy);
    const plain = img.px(px, py);
    assert.ok(sand[0] > sand[2], `sandbar is sand-coloured, ${sand}`);
    assert.ok(plain[2] > plain[0] && channel[2] > channel[0], 'plains and channel are blue');
    assert.ok(channel.reduce((a, b) => a + b) < plain.reduce((a, b) => a + b), 'the 2 m channel is darker than the 1 m plains');
    assert.ok(Math.abs(sand[0] - channel[0]) + Math.abs(sand[2] - channel[2]) > 100, 'sandbar and channel are clearly apart');
    assert.match(r.result, /The deepest ground in view is 2\.00 m under it/);
  } finally {
    S.clients = 1;
  }
});

test('3d_look classes: each cell takes its ground class colour, and a window of a place is framed on it', async () => {
  const r = await act('3d_look', { mode: 'classes', x: -54, z: 20, radius: 30, size: 256 });
  const img = decodePng(Buffer.from(r.images[0].data, 'base64'));
  assert.equal(img.w, 256);
  // The map's centre is the place: the water strip runs down it.
  const centre = img.px(128, 128);
  assert.deepEqual(centre, [40, 110, 190], 'water');
  const field = await act('3d_look', { mode: 'classes', x: 10, z: 40, radius: 4, size: 256 });
  assert.deepEqual(decodePng(Buffer.from(field.images[0].data, 'base64')).px(128, 128), [214, 196, 110], 'field');
  const building = await act('3d_look', { mode: 'classes', x: 23, z: -17, radius: 4, size: 256 });
  assert.deepEqual(decodePng(Buffer.from(building.images[0].data, 'base64')).px(128, 128), [176, 70, 58], 'building');
  assert.match(r.result, /water/);
});

test('3d_look height: the water level is a line, and the picture is framed on a radius', async () => {
  // The fixture's hill (8 m at its top, near 60, -60) is the only ground above the 1 m level, so the line is its edge.
  const r = await act('3d_look', { mode: 'height', x: 60, z: -60, radius: 35, size: 256 });
  const img = decodePng(Buffer.from(r.images[0].data, 'base64'));
  assert.equal(img.w, 256);
  assert.match(r.result, /water level \(set, 1\.00 m\) in magenta/);
  // Magenta on the map: the edge of the hill where it crosses the level.
  let magenta = 0;
  for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) if (img.px(x, y).join() === '255,0,255') magenta++;
  assert.ok(magenta > 20, `magenta pixels: ${magenta}`);
});

test('the probe and the data views read the live edits: a sandbar lowered by a new edit is a different depth', async () => {
  // Through the probe: the carve is part of the land's edits, so a second 3d_terrain on the same spot changes the answer.
  await act('3d_terrain', { action: 'set', amount: 0.2, area: { x: -90, z: -90, w: 10, h: 10 }, falloff: 0 });
  assert.match(await probe({ x: -85, z: -85 }), /ground 0\.20 m, water level 1\.00 m \(set\), 0\.80 m under the water\./);
  await act('3d_terrain', { action: 'set', amount: 0.8, area: { x: -90, z: -90, w: 10, h: 10 }, falloff: 0 });
  assert.match(await probe({ x: -85, z: -85 }), /0\.20 m under the water/);
});

test('probe does not change the patch or the undo history', async () => {
  const was = JSON.stringify(edits());
  const labels = S.studio.ws.history.length;
  await probe({ x: -54, z: 20, radius: 6, step: 2 });
  await probe({ x: -70, z: 20, x2: -40, z2: 20 });
  await act('3d_look', { mode: 'depth' });
  assert.equal(JSON.stringify(edits()), was);
  assert.equal(S.studio.ws.history.length, labels);
});

test('3d_look: an unknown mode is refused, and a data mode needs an open land', async () => {
  await assert.rejects(act('3d_look', { mode: 'heat' }), /must be one of: normal, height, depth, classes/);
  await act('3d_close_land', {});
  await assert.rejects(act('3d_look', { mode: 'height' }), /No land is open/);
  await act('3d_open_land', { name: 'testland' });
  assert.match((await act('3d_look', { mode: 'depth' })).result, /Depth view/);
});
