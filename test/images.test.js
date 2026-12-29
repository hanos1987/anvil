'use strict';
// Tests for server/images.js: saving and reading the images the owner attaches, the checks on type, bytes and ids,
// the size cap, the originals (the full-size copy kept beside a picture), and the image settings in server/config.js.
// Runs the real module on a temp ANVIL_HOME. The end of the file tests the page's shrinking in app/renderer/images.js
// (when an original is made, and its size) in a node:vm context with a fake canvas.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const configModule = require('../server/config.js');
const imagesModule = require('../server/images.js');

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

/** A fake PNG of the given size: the PNG signature, then filler. The store checks only the signature and the size. */
function fakePng(size = 200) {
  return Buffer.concat([PNG_SIG, Buffer.alloc(Math.max(0, size - PNG_SIG.length), 7)]);
}

/** A fake JPEG of the given size: the JPEG signature, then filler. */
function fakeJpeg(size = 200) {
  return Buffer.concat([JPEG_SIG, Buffer.alloc(Math.max(0, size - JPEG_SIG.length), 9)]);
}

/** A temp home with an image store. capBytes is the folder cap; the default is far above what a test uses. */
function setup(capBytes = 50 * 1024 * 1024) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-images-'));
  const images = imagesModule.create({ config: { home, imagesMaxBytes: capBytes } });
  return {
    home,
    images,
    dir: path.join(home, 'images'),
    cleanup() {
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/** A fake GIF of the given size: the GIF89a signature, then filler. */
function fakeGif(size = 200) {
  return Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(Math.max(0, size - 6), 3)]);
}

/** A fake WebP of the given size: RIFF, a size, WEBP, then filler. */
function fakeWebp(size = 200) {
  return Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBP', 'latin1'), Buffer.alloc(Math.max(0, size - 12), 5)]);
}

/** Names of the files in the images folder, sorted. */
function filesIn(dir) {
  return fs.readdirSync(dir).sort();
}

test('save stores a PNG with its thumbnail; get and read give them back', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const pic = fakePng(1000);
  const thumb = fakeJpeg(120);
  const saved = s.images.save({ type: 'image/png', data: pic.toString('base64'), thumb: thumb.toString('base64'), name: 'shot.png' });

  assert.match(saved.id, /^img-[0-9a-f]{12}$/);
  assert.deepEqual(saved, { id: saved.id, type: 'image/png', bytes: pic.length });
  if (process.platform !== 'win32') assert.equal(fs.statSync(s.dir).mode & 0o777, 0o700, 'the images folder is owner-only');
  assert.deepEqual(filesIn(s.dir), [`${saved.id}.png`, `${saved.id}.thumb.jpg`].sort());
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(s.dir, `${saved.id}.png`)).mode & 0o777, 0o600);

  assert.deepEqual(s.images.get(saved.id), { id: saved.id, type: 'image/png', data: pic.toString('base64') });
  assert.deepEqual(s.images.get(saved.id, 'full'), s.images.get(saved.id));
  assert.deepEqual(s.images.get(saved.id, 'thumb'), { id: saved.id, type: 'image/jpeg', data: thumb.toString('base64') });

  const read = s.images.read(saved.id);
  assert.equal(read.type, 'image/png');
  assert.equal(read.path, path.join(s.dir, `${saved.id}.png`));
  assert.ok(read.buffer.equals(pic));
});

test('a JPEG without a thumbnail is stored as .jpg; size=thumb then gives the full image', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const pic = fakeJpeg(300);
  const saved = s.images.save({ type: 'image/jpeg', data: pic.toString('base64') });
  assert.deepEqual(filesIn(s.dir), [`${saved.id}.jpg`]);
  assert.equal(s.images.read(saved.id).type, 'image/jpeg');
  assert.deepEqual(s.images.get(saved.id, 'thumb'), { id: saved.id, type: 'image/jpeg', data: pic.toString('base64') });
});

test('every saved image gets its own id', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const ids = new Set();
  for (let i = 0; i < 5; i += 1) ids.add(s.images.save({ type: 'image/png', data: fakePng(64).toString('base64') }).id);
  assert.equal(ids.size, 5);
});

test('bad type, empty data, a data: prefix, a wrong signature and a bad thumbnail are refused with 400, and nothing is written', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const png = fakePng(200).toString('base64');
  const jpeg = fakeJpeg(200).toString('base64');
  assert.throws(() => s.images.save({ type: 'image/gif', data: png }), { status: 400 });
  assert.throws(() => s.images.save({ type: 'image/png', data: '' }), { status: 400 });
  assert.throws(() => s.images.save({ type: 'image/png' }), { status: 400 });
  assert.throws(() => s.images.save({ type: 'image/png', data: `data:image/png;base64,${png}` }), { status: 400 });
  assert.throws(() => s.images.save({ type: 'image/png', data: jpeg }), { status: 400 }, 'a JPEG sent as PNG');
  assert.throws(() => s.images.save({ type: 'image/jpeg', data: png }), { status: 400 }, 'a PNG sent as JPEG');
  assert.throws(() => s.images.save({ type: 'image/png', data: Buffer.from('hello').toString('base64') }), { status: 400 });
  assert.throws(() => s.images.save({ type: 'image/png', data: png, thumb: 'not base64!' }), { status: 400 });
  assert.throws(() => s.images.save({ type: 'image/png', data: png, thumb: Buffer.from('hello').toString('base64') }), { status: 400 });
  const bigThumb = Buffer.concat([JPEG_SIG, Buffer.alloc(256 * 1024, 1)]).toString('base64');
  assert.throws(() => s.images.save({ type: 'image/png', data: png, thumb: bigThumb }), { status: 400 });
  assert.deepEqual(filesIn(s.dir), [], 'nothing was written by the refused calls');
});

test('an image over 5 MB is refused with 413; exactly 5 MB is allowed', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const over = fakePng(5 * 1024 * 1024 + 1).toString('base64');
  assert.throws(() => s.images.save({ type: 'image/png', data: over }), { status: 413 });
  assert.deepEqual(filesIn(s.dir), []);
  const exact = fakePng(5 * 1024 * 1024);
  assert.equal(s.images.save({ type: 'image/png', data: exact.toString('base64') }).bytes, 5 * 1024 * 1024);
});

test('ids from outside are checked before anything touches disk', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  // A file outside the images folder that a traversal id would reach.
  fs.writeFileSync(path.join(s.home, 'secret.png'), fakePng(64));
  const saved = s.images.save({ type: 'image/png', data: fakePng(64).toString('base64') });
  for (const bad of ['../secret', '../../secret', `${saved.id}/..`, 'img-ABCDEF123456', 'img-0123456789', '', undefined, 42]) {
    assert.throws(() => s.images.get(bad), { status: 400 }, `get(${String(bad)})`);
    assert.equal(s.images.read(bad), null, `read(${String(bad)})`);
    assert.equal(s.images.has(bad), false, `has(${String(bad)})`);
  }
  assert.throws(() => s.images.get(saved.id, 'huge'), { status: 400 });
  assert.throws(() => s.images.get('img-000000000000'), { status: 404, message: 'image not found' });
  assert.equal(s.images.read('img-000000000000'), null);
  assert.equal(s.images.has(saved.id), true);
});

test('the size cap removes the oldest image, full size and thumbnail together, and keeps the one just saved', (t) => {
  // Each image is a 1000-byte picture and a 100-byte thumbnail: 1100 bytes. The cap holds two of them.
  const s = setup(2500);
  t.after(() => s.cleanup());
  const one = (type, pic) => s.images.save({ type, data: pic.toString('base64'), thumb: fakeJpeg(100).toString('base64') });
  const a = one('image/png', fakePng(1000));
  // Make the first image clearly the oldest.
  const old = new Date('2000-01-01T00:00:00Z');
  for (const f of filesIn(s.dir)) fs.utimesSync(path.join(s.dir, f), old, old);
  const b = one('image/png', fakePng(1000));
  const c = one('image/png', fakePng(1000));

  assert.equal(s.images.has(a.id), false, 'the oldest image is gone');
  assert.deepEqual(filesIn(s.dir), [`${b.id}.png`, `${b.id}.thumb.jpg`, `${c.id}.png`, `${c.id}.thumb.jpg`].sort());
  assert.ok(s.images.has(b.id) && s.images.has(c.id));
});

test('an image bigger than the cap on its own is still kept; older ones are removed', (t) => {
  const s = setup(500);
  t.after(() => s.cleanup());
  const a = s.images.save({ type: 'image/png', data: fakePng(200).toString('base64') });
  const old = new Date('2000-01-01T00:00:00Z');
  for (const f of filesIn(s.dir)) fs.utimesSync(path.join(s.dir, f), old, old);
  const b = s.images.save({ type: 'image/png', data: fakePng(1000).toString('base64') });
  assert.equal(s.images.has(a.id), false);
  assert.equal(s.images.has(b.id), true, 'the image just saved is never deleted');
});

test('ANVIL_IMAGES_MAX_MB sets the folder cap in bytes: 500 MB by default, decimals allowed, junk refused', () => {
  const env = { ANVIL_TOKEN: 'testtoken', ANVIL_HOME: '/nonexistent-anvil-test' };
  assert.equal(configModule.load(env).imagesMaxBytes, 500 * 1024 * 1024);
  assert.equal(configModule.load({ ...env, ANVIL_IMAGES_MAX_MB: '0.5' }).imagesMaxBytes, 512 * 1024);
  assert.equal(configModule.load({ ...env, ANVIL_IMAGES_MAX_MB: '20' }).imagesMaxBytes, 20 * 1024 * 1024);
  assert.throws(() => configModule.load({ ...env, ANVIL_IMAGES_MAX_MB: '0' }), /ANVIL_IMAGES_MAX_MB/);
  assert.throws(() => configModule.load({ ...env, ANVIL_IMAGES_MAX_MB: 'lots' }), /ANVIL_IMAGES_MAX_MB/);
});

test('saveBuffer: the type comes from the first bytes; a thumbnail is checked too; other files and big ones are refused', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const saved = s.images.saveBuffer(fakeJpeg(300));
  assert.equal(saved.type, 'image/jpeg');
  assert.deepEqual(filesIn(s.dir), [`${saved.id}.jpg`]);
  assert.throws(() => s.images.saveBuffer(Buffer.from('hello world')), { status: 400, message: 'not a PNG or JPEG file' });
  assert.throws(() => s.images.saveBuffer(fakePng(Math.round(7.2 * 1024 * 1024))), { status: 413, message: 'image is 7.2 MB; the limit is 5 MB' });
  assert.throws(() => s.images.saveBuffer(fakePng(200), { thumb: Buffer.from('nope') }), { status: 400 });
  assert.equal(filesIn(s.dir).length, 1, 'the refused calls wrote nothing');
  const withThumb = s.images.saveBuffer(fakePng(200), { thumb: fakeJpeg(80) });
  assert.deepEqual(filesIn(s.dir).filter((f) => f.startsWith(withThumb.id)).sort(), [`${withThumb.id}.png`, `${withThumb.id}.thumb.jpg`].sort());
});

test('saveFile: an absolute PNG or JPEG file is stored; other paths and files are refused with clear errors', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const src = path.join(s.home, 'shot.png');
  fs.writeFileSync(src, fakePng(400));
  const saved = await s.images.saveFile(src);
  assert.deepEqual(saved, { id: saved.id, type: 'image/png', bytes: 400 });
  await assert.rejects(s.images.saveFile('shot.png'), { status: 400, message: 'path must be an absolute path' });
  await assert.rejects(s.images.saveFile(path.join(s.home, 'nope.png')), { status: 404, message: 'no such file' });
  await assert.rejects(s.images.saveFile(s.home), { status: 400, message: 'path is not a regular file' });
  const txt = path.join(s.home, 'notes.txt');
  fs.writeFileSync(txt, 'hello');
  await assert.rejects(s.images.saveFile(txt), { status: 400, message: 'not a PNG or JPEG file' });
  const big = path.join(s.home, 'big.png');
  fs.writeFileSync(big, fakePng(Math.round(7.2 * 1024 * 1024)));
  await assert.rejects(s.images.saveFile(big), { status: 413, message: 'image is 7.2 MB; the limit is 5 MB' });
});

test('saveFile: a PNG that ImageMagick cannot read is stored with no thumbnail, and the thumbnail falls back to the full image', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const src = path.join(s.home, 'fake.png');
  fs.writeFileSync(src, fakePng(400));
  const saved = await s.images.saveFile(src);
  assert.deepEqual(filesIn(s.dir), [`${saved.id}.png`]);
  assert.equal(s.images.get(saved.id, 'thumb').type, 'image/png');
});

test('saveFile: with ImageMagick, a real picture gets a JPEG thumbnail of at most 320 px', { skip: !fs.existsSync('/usr/bin/convert') && 'ImageMagick is not installed' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const src = path.join(s.home, 'real.png');
  execFileSync('/usr/bin/convert', ['-size', '800x600', 'xc:red', src]);
  const saved = await s.images.saveFile(src);
  const thumb = s.images.get(saved.id, 'thumb');
  assert.equal(thumb.type, 'image/jpeg');
  const thumbFile = path.join(s.home, 'thumb.jpg');
  fs.writeFileSync(thumbFile, Buffer.from(thumb.data, 'base64'));
  const width = Number(execFileSync('/usr/bin/convert', [thumbFile, '-format', '%w', 'info:'], { encoding: 'utf8' }));
  assert.ok(width > 0 && width <= 320, `thumbnail is ${width} px wide`);
});

// ---- originals: the full-size copy the page sends after a picture ----

test('saveOriginal stores <id>.orig beside the picture; size=original gives it back; the plain get is still the picture', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const saved = s.images.save({ type: 'image/png', data: fakePng(300).toString('base64') });
  const orig = fakeJpeg(4000);
  assert.deepEqual(s.images.saveOriginal(saved.id, { type: 'image/jpeg', data: orig.toString('base64') }), { id: saved.id, type: 'image/jpeg', bytes: 4000 });
  assert.deepEqual(filesIn(s.dir), [`${saved.id}.orig.jpg`, `${saved.id}.png`].sort());
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(s.dir, `${saved.id}.orig.jpg`)).mode & 0o777, 0o600);
  assert.deepEqual(s.images.get(saved.id, 'original'), { id: saved.id, type: 'image/jpeg', data: orig.toString('base64') });
  assert.equal(s.images.get(saved.id).type, 'image/png', 'the plain get is the picture');
  assert.equal(s.images.get(saved.id, 'full').type, 'image/png');
  assert.equal(s.images.read(saved.id).path, path.join(s.dir, `${saved.id}.png`), 'the PM reads the picture, not the original');
});

test('get size=original is a 404 when no original was stored, with no fallback to the picture', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const saved = s.images.save({ type: 'image/png', data: fakePng(300).toString('base64') });
  assert.throws(() => s.images.get(saved.id, 'original'), { status: 404, message: 'original not found' });
  assert.throws(() => s.images.get('img-000000000000', 'original'), { status: 404 });
  assert.throws(() => s.images.get('../x', 'original'), { status: 400 });
  assert.throws(() => s.images.get(saved.id, 'huge'), { status: 400, message: 'size must be thumb, full or original' });
});

test('a second original replaces the first, including one of the other type', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const saved = s.images.save({ type: 'image/png', data: fakePng(300).toString('base64') });
  s.images.saveOriginal(saved.id, { type: 'image/png', data: fakePng(300).toString('base64') });
  const jpg = fakeJpeg(500);
  s.images.saveOriginal(saved.id, { type: 'image/jpeg', data: jpg.toString('base64') });
  assert.deepEqual(filesIn(s.dir), [`${saved.id}.orig.jpg`, `${saved.id}.png`].sort(), 'the png original is gone');
  assert.equal(s.images.get(saved.id, 'original').data, jpg.toString('base64'));
  const png = fakePng(200);
  s.images.saveOriginal(saved.id, { type: 'image/png', data: png.toString('base64') });
  assert.deepEqual(filesIn(s.dir), [`${saved.id}.orig.png`, `${saved.id}.png`].sort(), 'the jpeg original is gone');
  assert.deepEqual(s.images.get(saved.id, 'original'), { id: saved.id, type: 'image/png', data: png.toString('base64') });
});

test('saveOriginal: bad type, data, signature or id are 400, an unknown picture is 404, and the earlier original stays', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const saved = s.images.save({ type: 'image/png', data: fakePng(200).toString('base64') });
  const good = fakePng(300);
  s.images.saveOriginal(saved.id, { type: 'image/png', data: good.toString('base64') });
  const png = fakePng(200).toString('base64');
  const jpeg = fakeJpeg(200).toString('base64');
  assert.throws(() => s.images.saveOriginal(saved.id, { type: 'image/gif', data: png }), { status: 400 });
  assert.throws(() => s.images.saveOriginal(saved.id, { type: 'image/png', data: '' }), { status: 400 });
  assert.throws(() => s.images.saveOriginal(saved.id, { type: 'image/png', data: jpeg }), { status: 400 }, 'a JPEG sent as PNG');
  assert.throws(() => s.images.saveOriginal(saved.id, { type: 'image/png', data: `data:image/png;base64,${png}` }), { status: 400 });
  assert.throws(() => s.images.saveOriginal(saved.id, {}), { status: 400 });
  assert.throws(() => s.images.saveOriginal(saved.id), { status: 400 });
  assert.throws(() => s.images.saveOriginal('../x', { type: 'image/png', data: png }), { status: 400, message: 'bad image id' });
  assert.throws(() => s.images.saveOriginal('img-000000000000', { type: 'image/png', data: png }), { status: 404, message: 'image not found' });
  assert.deepEqual(s.images.get(saved.id, 'original').data, good.toString('base64'), 'the earlier original is kept');
});

test('saveOriginal: exactly 25 MB is allowed; over 25 MB is a 413 and the earlier original stays', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const saved = s.images.save({ type: 'image/png', data: fakePng(200).toString('base64') });
  const ok = fakePng(25 * 1024 * 1024);
  assert.equal(s.images.saveOriginal(saved.id, { type: 'image/png', data: ok.toString('base64') }).bytes, 25 * 1024 * 1024);
  const over = fakePng(25 * 1024 * 1024 + 1).toString('base64');
  assert.throws(() => s.images.saveOriginal(saved.id, { type: 'image/png', data: over }), { status: 413, message: 'original is 25.0 MB; the limit is 25 MB' });
  assert.equal(s.images.get(saved.id, 'original').data, ok.toString('base64'));
});

test('an original goes with its picture when the cap prunes it; the picture an original arrives for is never pruned by it', (t) => {
  // The cap holds 2000 bytes. An image is 1000 bytes; an original is 200 or 1500 bytes.
  const s = setup(2000);
  t.after(() => s.cleanup());
  const a = s.images.save({ type: 'image/png', data: fakePng(1000).toString('base64') });
  s.images.saveOriginal(a.id, { type: 'image/png', data: fakePng(200).toString('base64') });
  // Make the first image (and its original) clearly the oldest.
  const old = new Date('2000-01-01T00:00:00Z');
  for (const f of filesIn(s.dir)) fs.utimesSync(path.join(s.dir, f), old, old);
  const b = s.images.save({ type: 'image/png', data: fakePng(1000).toString('base64') });
  assert.equal(s.images.has(a.id), false, 'the oldest picture is pruned');
  assert.deepEqual(filesIn(s.dir), [`${b.id}.png`]);
  assert.throws(() => s.images.get(a.id, 'original'), { status: 404 }, 'its original went with it');

  // An original that takes the folder over the cap prunes the older pictures only: b keeps its own original.
  s.images.saveOriginal(b.id, { type: 'image/png', data: fakePng(1500).toString('base64') });
  assert.equal(s.images.has(b.id), true, 'the picture it arrived for is kept');
  assert.deepEqual(filesIn(s.dir), [`${b.id}.orig.png`, `${b.id}.png`].sort());
});

test('an original that takes the folder over the cap removes the older picture with its original, and keeps its own picture', (t) => {
  // The cap holds 2500 bytes. Two pictures with a 200-byte original for a fit (2200); b's 900-byte original does not (3100).
  const s = setup(2500);
  t.after(() => s.cleanup());
  const a = s.images.save({ type: 'image/png', data: fakePng(1000).toString('base64') });
  s.images.saveOriginal(a.id, { type: 'image/png', data: fakePng(200).toString('base64') });
  const old = new Date('2000-01-01T00:00:00Z');
  for (const f of filesIn(s.dir)) fs.utimesSync(path.join(s.dir, f), old, old);
  const b = s.images.save({ type: 'image/png', data: fakePng(1000).toString('base64') });
  assert.equal(s.images.has(a.id), true, 'both fit under the cap');
  s.images.saveOriginal(b.id, { type: 'image/png', data: fakePng(900).toString('base64') });
  assert.equal(s.images.has(a.id), false, 'the older picture is pruned');
  assert.deepEqual(filesIn(s.dir), [`${b.id}.orig.png`, `${b.id}.png`].sort(), 'its original went with it');
  assert.equal(s.images.get(b.id, 'original').type, 'image/png');
});

// ---- originals that move: a GIF or WebP original is kept as sent; the picture itself stays a PNG or JPEG ----

test('an original may be a GIF or a WebP, kept as it was sent: size=original gives it back with its own type', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const saved = s.images.save({ type: 'image/png', data: fakePng(300).toString('base64') });
  const gif = fakeGif(900);
  assert.deepEqual(s.images.saveOriginal(saved.id, { type: 'image/gif', data: gif.toString('base64') }), { id: saved.id, type: 'image/gif', bytes: 900 });
  assert.deepEqual(filesIn(s.dir), [`${saved.id}.orig.gif`, `${saved.id}.png`].sort());
  assert.deepEqual(s.images.get(saved.id, 'original'), { id: saved.id, type: 'image/gif', data: gif.toString('base64') });
  assert.equal(s.images.get(saved.id).type, 'image/png', 'the plain get is still the picture');
  const webp = fakeWebp(700);
  s.images.saveOriginal(saved.id, { type: 'image/webp', data: webp.toString('base64') });
  assert.deepEqual(filesIn(s.dir), [`${saved.id}.orig.webp`, `${saved.id}.png`].sort(), 'a new original replaces the GIF one');
  assert.deepEqual(s.images.get(saved.id, 'original'), { id: saved.id, type: 'image/webp', data: webp.toString('base64') });
  assert.ok(webp.equals(fs.readFileSync(path.join(s.dir, `${saved.id}.orig.webp`))), 'the file is the same bytes');
});

test('a GIF or WebP original is checked by its bytes, and a picture to show is still a PNG or JPEG only', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const saved = s.images.save({ type: 'image/png', data: fakePng(300).toString('base64') });
  assert.throws(() => s.images.saveOriginal(saved.id, { type: 'image/gif', data: fakePng(50).toString('base64') }), { status: 400 });
  assert.throws(() => s.images.saveOriginal(saved.id, { type: 'image/webp', data: fakeGif(50).toString('base64') }), { status: 400 });
  assert.throws(() => s.images.saveOriginal(saved.id, { type: 'video/mp4', data: fakeGif(50).toString('base64') }), { status: 400 });
  assert.throws(() => s.images.save({ type: 'image/gif', data: fakeGif(50).toString('base64') }), { status: 400 }, 'the picture itself stays PNG or JPEG');
  assert.throws(() => s.images.save({ type: 'image/webp', data: fakeWebp(50).toString('base64') }), { status: 400 });
  assert.equal(s.images.has(saved.id), true);
  assert.throws(() => s.images.get(saved.id, 'original'), { status: 404 }, 'no original was kept for the refused ones');
});

test('a GIF original goes with its picture when the cap prunes it', (t) => {
  // The cap holds 2000 bytes. The picture is 1000 bytes and its GIF original 900; a second picture pushes the first out.
  const s = setup(2000);
  t.after(() => s.cleanup());
  const a = s.images.save({ type: 'image/png', data: fakePng(1000).toString('base64') });
  s.images.saveOriginal(a.id, { type: 'image/gif', data: fakeGif(900).toString('base64') });
  const old = new Date('2000-01-01T00:00:00Z');
  for (const f of filesIn(s.dir)) fs.utimesSync(path.join(s.dir, f), old, old);
  const b = s.images.save({ type: 'image/png', data: fakePng(1000).toString('base64') });
  assert.equal(s.images.has(a.id), false, 'the older picture is pruned');
  assert.deepEqual(filesIn(s.dir), [`${b.id}.png`]);
  assert.throws(() => s.images.get(a.id, 'original'), { status: 404 }, 'its GIF original went too');
});

// ---- the page's shrinking (app/renderer/images.js), in a node:vm context ----

/** A plain copy of an object made in the vm context, which has another prototype, so deepEqual can compare it. */
const plain = (o) => JSON.parse(JSON.stringify(o));

/**
 * Loads app/renderer/images.js with a fake browser: a fake canvas whose toBlob gives a blob of sizeOf(type, quality, w, h)
 * bytes (or null when sizeOf returns null), and a FileReader that answers at once. Each encode is recorded in calls as
 * { type, quality, w, h }. A test file is { type, w, h }. Returns { A, calls } with A the page's A.images and friends.
 */
function loadRenderer(sizeOf) {
  const calls = [];
  const document = {
    createElement() {
      const canvas = { width: 0, height: 0, getContext: () => ({ fillRect() {}, drawImage() {} }) };
      canvas.toBlob = (cb, type, quality) => {
        calls.push({ type, quality, w: canvas.width, h: canvas.height });
        const size = sizeOf(type, quality, canvas.width, canvas.height);
        cb(size === null ? null : { type, size });
      };
      return canvas;
    },
    addEventListener() {},
  };
  class FakeReader {
    readAsDataURL(blob) {
      this.result = `data:${blob.type};base64,QUJD`;
      this.onload();
    }
  }
  const ctx = {
    window: { A: { enc: encodeURIComponent } },
    document,
    FileReader: FakeReader,
    createImageBitmap: async (file) => ({ width: file.w, height: file.h, close() {} }),
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', 'images.js'), 'utf8'), ctx, { filename: 'images.js' });
  return { A: ctx.window.A, calls };
}

// The blob sizes are the bytes the fake reports for an encode; 1000 is far under every cap, 30 MB far over the original's.
const SMALL = 1000;
const HUGE = 30 * 1024 * 1024;

test('prepare makes no original for a picture that was not shrunk', async () => {
  const { A } = loadRenderer(() => SMALL);
  const prep = await A.images.prepare({ type: 'image/png', w: 800, h: 600 });
  assert.equal(prep.original, null);
  assert.equal(prep.type, 'image/png');
});

test('prepare makes an original of a shrunk JPEG: the whole picture at most 8000 px on the long side, JPEG at 0.92', async () => {
  const { A, calls } = loadRenderer(() => SMALL);
  const prep = await A.images.prepare({ type: 'image/jpeg', w: 12000, h: 6000 });
  assert.equal(prep.bytes, SMALL, 'the display copy is unchanged by the original');
  assert.deepEqual(plain(prep.original), { type: 'image/jpeg', data: 'QUJD', bytes: SMALL });
  assert.deepEqual(plain(calls.at(-1)), { type: 'image/jpeg', quality: 0.92, w: 8000, h: 4000 });
});

test('a picture under 8000 px that the display copy shrank still gets its whole original, at its own size', async () => {
  const { A, calls } = loadRenderer(() => SMALL);
  const prep = await A.images.prepare({ type: 'image/jpeg', w: 3000, h: 2000 });
  assert.ok(prep.original, 'the display copy was shrunk, so there is an original');
  assert.deepEqual(plain(calls.at(-1)), { type: 'image/jpeg', quality: 0.92, w: 3000, h: 2000 });
});

test('a PNG source keeps PNG for its original when it fits', async () => {
  const { A, calls } = loadRenderer(() => SMALL);
  for (const type of ['image/png', 'image/webp']) {
    const prep = await A.images.prepare({ type, w: 3000, h: 2000, arrayBuffer: async () => new ArrayBuffer(0) });
    assert.equal(prep.original.type, 'image/png', type);
    assert.deepEqual(plain(calls.at(-1)), { type: 'image/png', w: 3000, h: 2000 }, 'PNG has no quality');
  }
});

test('an original that is too big as PNG falls back to JPEG at 0.92', async () => {
  // PNG at more than a million pixels is over the cap, so the display copy is JPEG too.
  const { A, calls } = loadRenderer((type, q, w, h) => (type === 'image/png' && w * h > 1000000 ? HUGE : SMALL));
  const prep = await A.images.prepare({ type: 'image/png', w: 3000, h: 2000 });
  assert.equal(prep.type, 'image/jpeg', 'the display copy fell back to JPEG');
  assert.equal(prep.original.type, 'image/jpeg');
  assert.deepEqual(plain(calls.at(-1)), { type: 'image/jpeg', quality: 0.92, w: 3000, h: 2000 });
});

test('an original falls from 0.92 to 0.85 to 0.75 before the sides shrink', async () => {
  const { A, calls } = loadRenderer((type, q) => (q === 0.92 ? HUGE : SMALL));
  const prep = await A.images.prepare({ type: 'image/jpeg', w: 12000, h: 6000 });
  assert.equal(prep.original.type, 'image/jpeg');
  assert.deepEqual(plain(calls.at(-1)), { type: 'image/jpeg', quality: 0.85, w: 8000, h: 4000 });
});

test('when no quality fits, the original sides shrink by a quarter; the first size that fits is kept', async () => {
  // Above 5000 px every JPEG quality from 0.92 to 0.75 is too big: 8000 -> 6000 -> 4500 fits.
  const { A, calls } = loadRenderer((type, q, w) => (q >= 0.75 && q <= 0.92 && w > 5000 ? HUGE : SMALL));
  const prep = await A.images.prepare({ type: 'image/jpeg', w: 12000, h: 6000 });
  assert.equal(prep.original.bytes, SMALL);
  assert.deepEqual(plain(calls.at(-1)), { type: 'image/jpeg', quality: 0.92, w: 4500, h: 2250 });
});

test('an original that fits nowhere is null, and the display copy still goes', async () => {
  // Every original try at 0.92, 0.85 and 0.75 is too big; the display copy (0.65 here) fits.
  const { A } = loadRenderer((type, q) => (q === 0.92 || q === 0.85 || q === 0.75 ? HUGE : SMALL));
  const prep = await A.images.prepare({ type: 'image/jpeg', w: 12000, h: 6000 });
  assert.equal(prep.original, null);
  assert.equal(prep.type, 'image/jpeg');
  assert.equal(prep.bytes, SMALL);
});

test('originalPlan: none when the display copy shows the whole picture, else the size at most 8000 px', async () => {
  const { A } = loadRenderer(() => SMALL);
  assert.equal(A.images.originalPlan(800, 600, 800), null, 'not shrunk');
  assert.deepEqual(plain(A.images.originalPlan(1600, 900, 1568)), { w: 1600, h: 900 }, 'shrunk by the display size only');
  assert.deepEqual(plain(A.images.originalPlan(12000, 6000, 1568)), { w: 8000, h: 4000 });
  assert.deepEqual(plain(A.images.originalPlan(20000, 1, 1568)), { w: 8000, h: 1 }, 'a side never goes below 1 px');
});

test('upload sends the original after the picture, and a failed original does not fail the upload', async () => {
  const { A } = loadRenderer(() => SMALL);
  const posts = [];
  let fail = false;
  A.post = async (p, b) => {
    posts.push({ p, b });
    if (fail && p.endsWith('/original')) throw Object.assign(new Error('nope'), { status: 500 });
    return { id: 'img-000000000001', type: b.type, bytes: 5 };
  };
  const prep = await A.images.prepare({ type: 'image/jpeg', w: 12000, h: 6000 });
  const r = await A.images.upload(prep, 'shot.jpg');
  assert.equal(r.id, 'img-000000000001');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(posts.length, 2);
  assert.equal(posts[1].p, '/api/pm/images/img-000000000001/original');
  assert.deepEqual(plain(posts[1].b), { type: 'image/jpeg', data: 'QUJD' });

  fail = true;
  posts.length = 0;
  const again = await A.images.upload(prep, 'shot.jpg');
  assert.equal(again.id, 'img-000000000001', 'the picture is still uploaded');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(posts.length, 2, 'the original was tried, and its failure was swallowed');
});

test('originalUrl: a picture with no original is null and is asked again; one with an original is kept', async () => {
  const { A } = loadRenderer(() => SMALL);
  let gets = 0;
  A.get = async (p) => {
    gets += 1;
    if (gets === 1) throw Object.assign(new Error('gone'), { status: 404 });
    assert.equal(p, '/api/pm/images/img-000000000001?size=original');
    return { id: 'img-000000000001', type: 'image/jpeg', data: 'QUJD' };
  };
  assert.equal(await A.images.originalUrl('img-000000000001'), null);
  assert.equal(await A.images.originalUrl('img-000000000001'), 'data:image/jpeg;base64,QUJD');
  assert.equal(await A.images.originalUrl('img-000000000001'), 'data:image/jpeg;base64,QUJD');
  assert.equal(gets, 2, 'the kept original is not asked for again');
});


// ---- animated pictures and videos (app/renderer/images.js): detection, the doc plan, the chat original, the video check ----

/** A GIF with the given number of frames, each a graphic control block and a one-pixel image. Its pixels are not real; the
 * page only counts the frames. */
function gifWithFrames(frames) {
  const parts = [Buffer.from('GIF89a', 'latin1'), Buffer.from([1, 0, 1, 0, 0x00, 0, 0])]; // a 1x1 picture, no colour table
  for (let i = 0; i < frames; i += 1) {
    parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00])); // graphic control: 100 ms, no transparency
    parts.push(Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00, 0x02, 0x02, 0x4c, 0x01, 0x00])); // image: 1x1, LZW 2, data
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

/** One RIFF chunk: its four letters, its length (little-endian), its data, and a pad byte when the data is odd. */
function riffChunk(tag, data) {
  const head = Buffer.alloc(8);
  head.write(tag, 0, 'latin1');
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}

/** A WebP file from its chunks: RIFF, its length, WEBP, then the chunks. withAnim adds the ANIM chunk an animation has. */
function webpWith(withAnim) {
  const chunks = [riffChunk('VP8X', Buffer.from([0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]))];
  if (withAnim) chunks.push(riffChunk('ANIM', Buffer.alloc(6)), riffChunk('ANMF', Buffer.alloc(16)));
  else chunks.push(riffChunk('VP8 ', Buffer.alloc(10)));
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

test('isAnimated: a GIF with two or more frames moves; one frame is a still; the frames are counted through their blocks', () => {
  const { A } = loadRenderer(() => SMALL);
  assert.equal(A.images.isAnimated(gifWithFrames(2)), true);
  assert.equal(A.images.isAnimated(gifWithFrames(5)), true);
  assert.equal(A.images.isAnimated(gifWithFrames(1)), false);
  assert.equal(A.images.isAnimated(gifWithFrames(0)), false, 'a GIF with no frame is not animated');
});

test('isAnimated: a WebP with an ANIM chunk moves; a still WebP does not; PNG, JPEG and damaged bytes are not animated', () => {
  const { A } = loadRenderer(() => SMALL);
  assert.equal(A.images.isAnimated(webpWith(true)), true);
  assert.equal(A.images.isAnimated(webpWith(false)), false);
  assert.equal(A.images.isAnimated(fakePng(200)), false);
  assert.equal(A.images.isAnimated(fakeJpeg(200)), false);
  assert.equal(A.images.isAnimated(Buffer.from('GIF8', 'latin1')), false, 'a cut-off GIF is not animated');
  assert.equal(A.images.isAnimated(Buffer.alloc(0)), false);
});

test('a GIF whose blocks run into a damaged part still counts the frames it reached, and never loops', () => {
  const { A } = loadRenderer(() => SMALL);
  const cut = gifWithFrames(3).subarray(0, 40);
  assert.equal(typeof A.images.isAnimated(cut), 'boolean');
  const junk = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(7), Buffer.from([0x99, 0x2c, 0x00])]);
  assert.equal(A.images.isAnimated(junk), false);
});

test('docPlan: an animated GIF or WebP under 20 MB is kept as its own bytes; a still, a mismatched type or a big one is not', () => {
  const { A } = loadRenderer(() => SMALL);
  const movie = gifWithFrames(2);
  assert.deepEqual(plain(A.images.docPlan('image/gif', 1000, movie)), { keep: true, tooBig: false });
  assert.deepEqual(plain(A.images.docPlan('image/webp', 1000, webpWith(true))), { keep: true, tooBig: false });
  assert.deepEqual(plain(A.images.docPlan('image/gif', 1000, gifWithFrames(1))), { keep: false, tooBig: false }, 'a still GIF is shrunk as before');
  assert.deepEqual(plain(A.images.docPlan('image/webp', 1000, movie)), { keep: false, tooBig: false }, 'the bytes say GIF, the type says WebP');
  assert.deepEqual(plain(A.images.docPlan('image/png', 1000, fakePng(200))), { keep: false, tooBig: false });
  assert.deepEqual(plain(A.images.docPlan('image/gif', 20 * 1024 * 1024, movie)), { keep: true, tooBig: false }, 'exactly 20 MB is allowed');
  assert.deepEqual(plain(A.images.docPlan('image/gif', 20 * 1024 * 1024 + 1, movie)), { keep: false, tooBig: true }, 'over 20 MB is refused');
  assert.equal(A.images.ANIMATED_DOC_BYTES, 20 * 1024 * 1024);
});

test('prepareForDoc: an animated GIF goes up as its own bytes, with no canvas encode, and is marked animated', async () => {
  const { A, calls } = loadRenderer(() => SMALL);
  const movie = gifWithFrames(2);
  const file = { type: 'image/gif', size: movie.length, w: 1, h: 1, arrayBuffer: async () => movie.buffer.slice(movie.byteOffset, movie.byteOffset + movie.length) };
  const prep = await A.images.prepareForDoc(file);
  assert.deepEqual(plain(prep), { type: 'image/gif', data: 'QUJD', bytes: movie.length, animated: true, original: null });
  assert.equal(calls.length, 0, 'nothing was drawn or re-encoded');
});

test('prepareForDoc: a still GIF is shrunk as a picture (the canvas is used) and is not animated', async () => {
  const { A, calls } = loadRenderer(() => SMALL);
  const still = gifWithFrames(1);
  const file = { type: 'image/gif', size: still.length, w: 800, h: 600, arrayBuffer: async () => still.buffer.slice(still.byteOffset, still.byteOffset + still.length) };
  const prep = await A.images.prepareForDoc(file);
  assert.equal(prep.animated, false);
  assert.equal(prep.type, 'image/png', 'a GIF still takes the PNG-first path, as before');
  assert.ok(calls.length > 0);
});

test('prepareForDoc: an animated picture over 20 MB is refused with a message, and nothing is encoded', async () => {
  const { A, calls } = loadRenderer(() => SMALL);
  const movie = gifWithFrames(2);
  const file = { type: 'image/gif', size: 21 * 1024 * 1024, w: 1, h: 1, arrayBuffer: async () => movie.buffer.slice(movie.byteOffset, movie.byteOffset + movie.length) };
  await assert.rejects(A.images.prepareForDoc(file), /over 20 MB/);
  assert.equal(calls.length, 0);
});

test('prepare: an animated GIF keeps its bytes as the original (type image/gif), with a PNG display copy, and is marked animated', async () => {
  const { A, calls } = loadRenderer(() => SMALL);
  const movie = gifWithFrames(2);
  const file = { type: 'image/gif', size: movie.length, w: 800, h: 600, arrayBuffer: async () => movie.buffer.slice(movie.byteOffset, movie.byteOffset + movie.length) };
  const prep = await A.images.prepare(file);
  assert.equal(prep.animated, true);
  assert.deepEqual(plain(prep.original), { type: 'image/gif', data: 'QUJD', bytes: movie.length });
  assert.equal(prep.type, 'image/png', 'the display copy is the first frame, as a PNG');
  assert.deepEqual(plain(calls.at(-1)), { type: 'image/png', w: 800, h: 600 }, 'no original is re-encoded from the canvas');
});

test('prepare: an animated WebP over 25 MB is not kept as an original; the still path runs instead', async () => {
  const { A } = loadRenderer(() => SMALL);
  const movie = webpWith(true);
  const big = { type: 'image/webp', size: 26 * 1024 * 1024, w: 800, h: 600, arrayBuffer: async () => movie.buffer.slice(movie.byteOffset, movie.byteOffset + movie.length) };
  const prep = await A.images.prepare(big);
  assert.equal(prep.animated, false);
});

test('a still picture is prepared exactly as before: no animated flag, and the original path unchanged', async () => {
  const { A } = loadRenderer(() => SMALL);
  const prep = await A.images.prepare({ type: 'image/jpeg', w: 12000, h: 6000 });
  assert.equal(prep.animated, false);
  assert.deepEqual(plain(prep.original), { type: 'image/jpeg', data: 'QUJD', bytes: SMALL });
});

test('upload of an animated picture marks its id as moving; originalUrl of a GIF marks it too; a still is not marked', async () => {
  const { A } = loadRenderer(() => SMALL);
  A.post = async (p, b) => (p.endsWith('/original') ? { id: 'img-000000000002', type: b.type, bytes: 5 } : { id: 'img-000000000002', type: b.type, bytes: 5 });
  A.get = async () => ({ id: 'img-000000000003', type: 'image/gif', data: 'QUJD' });
  const movie = gifWithFrames(2);
  const file = { type: 'image/gif', size: movie.length, w: 800, h: 600, arrayBuffer: async () => movie.buffer.slice(movie.byteOffset, movie.byteOffset + movie.length) };
  const prep = await A.images.prepare(file);
  await A.images.upload(prep, 'moving.gif');
  assert.equal(A.images.knownAnimated('img-000000000002'), true);
  assert.equal(A.images.knownAnimated('img-000000000009'), false, 'a picture never seen moving is not known to');
  assert.equal(await A.images.originalUrl('img-000000000003'), 'data:image/gif;base64,QUJD');
  assert.equal(A.images.knownAnimated('img-000000000003'), true, 'an original that is a GIF marks its picture');
});

test('videoProblem: an MP4 or WebM of 50 MB or less is fine; another type or a bigger file gets the words to show', () => {
  const { A } = loadRenderer(() => SMALL);
  assert.equal(A.images.videoProblem({ type: 'video/mp4', size: 1000 }), '');
  assert.equal(A.images.videoProblem({ type: 'video/webm', size: 50 * 1024 * 1024 }), '', 'exactly 50 MB is allowed');
  assert.match(A.images.videoProblem({ type: 'video/quicktime', size: 1000 }), /Only MP4 and WebM/);
  assert.match(A.images.videoProblem({ type: 'video/mp4', size: 50 * 1024 * 1024 + 1 }), /over 50 MB/);
  assert.deepEqual(plain(A.images.VIDEO_TYPES), ['video/mp4', 'video/webm']);
});

test('mediaPlan reads the bytes of a GIF or WebP file and gives the doc plan; any other file is never read', async () => {
  const { A } = loadRenderer(() => SMALL);
  const movie = gifWithFrames(2);
  const gif = { type: 'image/gif', size: movie.length, arrayBuffer: async () => movie.buffer.slice(movie.byteOffset, movie.byteOffset + movie.length) };
  assert.deepEqual(plain(await A.images.mediaPlan(gif)), { keep: true, tooBig: false });
  let read = false;
  const png = { type: 'image/png', size: 100, arrayBuffer: async () => { read = true; return new ArrayBuffer(0); } };
  assert.deepEqual(plain(await A.images.mediaPlan(png)), { keep: false, tooBig: false });
  assert.equal(read, false);
});

// ---- blank sketches (app/renderer/images.js): the size and colour plan, and the PNG made from it ----

/**
 * Loads app/renderer/images.js in a vm context with a fake canvas that records each fillRect (with the fillStyle set at that
 * time) and each encode. The blob it gives is blobSize bytes, or null when blobSize is null. File is a plain class with name
 * and type. Returns { A, fills, encodes }.
 */
function loadBlankCanvas(blobSize) {
  const fills = [];
  const encodes = [];
  const document = {
    createElement() {
      const canvas = {
        width: 0,
        height: 0,
        getContext() {
          return {
            fillStyle: '',
            fillRect(x, y, w, h) { fills.push({ colour: this.fillStyle, x, y, w, h }); },
            drawImage() {},
          };
        },
        toBlob(cb, type) {
          encodes.push({ type, w: canvas.width, h: canvas.height });
          cb(blobSize === null ? null : { type, size: blobSize });
        },
      };
      return canvas;
    },
    addEventListener() {},
  };
  class FakeFile {
    constructor(parts, name, opts) {
      this.name = name;
      this.type = opts.type;
      this.size = parts[0].size;
    }
  }
  const ctx = { window: { A: { enc: encodeURIComponent } }, document, File: FakeFile, FileReader: function FakeReader() {} };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', 'images.js'), 'utf8'), ctx, { filename: 'images.js' });
  return { A: ctx.window.A, fills, encodes };
}

test('blankCanvasPlan: 1600 by 1000, white in the light theme whatever the sheet is', () => {
  const { A } = loadBlankCanvas(1000);
  assert.deepEqual(plain(A.images.blankCanvasPlan(false, 'rgb(32, 33, 38)')), { w: 1600, h: 1000, colour: '#ffffff' });
  assert.deepEqual(plain(A.images.blankCanvasPlan(false, null)), { w: 1600, h: 1000, colour: '#ffffff' });
});

test('blankCanvasPlan: Add drawing is 1600 by 1000 in the dark theme too, with the sheet colour as the backdrop', () => {
  const { A } = loadBlankCanvas(1000);
  assert.deepEqual(plain(A.images.blankCanvasPlan(true, 'rgb(32, 33, 38)')), { w: 1600, h: 1000, colour: 'rgb(32, 33, 38)' });
  assert.deepEqual(plain(A.images.blankCanvasPlan(true, null)), { w: 1600, h: 1000, colour: '#202126' });
});

test('blankCanvasPlan: in the dark theme the backdrop is the doc sheet\'s colour, never pure white', () => {
  const { A } = loadBlankCanvas(1000);
  assert.equal(A.images.blankCanvasPlan(true, 'rgb(32, 33, 38)').colour, 'rgb(32, 33, 38)');
  assert.equal(A.images.blankCanvasPlan(true, '#202126').colour, '#202126');
  assert.notEqual(A.images.blankCanvasPlan(true, 'rgb(255, 255, 255)').colour, '#ffffff', 'a white sheet is not used in the dark theme');
  assert.equal(A.images.blankCanvasPlan(true, '#fff').colour, '#202126', 'a white reading falls back to the dark paper');
  assert.equal(A.images.blankCanvasPlan(true, '').colour, '#202126', 'no reading at all falls back to the dark paper');
  assert.equal(A.images.blankCanvasPlan(true, 'url(evil)').colour, '#202126', 'anything that is not a colour falls back');
  assert.equal(A.images.blankCanvasPlan(true, 'rgb(32, 33, 38)').w, 1600);
});

test('blankCanvasFile: a PNG File of the plan\'s size, filled edge to edge with the plan\'s colour', async () => {
  const { A, fills, encodes } = loadBlankCanvas(4000);
  const file = await A.images.blankCanvasFile(A.images.blankCanvasPlan(true, 'rgb(32, 33, 38)'));
  assert.equal(file.name, 'blank-canvas.png');
  assert.equal(file.type, 'image/png');
  assert.deepEqual(encodes, [{ type: 'image/png', w: 1600, h: 1000 }], 'encoded once, as a PNG of 1600 by 1000');
  assert.deepEqual(fills, [{ colour: 'rgb(32, 33, 38)', x: 0, y: 0, w: 1600, h: 1000 }], 'one fill over the whole sheet');
});

test('blankCanvasFile: the plan is optional and gives the white sheet; a file over the 5 MB PNG cap, or a failed encode, is refused', async () => {
  const white = loadBlankCanvas(4000);
  await white.A.images.blankCanvasFile();
  assert.deepEqual(white.fills.map((f) => f.colour), ['#ffffff']);

  const big = loadBlankCanvas(5 * 1024 * 1024 + 1);
  await assert.rejects(() => big.A.images.blankCanvasFile(big.A.images.blankCanvasPlan(false)), /too big/);

  const exact = loadBlankCanvas(5 * 1024 * 1024);
  await assert.doesNotReject(() => exact.A.images.blankCanvasFile(exact.A.images.blankCanvasPlan(false)), 'exactly 5 MB is allowed');

  const broken = loadBlankCanvas(null);
  await assert.rejects(() => broken.A.images.blankCanvasFile(broken.A.images.blankCanvasPlan(false)), /Couldn't make the blank canvas/);
});
