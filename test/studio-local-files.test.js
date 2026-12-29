'use strict';
// Tests for copying files from this computer into Studio (server/studio/local-files.mjs): the asset_add_file command, the path
// option of 3d_add_model, and the model data route's cap for a model copied this way. The allowed folder is a temp folder
// (standing in for /opt), so nothing real is read; no browser or real Anvil is started.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const studio = (name) => import('../server/studio/' + name);
const S = {};
const MB = 1024 * 1024;

// A .glb with one JSON chunk, and an optional BIN chunk of binBytes zeros (the server reads the JSON chunks only).
function glb(json, binBytes = 0) {
  let text = JSON.stringify(json);
  while (Buffer.byteLength(text) % 4) text += ' ';
  const jsonHead = Buffer.alloc(8);
  jsonHead.writeUInt32LE(Buffer.byteLength(text), 0);
  jsonHead.write('JSON', 4, 'latin1');
  const parts = [jsonHead, Buffer.from(text)];
  if (binBytes) {
    const binHead = Buffer.alloc(8);
    binHead.writeUInt32LE(binBytes, 0);
    binHead.write('BIN\0', 4, 'latin1');
    parts.push(binHead, Buffer.alloc(binBytes));
  }
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(12);
  head.write('glTF', 0, 'latin1');
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + body.length, 8);
  return Buffer.concat([head, body]);
}
const GOOD = glb({ asset: { version: '2.0' } });
const withHead = (head, size = 64) => Buffer.concat([Buffer.from(head, 'latin1'), Buffer.alloc(Math.max(0, size - head.length))]);

before(async () => {
  S.tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-local-files-')));
  S.root = path.join(S.tmp, 'allowed');
  S.outside = path.join(S.tmp, 'elsewhere');
  fs.mkdirSync(S.root);
  fs.mkdirSync(S.outside);
  S.bus = new EventEmitter();
  const { createStudio } = await studio('routes.mjs');
  S.studio = createStudio({ home: path.join(S.tmp, 'home'), bus: S.bus, clients: () => 1, lookTimeout: 300, iterationRoots: [S.root] });
});

after(() => {
  if (S.studio) S.studio.close();
  fs.rmSync(S.tmp, { recursive: true, force: true });
});

const act = async (name, input, by = 'PM') => (await S.studio.action(name, input, by)).result;
const assets = () => S.studio.ws.state.assets;
const lastAsset = () => assets().at(-1);
const assetsDir = () => path.join(S.tmp, 'home', 'studio', 'assets');
const copies = () => fs.readdirSync(assetsDir()).length;
const put = (rel, bytes, dir = S.root) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
};

test('asset_add_file: a .glb is copied into the assets folder under an upload-style name that keeps .glb, and listed as a model', async () => {
  const src = put('models/hero-sael.glb', GOOD);
  assert.equal(await act('asset_add_file', { path: src }), 'Added a1 as "hero-sael.glb" (model).');
  const a = lastAsset();
  assert.equal(a.type, 'model');
  assert.equal(a.name, 'hero-sael.glb');
  assert.match(a.url, /^assets\/[0-9a-z]+[0-9a-f]{4}-hero-sael\.glb$/);
  const copy = path.join(assetsDir(), decodeURIComponent(a.url.slice(7)));
  assert.deepEqual(fs.readFileSync(copy), GOOD, 'the copy holds the same bytes');
  assert.deepEqual(fs.readFileSync(src), GOOD, 'the source is left as it was');
  assert.match(await act('asset_list', {}), /a1 model "hero-sael\.glb"/);
});

test('asset_add_file: the kind comes from the extension, a given type must agree, and a name sets the label', async () => {
  const files = {
    'pic.png': withHead('\x89PNG\r\n\x1a\n'),
    'pic.jpg': withHead('\xff\xd8\xff\xe0'),
    'anim.gif': withHead('GIF89a'),
    'pic.webp': withHead('RIFF\0\0\0\0WEBP'),
    'song.mp3': withHead('ID3'),
    'sound.wav': withHead('RIFF\0\0\0\0WAVEfmt '),
    'tune.ogg': withHead('OggS'),
    'clip.mp4': withHead('\0\0\0\x18ftypmp42'),
    'clip.mov': withHead('\0\0\0\x14ftypqt  '),
    'clip.webm': withHead('\x1a\x45\xdf\xa3'),
    'voice.m4a': withHead('\0\0\0\x20ftypM4A '),
  };
  const kinds = { png: 'image', jpg: 'image', gif: 'image', webp: 'image', mp3: 'audio', wav: 'audio', ogg: 'audio', m4a: 'audio', mp4: 'video', mov: 'video', webm: 'video' };
  for (const [name, bytes] of Object.entries(files)) {
    const kind = kinds[path.extname(name).slice(1)];
    assert.match(await act('asset_add_file', { path: put(`kinds/${name}`, bytes) }), new RegExp(`\\(${kind}\\)\\.$`), name);
    assert.equal(lastAsset().type, kind, name);
  }
  assert.equal(await act('asset_add_file', { path: put('kinds/named.png', files['pic.png']), name: 'Hero portrait' }), 'Added a13 as "Hero portrait" (image).');
  assert.equal(lastAsset().name, 'Hero portrait');
  await assert.rejects(act('asset_add_file', { path: put('kinds/pic2.png', files['pic.png']), type: 'video' }), /The file's kind is image, not video\./);
  await assert.rejects(act('asset_add_file', { path: put('kinds/hero.glb', GOOD), name: 'hero.png' }), /The name's extension \(\.png\) is not the kind of this file/);
  assert.equal(await act('asset_add_file', { path: put('kinds/sael.glb', GOOD), name: 'Sael (hero-sael.glb)' }), 'Added a14 as "Sael (hero-sael.glb)" (model).');
});

test('asset_add_file: a file outside the allowed folders is refused and nothing is copied', async () => {
  const before = copies();
  await assert.rejects(act('asset_add_file', { path: put('secret.glb', GOOD, S.outside) }), /outside the folders Anvil may copy from/);
  await assert.rejects(act('asset_add_file', { path: path.join(S.outside, 'missing.glb') }), /No file is there at that path/);
  assert.equal(copies(), before);
});

test('asset_add_file: a link inside the folders that leads outside is refused, and so is a link to a file of another kind', async () => {
  const before = copies();
  fs.symlinkSync(put('outside-target.glb', GOOD, S.outside), path.join(S.root, 'escape.glb'));
  await assert.rejects(act('asset_add_file', { path: path.join(S.root, 'escape.glb') }), /outside the folders Anvil may copy from/);
  const notes = put('notes.txt', 'plain text');
  fs.symlinkSync(notes, path.join(S.root, 'fake.glb'));
  await assert.rejects(act('asset_add_file', { path: path.join(S.root, 'fake.glb') }), /The real file behind that path is not a model\./);
  fs.symlinkSync(put('real.glb', GOOD), path.join(S.root, 'link.txt'));
  await assert.rejects(act('asset_add_file', { path: path.join(S.root, 'link.txt') }), /Anvil copies only/);
  assert.equal(copies(), before);
  // A link to a .glb inside the folders is fine: the real file is what is checked and copied.
  fs.symlinkSync(path.join(S.root, 'real.glb'), path.join(S.root, 'alias.glb'));
  assert.match(await act('asset_add_file', { path: path.join(S.root, 'alias.glb') }), /^Added a\d+ as "alias\.glb" \(model\)\.$/);
});

test('asset_add_file: an extension that is not a model, picture, sound or video is refused', async () => {
  const before = copies();
  for (const name of ['model.fbx', 'icon.svg', 'run.exe', 'plain']) {
    await assert.rejects(act('asset_add_file', { path: put(`bad/${name}`, GOOD) }), /Anvil copies only .glb or .gltf models/, name);
  }
  await assert.rejects(act('asset_add_file', { path: put('bad/mesh.obj', 'v 0 0 0') }), /Anvil copies only/);
  assert.equal(copies(), before);
});

test('asset_add_file: a file that does not start like its extension, or is empty, is refused', async () => {
  const before = copies();
  await assert.rejects(act('asset_add_file', { path: put('bad/fake.glb', 'not a model at all') }), /does not start like the model/);
  await assert.rejects(act('asset_add_file', { path: put('bad/jpeg-in-png.png', withHead('\xff\xd8\xff\xe0')) }), /does not start like the image/);
  await assert.rejects(act('asset_add_file', { path: put('bad/empty.glb', '') }), /The file is empty/);
  await assert.rejects(act('asset_add_file', { path: put('bad/json.gltf', '[1,2]') }), /does not start like the model/);
  assert.equal(copies(), before);
});

test('asset_add_file: a folder and a missing file are refused', { timeout: 20000 }, async () => {
  const before = copies();
  fs.mkdirSync(path.join(S.root, 'folder.glb'));
  await assert.rejects(act('asset_add_file', { path: path.join(S.root, 'folder.glb') }), /not a regular file/);
  await assert.rejects(act('asset_add_file', { path: path.join(S.root, 'missing.glb') }), /No file is there/);
  assert.equal(copies(), before);
});

test('asset_add_file: a pipe and a device are refused without hanging', {
  timeout: 20000, skip: process.platform === 'win32' && 'Needs a POSIX FIFO and /dev/zero',
}, async () => {
  const before = copies();
  const pipe = path.join(S.root, 'pipe.glb');
  assert.equal(spawnSync('mkfifo', [pipe]).status, 0, 'mkfifo is needed for this test');
  await assert.rejects(act('asset_add_file', { path: pipe }), /not a regular file/);
  fs.symlinkSync('/dev/zero', path.join(S.root, 'zero.glb'));
  await assert.rejects(act('asset_add_file', { path: path.join(S.root, 'zero.glb') }), /outside the folders|not a regular file/);
  assert.equal(copies(), before);
});

test('asset_add_file: a file over 200 MB is refused from its size, before any of it is read', { timeout: 20000 }, async () => {
  const before = copies();
  const big = path.join(S.root, 'huge.glb');
  fs.writeFileSync(big, GOOD);
  fs.truncateSync(big, 200 * MB + 1);
  await assert.rejects(act('asset_add_file', { path: big }), /over 200 MB/);
  assert.equal(copies(), before);
});

test('asset_add_file: a relative path, a NUL byte and a path that is too long are refused', async () => {
  await assert.rejects(act('asset_add_file', { path: 'models/hero.glb' }), /full path/);
  await assert.rejects(act('asset_add_file', { path: `${path.join(S.root, 'x')}\0.glb` }), /full path/);
  await assert.rejects(act('asset_add_file', { path: path.join(S.root, 'a'.repeat(1001) + '.glb') }), /full path/);
});

test('the model data route serves a 60 MB model copied from this computer, while an upload of that size is still refused', { timeout: 30000 }, async () => {
  const big = glb({ asset: { version: '2.0' } }, 60 * MB);
  await act('asset_add_file', { path: put('big/big-model.glb', big) });
  const a = lastAsset();
  const data = S.studio.modelData(decodeURIComponent(a.url.slice(7)));
  assert.equal(data.type, 'model/gltf-binary');
  assert.ok(data.data.startsWith('data:model/gltf-binary;base64,'));
  assert.equal(Buffer.from(data.data.split(',')[1], 'base64').length, big.length);
  await assert.rejects(S.studio.upload('upload-big.glb', big, 'you'), /over 50 MB/);
});

test('3d_add_model with a path: the .glb is copied, listed as a model asset and put in the scene in one step', async () => {
  const src = put('models/tree.glb', GOOD);
  const text = await act('3d_add_model', { path: src, position: [2, 0, 2] });
  assert.match(text, /^Added (o\d+)\./);
  const a = lastAsset();
  assert.equal(a.type, 'model');
  assert.equal(a.name, 'tree.glb');
  const o = S.studio.ws.state.scene.objects.at(-1);
  assert.equal(o.kind, 'model');
  assert.equal(o.asset_id, a.id);
  assert.equal(o.name, 'tree.glb');
  assert.ok(S.studio.ws.history.some((h) => h.label === 'Add model "tree.glb"' && h.by === 'PM'));
  const step = S.studio.ws.history.at(-1).id;
  assert.equal(await act('undo', {}), `Undid step #${step}: Add model "tree.glb"`);
  assert.equal(S.studio.ws.state.scene.objects.some((x) => x.id === o.id), false, 'undo takes the object back');
  await act('redo', {});
});

test('3d_add_model: exactly one of asset_id, model and path is passed', async () => {
  const src = put('models/one.glb', GOOD);
  const count = S.studio.ws.state.scene.objects.length;
  await assert.rejects(act('3d_add_model', { path: src, asset_id: 'a1' }), /exactly one of/);
  await assert.rejects(act('3d_add_model', { path: src, model: 'boulder_a' }), /exactly one of/);
  await assert.rejects(act('3d_add_model', {}), /exactly one of/);
  await assert.rejects(act('3d_add_model', { path: '' }), /exactly one of/);
  assert.equal(S.studio.ws.state.scene.objects.length, count);
});

test('3d_add_model with a path: a model that points at other files, a picture or bad fields leaves no asset, file or object', async () => {
  const assetCount = assets().length;
  const files = copies();
  const objects = S.studio.ws.state.scene.objects.length;
  const external = put('models/outside.gltf', Buffer.from(JSON.stringify({ asset: { version: '2.0' }, buffers: [{ uri: 'a.bin' }] })));
  await assert.rejects(act('3d_add_model', { path: external }), /points at other files/);
  await assert.rejects(act('3d_add_model', { path: put('models/photo.png', withHead('\x89PNG\r\n\x1a\n')) }), /The file's kind is image, not model\./);
  await assert.rejects(act('3d_add_model', { path: put('models/fine.glb', GOOD), scale: [0, 1, 1] }), /scale/);
  await assert.rejects(act('3d_add_model', { path: put('x.glb', GOOD, S.outside) }), /outside the folders/);
  assert.equal(assets().length, assetCount);
  assert.equal(copies(), files);
  assert.equal(S.studio.ws.state.scene.objects.length, objects);
});

test('3d_add_model with a path: the copied model is read back through the same data route as an upload', async () => {
  const src = put('models/chair.glb', GOOD);
  await act('3d_add_model', { path: src });
  const a = lastAsset();
  assert.match(a.url, /^assets\//);
  assert.deepEqual(Buffer.from(S.studio.modelData(decodeURIComponent(a.url.slice(7))).data.split(',')[1], 'base64'), GOOD);
});
