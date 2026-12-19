'use strict';
process.env.ANVIL_OWNER_NAME = 'Sam'; // the owner's name in the text the server shows
// Tests for 3D mode's server side (M4): the scene model (scene.mjs: bounds, the checks on what comes in, model files), the
// 3d_* commands on the workspace (named steps, undo and redo), the look asked of an open page (first answer wins, clear errors),
// the model data route's checks and the PM's tool list and view note. Everything runs in temp folders; nothing touches a real
// Anvil, and no browser is started (test/e2e/studio-3d.test.js does that).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.join(__dirname, '..');
const studio = (name) => import(path.join(REPO, 'server', 'studio', name));
const S = { asks: [], clients: 1 };

// A .glb that is only its JSON chunk (enough for the server's check).
function glb(...jsons) {
  const chunks = jsons.map((json) => {
    let text = JSON.stringify(json);
    while (Buffer.byteLength(text) % 4) text += ' ';
    const head = Buffer.alloc(8);
    head.writeUInt32LE(Buffer.byteLength(text), 0);
    head.write('JSON', 4, 'latin1');
    return Buffer.concat([head, Buffer.from(text)]);
  });
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(12);
  head.write('glTF', 0, 'latin1');
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + body.length, 8);
  return Buffer.concat([head, body]);
}
const PICTURE = 'data:image/jpeg;base64,' + Buffer.from('a picture').toString('base64');

before(async () => {
  S.home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-studio-3d-'));
  S.bus = new EventEmitter();
  S.bus.on('studio.image_op', (op) => { S.asks.push(op); if (S.onAsk) S.onAsk(op); });
  const { createStudio } = await studio('routes.mjs');
  S.studio = createStudio({ home: S.home, bus: S.bus, clients: () => S.clients, mode: () => S.mode || null, lookTimeout: 300 });
});

after(() => {
  if (S.studio) S.studio.close();
  fs.rmSync(S.home, { recursive: true, force: true });
});

const act = async (name, input, by = 'PM') => (await S.studio.action(name, input, by)).result;
const scene = () => S.studio.ws.state.scene;
const labels = () => S.studio.ws.history.map((h) => `${h.label} (${h.by})`);

test('scene: bounds follow position, rotation and scale; a model has none until the size measured for it is known', async () => {
  const s = await studio('scene.mjs');
  const sc = s.freshScene();
  const box = s.makeObject(sc, { kind: 'box', scale: [4, 2, 1] });
  assert.equal(box.id, 'o1');
  assert.deepEqual(box.position, [0, 1, 0], 'it rests on the ground');
  assert.deepEqual(s.bounds(box).size, [4, 2, 1]);
  assert.deepEqual(s.bounds({ ...box, rotation: [0, 90, 0] }).size, [1, 2, 4]);
  const model = s.makeObject(sc, { kind: 'model', asset_id: 'a1' });
  assert.equal(s.bounds(model, {}), null);
  assert.deepEqual(s.bounds(model, { o2: { size: [1, 2, 3], center: [0, 1, 0], asset_id: 'a1' } }).size, [1, 2, 3]);
  assert.equal(s.bounds(model, { o2: { size: [1, 2, 3], center: [0, 1, 0], asset_id: 'a9' } }), null, 'measured for another model');
  assert.match(s.sceneText({ ...sc, objects: [box] }, {}, 'o1'), /1 objects .*Selected: o1\n\[o1\] box "box o1" pos 0,1,0/);
  assert.match(s.sceneText(s.freshScene(), {}, null), /Scene is empty/);
});

test('scene: only finite, bounded numbers, hex colors and one-line names come in, and there is a cap on objects', async () => {
  const s = await studio('scene.mjs');
  assert.deepEqual(s.cleanFields({ position: [1, 2, 3], color: '#ABC', name: '  north\nwall  ' }), { name: 'north wall', position: [1, 2, 3], color: '#abc' });
  for (const bad of [
    { position: [1, 2] }, { position: [1, 2, Infinity] }, { position: [1, 2, NaN] }, { position: [1, 2, '3'] }, { position: [1e9, 0, 0] },
    { rotation: [0, 1e9, 0] }, { scale: [1, 0, 1] }, { scale: [1, -1, 1] }, { scale: [1, 1e6, 1] },
    { color: 'red' }, { color: '#12' }, { color: '#gggggg' }, { color: 'url(x)' },
  ]) assert.throws(() => s.cleanFields(bad), Error, JSON.stringify(bad));
  assert.equal(s.cleanName('x'.repeat(500)).length, s.MAX_NAME);
  assert.throws(() => s.needRoom({ objects: new Array(s.MAX_OBJECTS) }), /at most 500/);
});

test('scene: a model file must be a glTF that carries everything inside it', async () => {
  const s = await studio('scene.mjs');
  const asset = { version: '2.0' };
  assert.doesNotThrow(() => s.checkModel(glb({ asset, buffers: [{ byteLength: 4 }] })));
  assert.doesNotThrow(() => s.checkModel(Buffer.from(JSON.stringify({ asset, images: [{ uri: 'data:image/png;base64,AAAA' }] }))));
  for (const json of [{ asset, buffers: [{ uri: 'mesh.bin' }] }, { asset, images: [{ uri: 'https://example.com/x.png' }] }, { asset, images: [{ uri: '../../x.png' }] }, { asset, buffers: [{ uri: 5 }] }]) {
    assert.throws(() => s.checkModel(Buffer.from(JSON.stringify(json))), /points at other files/, JSON.stringify(json));
    assert.throws(() => s.checkModel(glb(json)), /points at other files/);
  }
  // GLTFLoader takes the last JSON chunk, so every one is checked.
  assert.throws(() => s.checkModel(glb({ asset }, { asset, buffers: [{ uri: 'mesh.bin' }] })), /points at other files/);
  for (const bad of [Buffer.from('not json'), Buffer.from('{}'), Buffer.from('glTF'), glb({ asset }).subarray(0, 24)]) {
    assert.throws(() => s.checkModel(bad), /isn't a glTF model/);
  }
});

test('commands: every change of the scene is a readably named step by who made it, and undo and redo take it back', async () => {
  assert.match(await act('3d_add', { kind: 'box', name: 'north wall', scale: [4, 3, 0.2], color: '#AA0000' }), /Added \[o1\] box "north wall" pos 0,1.5,0/);
  await act('3d_add', { kind: 'sphere' }, 'you');
  await act('3d_update', { id: 'o1', position: [1, 1.5, -2] });
  await act('3d_update', { id: 'o1', rotation: [0, 90, 0] }, 'you');
  await act('3d_update', { id: 'o1', scale: [5, 3, 0.2] });
  await act('3d_update', { id: 'o1', color: '#00ff00' });
  await act('3d_update', { id: 'o1', name: 'south wall' });
  await act('3d_update', { id: 'o1', position: [0, 0, 0], color: '#000000' });
  assert.match(await act('3d_update', { id: 'o1', position: [0, 0, 0] }), /Nothing changed/);
  await act('3d_duplicate', { id: 'o1' });
  await act('3d_select', { id: 'o2' }, 'you');
  await act('3d_remove', { id: 'o2' });
  await act('3d_background', { color: '#101010' });
  assert.deepEqual(labels(), [
    'Add box "north wall" (PM)', 'Add sphere o2 (you)', 'Move o1 "north wall" (PM)', 'Rotate o1 "north wall" (you)',
    'Scale o1 "north wall" (PM)', 'Recolor o1 "north wall" (PM)', 'Rename o1 "north wall" to "south wall" (PM)',
    'Edit o1 "south wall" (position, color) (PM)', 'Duplicate o1 "south wall" (PM)', 'Remove o2 "sphere o2" (PM)', 'Set 3D background #101010 (PM)',
  ]);
  assert.equal(scene().objects.length, 2);
  assert.deepEqual(scene().objects[1].position, [1.5, 0, 0]);
  assert.equal(scene().objects[1].name, 'south wall copy');
  assert.equal(S.studio.ws.state.selected3d, null, 'removing the selected object clears the selection');
  assert.match(await act('undo', {}), /Set 3D background/);
  assert.match(await act('undo', {}), /Remove o2/);
  assert.equal(scene().objects.length, 3);
  assert.equal(scene().background, '#1b1d22');
  assert.match(await act('redo', {}), /Remove o2/);
  assert.equal(scene().objects.length, 2);
  assert.match(await act('3d_get', {}), /2 objects[\s\S]*south wall[\s\S]*Background: #1b1d22/);
  const state = S.studio.publicState();
  assert.equal(state.scene.objects.length, 2);
  assert.deepEqual(state.tools3d, ['select', 'move', 'rotate', 'scale', 'box_select']);
  assert.equal(state.tool3d, 'select');
});

test('commands: what is not there or not valid is refused and changes nothing', async () => {
  const before = JSON.stringify(S.studio.ws.state.scene);
  const steps = S.studio.ws.history.length;
  for (const [name, input] of [
    ['3d_add', { kind: 'pyramid' }], ['3d_add', { kind: 'model' }], ['3d_add', { kind: 'box', position: [1, 2] }],
    ['3d_add', { kind: 'box', position: [1, 2, 1e999] }], ['3d_add', { kind: 'box', color: 'blue' }],
    ['3d_update', { id: 'o99', position: [0, 0, 0] }], ['3d_update', { id: 'o1' }], ['3d_update', { id: 'o1', scale: [0, 1, 1] }],
    ['3d_remove', { id: 'o99' }], ['3d_duplicate', { id: 'o99' }], ['3d_duplicate', { id: 'o1', offset: [1e9, 0, 0] }],
    ['3d_select', { id: 'o99' }], ['3d_background', { color: 'x' }], ['3d_add_model', { asset_id: 'a99' }],
    ['3d_look', { target: 'o99' }], ['3d_look', { views: ['below'] }],
  ]) await assert.rejects(S.studio.action(name, input, 'PM'), Error, `${name} ${JSON.stringify(input)}`);
  assert.equal(JSON.stringify(S.studio.ws.state.scene), before);
  assert.equal(S.studio.ws.history.length, steps);
  assert.equal(S.asks.length, 0, 'a refused look asks no page');
});

test('commands: the cap on the number of objects holds for add and duplicate', async () => {
  const kept = scene().objects;
  scene().objects = Array.from({ length: 500 }, (_, i) => ({ ...kept[0], id: `o${i + 100}` }));
  await assert.rejects(S.studio.action('3d_add', { kind: 'box' }, 'PM'), /at most 500/);
  await assert.rejects(S.studio.action('3d_duplicate', { id: 'o100' }, 'PM'), /at most 500/);
  scene().objects = kept;
});

test('commands: a model is added from a self-contained upload only; its size is reported by the page alone', async () => {
  const good = glb({ asset: { version: '2.0' } });
  await S.studio.upload('tree.glb', good, 'you');
  await S.studio.upload('outside.gltf', Buffer.from(JSON.stringify({ asset: { version: '2.0' }, buffers: [{ uri: 'a.bin' }] })), 'you');
  await S.studio.upload('photo.png', Buffer.from('x'), 'you');
  await act('asset_add_url', { url: 'https://example.com/chair.glb', type: 'model' });
  const [tree, outside, photo, link] = S.studio.ws.state.assets.map((a) => a.id);
  await assert.rejects(S.studio.action('3d_add_model', { asset_id: outside }, 'PM'), /points at other files/);
  await assert.rejects(S.studio.action('3d_add_model', { asset_id: photo }, 'PM'), /isn't a .glb or .gltf/);
  await assert.rejects(S.studio.action('3d_add_model', { asset_id: link }, 'PM'), /doesn't download/);
  assert.match(await act('3d_add_model', { asset_id: tree, position: [2, 0, 2] }), /Added (o\d+)\./);
  const o = scene().objects.at(-1);
  assert.equal(o.kind, 'model');
  assert.equal(o.name, 'tree.glb');
  assert.equal(labels().at(-1), 'Add model "tree.glb" (PM)');
  assert.match(await act('3d_get', {}), /bounds not measured yet/);
  const report = { id: o.id, asset_id: tree, size: [1, 2, 1], center: [0, 1, 0], v: 2 };
  await assert.rejects(S.studio.action('3d_report_bounds', report, 'PM'), /Only the 3D viewport/);
  await assert.rejects(S.studio.action('3d_report_bounds', { ...report, asset_id: 'a99' }, 'you'), /isn't that model/);
  await assert.rejects(S.studio.action('3d_report_bounds', { ...report, size: [1, -1, 1] }, 'you'), /size/);
  const steps = S.studio.ws.history.length;
  await act('3d_report_bounds', report, 'you');
  assert.equal(S.studio.ws.history.length, steps, 'a measurement is no history step');
  assert.match(await act('3d_get', {}), /size 1x2x1/);
  // The data route: the same checks.
  const file = (id) => decodeURIComponent(S.studio.ws.state.assets.find((a) => a.id === id).url.slice(7));
  const data = S.studio.modelData(file(tree));
  assert.equal(data.type, 'model/gltf-binary');
  assert.equal(data.data, 'data:model/gltf-binary;base64,' + good.toString('base64'));
  assert.throws(() => S.studio.modelData(file(outside)), (e) => e.status === 400 && /other files/.test(e.message));
  for (const name of [file(photo), '../workspace.json', '.hidden.glb', 'a/b.glb', 'none.glb']) {
    assert.throws(() => S.studio.modelData(name), (e) => e.status === 404, name);
  }
});

test('look: an open page is asked with the scene, its pictures reach the PM, and the first answer wins', async () => {
  S.asks.length = 0;
  S.onAsk = (op) => {
    assert.equal(S.studio.imageAnswer({ id: op.id, images: [{ label: 'front', data: PICTURE }], info: 'camera at 0,1,5' }).ok, true);
    assert.throws(() => S.studio.imageAnswer({ id: op.id, images: [] }), (e) => e.status === 404, 'a later answer is ignored');
  };
  const r = await S.studio.action('3d_look', { views: ['front'], size: 4000, padding: 9, target: 'o1' }, 'PM');
  S.onAsk = null;
  assert.equal(S.asks.length, 1);
  assert.equal(S.asks[0].op, '3d_look');
  assert.equal(S.asks[0].args.size, 1024);
  assert.equal(S.asks[0].args.padding, 4);
  assert.equal(S.asks[0].args.target, 'o1');
  assert.ok(S.asks[0].args.scene.objects.length >= 2);
  assert.ok(S.asks[0].args.assets.every((a) => a.type === 'model'));
  assert.equal(r.images.length, 1);
  assert.equal(r.images[0].mime, 'image/jpeg');
  assert.equal(Buffer.from(r.images[0].data, 'base64').toString(), 'a picture');
  assert.match(r.result, /1 view at 1024x1024: front\.\ncamera at 0,1,5/);
});

test('look: no window, no answer in time, a page that fails and a picture over the cap each say so', async () => {
  S.clients = 0;
  await assert.rejects(S.studio.action('3d_look', {}, 'PM'), /No Anvil window is open.*3d_get/);
  S.clients = 1;
  await assert.rejects(S.studio.action('3d_look', {}, 'PM'), /sent a picture in time/);
  S.onAsk = (op) => S.studio.imageAnswer({ id: op.id, error: 'WebGL is off here.' });
  await assert.rejects(S.studio.action('3d_look', {}, 'PM'), /WebGL is off here/);
  S.onAsk = (op) => S.studio.imageAnswer({ id: op.id, images: [{ label: 'big', data: 'data:image/png;base64,' + Buffer.alloc(1.6 * 1024 * 1024).toString('base64') }] });
  await assert.rejects(S.studio.action('3d_look', {}, 'PM'), /too big/);
  S.onAsk = (op) => S.studio.imageAnswer({ id: op.id, images: [] });
  await assert.rejects(S.studio.action('3d_look', {}, 'PM'), /no picture/);
  S.onAsk = null;
});

test('tools and notes: the PM gets the studio_3d_ tools, the 3D cursor tools are apart, and the view note says what is selected', async () => {
  const { z } = require('zod');
  const { studioTools } = await studio('catalog.mjs');
  const names = studioTools(z).map((t) => t.name).filter((n) => n.startsWith('studio_3d_'));
  assert.deepEqual(names, ['get', 'select', 'select_many', 'add', 'add_model', 'update', 'duplicate', 'remove', 'bulk', 'background', 'look', 'window_check', 'replace', 'collider', 'land_art', 'shape', 'markers', 'marker_edit', 'open_land', 'close_land', 'layers', 'water', 'terrain', 'land_get', 'probe', 'goto'].map((n) => `studio_3d_${n}`));
  assert.ok(!studioTools(z).some((t) => /report/.test(t.name)));
  assert.ok(names.every((n) => /^[a-zA-Z0-9_-]{1,64}$/.test(n)), 'a digit after studio_ is a valid tool name');
  // set_tool follows the owner's mode, or the mode it is told.
  S.mode = '3d';
  await act('set_tool', { tool: 'move' }, 'you');
  assert.equal(S.studio.ws.state.tool3d, 'move');
  assert.equal(S.studio.ws.state.tool, 'select', "Web mode's tool is its own");
  await assert.rejects(S.studio.action('set_tool', { tool: 'brush' }, 'you'), /isn't in 3d mode/);
  S.mode = null;
  await act('set_tool', { tool: 'rotate', mode: '3d' }, 'you');
  assert.equal(S.studio.ws.state.tool3d, 'rotate');
  S.mode = '3d';
  await act('3d_select', { id: 'o1' }, 'you');
  const text = await act('get_state', {});
  assert.match(text, /3D scene \(call 3d_get/);
  assert.match(text, /\[o1\] box/);
  assert.match(text, /selected o1 \(3D cursor tool: rotate\)/);
  S.mode = null;
  assert.doesNotMatch(await act('get_state', {}), /\[o1\] box/);
  const { viewNote } = require('../server/pm.js');
  const point = (id) => (id === 'o3' ? 'o3 north wall, box, 0 1 0, layer scene' : '');
  assert.equal(viewNote({ kind: 'studio', mode: '3d', selected: "o3 'north wall'" }, null, point), '[Sam is in 3D mode, pointing at o3 north wall, box, 0 1 0, layer scene]');
  assert.equal(viewNote({ kind: 'studio', mode: '3d' }), '[Sam is in 3D mode]');
});

test('the scene is kept across a restart, and an older workspace without one gets an empty scene', async () => {
  const { Workspace } = await studio('workspace.mjs');
  S.studio.ws.saveNow();
  const again = new Workspace(path.join(S.home, 'studio'));
  assert.deepEqual(again.state.scene, S.studio.ws.state.scene);
  const old = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-studio-old-'));
  fs.writeFileSync(path.join(old, 'workspace.json'), JSON.stringify({ state: { web: again.state.web, assets: [], flow: again.state.flow }, history: [] }));
  const upgraded = new Workspace(old);
  assert.deepEqual(upgraded.state.scene.objects, []);
  assert.equal(upgraded.state.tool3d, 'select');
  fs.rmSync(old, { recursive: true, force: true });
});
