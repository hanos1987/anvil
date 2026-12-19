'use strict';
// Tests for 3d_land_art (server/studio/land-art.mjs): the open land's painted map from a jpg or png (a media pane upload or a
// file path), its place on the ground, opacity, clear, undo and redo, edits.json, and the refusals. A made-up land
// (land-fixture.js) in temp folders; nothing touches a real Anvil, the game or a real account, and no browser is started.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeLand, png } = require('./land-fixture');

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
  S.home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-studio-art-'));
  S.studio = await make();
  S.dir = path.join(S.home, 'studio', 'lands', 'testland');
  writeLand(S.dir);
  S.assets = path.join(S.home, 'studio', 'assets');
  await S.studio.action('3d_open_land', { name: 'testland' }, 'PM');
});

after(() => {
  if (S.studio) S.studio.close();
  fs.rmSync(S.home, { recursive: true, force: true });
});

const act = async (name, input, by = 'PM') => (await S.studio.action(name, input, by)).result;
const patch = () => JSON.parse(fs.readFileSync(path.join(S.dir, 'edits.json'), 'utf8'));
const land = () => S.studio.publicState().land;
const labels = () => S.studio.ws.history.map((h) => h.label);
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };

// A jpg with only its headers: enough to read its size, not to show it.
function jpeg(w, h) {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]),
    Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x01, 0x01, 0x11, 0x00]),
    Buffer.from([0xff, 0xd9]),
  ]);
}

// A png with only its first chunk: enough to read its size.
function pngHeader(w, h) {
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), u32(13), Buffer.from('IHDR'), u32(w), u32(h), Buffer.from([8, 2, 0, 0, 0]), Buffer.alloc(4)]);
}

test('a jpg from a file path: its size is read, a copy goes into the land folder, the game map stays as it was', async () => {
  const mapBefore = fs.readFileSync(path.join(S.dir, 'map.png'));
  const jpgPath = path.join(S.home, 'mine.jpg');
  fs.writeFileSync(jpgPath, jpeg(32, 16));
  assert.match(await act('3d_land_art', { path: jpgPath }), /The painted map is now your picture art\.[0-9a-f]{8}\.jpg \(32x16 px\), 240 m by 240 m\. The art layer is off/);
  const a = land().art;
  assert.match(a.file, /^art\.[0-9a-f]{8}\.jpg$/);
  assert.deepEqual([a.width, a.height], [32, 16]);
  assert.deepEqual([a.x0, a.z0], [-120, -120], 'the same place on the ground');
  assert.deepEqual(a.metresPerPixel, { x: 7.5, z: 15 }, 'the same 240 m, over the new pixels');
  assert.equal(a.opacity, null, 'no opacity set: the layer shows at its own');
  assert.ok(fs.readFileSync(path.join(S.dir, a.file)).equals(fs.readFileSync(jpgPath)), 'a copy in the land folder');
  assert.ok(fs.readFileSync(path.join(S.dir, 'map.png')).equals(mapBefore), 'the game map is untouched');
  const ops = patch().ops.filter((o) => o.op === 'art');
  assert.equal(ops.length, 1);
  assert.equal(ops[0].file, a.file);
  assert.equal(labels().at(-1), 'Set the painted map to mine.jpg');
  assert.match(await act('3d_layers', { layer: 'art', on: true }), /art is shown/);
  assert.match(await act('3d_land_art', { path: jpgPath }), /The painted map is now your picture art\.[0-9a-f]{8}\.jpg \(32x16 px\), 240 m by 240 m\.$/, 'the same picture again, the layer on: no note about it');
});

test('a picture from the media pane by asset_id: a link on the web is refused, a link out of the folder is refused, the route serves the picture', async () => {
  const wall = png(40, 20, (x, y) => [x * 6, y * 12, 90]);
  await S.studio.upload('wall.png', wall, 'you');
  const id = S.studio.ws.state.assets.at(-1).id;
  assert.match(await act('3d_land_art', { asset_id: id }), /\(40x20 px\)/);
  assert.match(land().art.file, /^art\.[0-9a-f]{8}\.png$/);
  assert.deepEqual([land().art.width, land().art.height], [40, 20]);
  assert.equal(labels().at(-1), 'Set the painted map to wall.png');
  const served = S.studio.landArt('testland');
  assert.equal(served.type, 'image/png');
  assert.equal(served.data, 'data:image/png;base64,' + wall.toString('base64'), 'the page gets the picture that is on now');

  await act('asset_add_url', { url: 'https://example.com/a.png', type: 'image' }, 'you');
  const link = S.studio.ws.state.assets.at(-1).id;
  await assert.rejects(S.studio.action('3d_land_art', { asset_id: link }, 'PM'), /doesn't download/);

  // An upload whose file is now a link to a file outside the media pane.
  const outside = path.join(S.home, 'outside.png');
  fs.writeFileSync(outside, wall);
  const file = path.join(S.assets, decodeURIComponent(S.studio.ws.state.assets.find((x) => x.id === id).url.slice(7)));
  fs.rmSync(file);
  fs.symlinkSync(outside, file);
  await assert.rejects(S.studio.action('3d_land_art', { asset_id: id }, 'PM'), /not in the media pane/);
});

test('opacity alone, what the land says, and clear puts the game map back', async () => {
  const before = land().art.file;
  assert.match(await act('3d_land_art', { opacity: 0.4 }), /The painted map is now your picture art\.[0-9a-f]{8}\.png/);
  assert.equal(land().art.opacity, 0.4);
  assert.equal(land().art.file, before, 'the picture stays');
  assert.equal(labels().at(-1), "Set the painted map's opacity to 0.4");
  assert.match(await act('3d_land_get', { x: 0, z: 0 }), /^Painted map: your picture art\.[0-9a-f]{8}\.png \(40x20 px\), 240 m by 240 m, opacity 0\.4\./);
  assert.match(S.studio.ws.stateText('3d'), /Painted map: your picture/);

  assert.match(await act('3d_land_art', { clear: true }), /The painted map is the game's own again\./);
  assert.equal(land().art.file, 'map.png');
  assert.equal(land().art.opacity, null);
  assert.equal(patch().ops.some((o) => o.op === 'art'), false, 'the patch has no picture any more');
  assert.match(await act('3d_land_get', { x: 0, z: 0 }), /^Painted map: the game's map\.png/);
});

test('the refusals: a bad file, a folder, a relative path, two sources, nothing to do, clear with more, a bad opacity; nothing is left behind', async () => {
  const steps = S.studio.ws.history.length;
  const files = fs.readdirSync(S.dir).sort();
  const text = path.join(S.home, 'notes.jpg');
  fs.writeFileSync(text, 'hello');
  const huge = path.join(S.home, 'huge.png');
  fs.writeFileSync(huge, pngHeader(100000, 100000));
  const cases = [
    [{ path: 'relative.jpg' }, /full path/],
    [{ path: path.join(S.home, 'nope.jpg') }, /No picture is there/],
    [{ path: text }, /Only a jpg or a png/],
    [{ path: huge }, /pixels/],
    [{ path: S.home }, /not a picture file/],
    [{ path: text, asset_id: 'a1' }, /one of the two/],
    [{}, /Pass path or asset_id/],
    [{ clear: true, opacity: 0.5 }, /clear works alone/],
    [{ opacity: 2 }, /from 0 to 1/],
  ];
  for (const [input, want] of cases) await assert.rejects(S.studio.action('3d_land_art', input, 'PM'), want, JSON.stringify(input));
  assert.equal(S.studio.ws.history.length, steps, 'a refused change is no history step');
  assert.deepEqual(fs.readdirSync(S.dir).sort(), files, 'no copy was written');
});

test('undo and redo put the old picture and its opacity back exactly', async () => {
  // The upload is a history step of its own, so it comes before the steps this test undoes.
  const b = png(40, 20, (x, y) => [y * 10, x * 5, 200]);
  await S.studio.upload('b.png', b, 'you');
  const bId = S.studio.ws.state.assets.at(-1).id;
  await act('3d_land_art', { clear: true });
  const a = path.join(S.home, 'a.jpg');
  fs.writeFileSync(a, jpeg(32, 16));
  await act('3d_land_art', { path: a });
  const fileA = land().art.file;
  await act('3d_land_art', { opacity: 0.3 });
  await act('3d_land_art', { asset_id: bId });
  const fileB = land().art.file;
  assert.equal(land().art.opacity, 0.3, 'a new picture keeps the opacity the last one had');

  const shown = () => ({ file: land().art.file, width: land().art.width, opacity: land().art.opacity });
  await act('undo', {});
  assert.deepEqual(shown(), { file: fileA, width: 32, opacity: 0.3 });
  await act('undo', {});
  assert.deepEqual(shown(), { file: fileA, width: 32, opacity: null });
  await act('undo', {});
  assert.equal(land().art.file, 'map.png', 'the game map is back');
  await act('redo', {});
  assert.deepEqual(shown(), { file: fileA, width: 32, opacity: null });
  await act('redo', {});
  assert.deepEqual(shown(), { file: fileA, width: 32, opacity: 0.3 });
  await act('redo', {});
  assert.deepEqual(shown(), { file: fileB, width: 40, opacity: 0.3 });
  assert.match(await act('3d_land_get', { x: 0, z: 0 }), /^Painted map: your picture art/);
});

test('edits.json: the picture comes back from the patch; an art op that does not check is kept aside', async () => {
  const { createLands, editsFromOps } = await studio('land.mjs');
  const { artNow } = await studio('land-art.mjs');
  const lands = createLands(path.join(S.home, 'studio', 'lands'));
  const l = lands.get('testland');
  const edits = editsFromOps(l, patch().ops);
  assert.deepEqual(artNow(l, edits), land().art);
  const bad = editsFromOps(l, [{ op: 'art', file: '../x.jpg', x0: -120, z0: -120, spanX: 240, spanZ: 240, widthPx: 8, heightPx: 8 }]);
  assert.equal(bad.art, undefined);
  assert.equal(bad.unmatched.length, 1);
});
