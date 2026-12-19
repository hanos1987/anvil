'use strict';
// Anvil Studio Image mode's pixel tools, end to end (part of npm run e2e): image_probe reads exact colors the page's canvas holds,
// image_look with scale and tile draws crisp pixels, and image_diff finds what changed. The pictures are built here with real
// pixels (committed as layer PNGs, as the owner's edits are), the PM's commands run through the mock backend, which runs the real
// server/studio module, and the page (a real Chromium) does the pixel work. The PNGs that come back are decoded here and checked
// pixel by pixel. Run: cd /opt/anvil-pixel-tools && flock -o /tmp/anvil-pixel-e2e-b.lock systemd-run --scope -p MemoryMax=6G -p CPUQuota=400% -- env ANVIL_CLAUDE2_DIR=/nonexistent-anvil-test xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/studio-image-pixels.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { start } = require('./studio-harness');

const SHOTS = '/tmp/anvil-e2e';
const DESK = { width: 1280, height: 900 };
const GREEN = [0, 255, 0, 255];
const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];

let h, deskPage;

// ---- PNG in and out, by hand (no image library) ------------------------------------------------------------------------

// A PNG of w × h RGBA pixels (px: w*h*4 bytes, row by row), filter 0 on every row.
function encodePng(w, h, px) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    Buffer.from(px.buffer, px.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// Decodes an 8-bit RGBA PNG (any row filter): { w, h, px }. Throws on anything else, so a wrong format fails the test.
function decodePng(buf) {
  let pos = 8;
  let w = 0;
  let h = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      assert.equal(data[8], 8, 'bit depth 8');
      assert.equal(data[9], 6, 'RGBA');
    } else if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * 4;
  const out = Buffer.alloc(stride * h);
  let rp = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[rp++];
    for (let i = 0; i < stride; i++) {
      const v = raw[rp + i];
      const a = i >= 4 ? out[y * stride + i - 4] : 0;
      const b = y > 0 ? out[(y - 1) * stride + i] : 0;
      const c = i >= 4 && y > 0 ? out[(y - 1) * stride + i - 4] : 0;
      let add = 0;
      if (f === 1) add = a;
      else if (f === 2) add = b;
      else if (f === 3) add = (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else assert.ok(f === 0, `filter ${f}`);
      out[y * stride + i] = (v + add) & 255;
    }
    rp += stride;
  }
  return { w, h, px: new Uint8Array(out) };
}

// The picture a tool returned: the first image, decoded (it must be a PNG).
function pngOf(out, i = 0) {
  assert.equal(out.images[i].mime, 'image/png');
  return decodePng(Buffer.from(out.images[i].data, 'base64'));
}
// The color of one pixel of a decoded picture, as [r, g, b, a].
const at = (pic, x, y) => [...pic.px.subarray((y * pic.w + x) * 4, (y * pic.w + x) * 4 + 4)];
const same = (a, b) => a.join() === b.join();

// The test pictures. Pattern (64 × 64): solid green, a 1-pixel red and blue checker in the top left 16 × 16, a solid red block at
// x 48-63, y 0-15. Glass (8 × 8, a layer at 40,40): clear except one white pixel at its own 2,2 (image 42,42), half see-through.
function patternPixels() {
  const px = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      let c = GREEN;
      if (x < 16 && y < 16) c = (x + y) % 2 === 0 ? RED : BLUE;
      else if (x >= 48 && y < 16) c = RED;
      px.set(c, (y * 64 + x) * 4);
    }
  }
  return px;
}
function glassPixels() {
  const px = new Uint8Array(8 * 8 * 4);
  px.set([255, 255, 255, 128], (2 * 8 + 2) * 4);
  return px;
}
function solidPixels(w, h, c) {
  const px = new Uint8Array(w * h * 4);
  for (let p = 0; p < w * h; p++) px.set(c, p * 4);
  return px;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(80);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}

// Puts a picture in place as the owner's own edit (an upload or a commit in Image mode), with one PNG per layer.
async function commitPicture(title, width, height, layers) {
  const studio = await h.mock.studio();
  const files = {};
  const docLayers = layers.map((l, i) => {
    files[i] = 'data:image/png;base64,' + encodePng(l.w, l.h, l.px).toString('base64');
    return { id: l.id, name: l.name, file: `new:${i}`, x: l.x, y: l.y, w: l.w, h: l.h, opacity: 1, blend: 'normal', visible: true, locked: false };
  });
  const r = await studio.imageCommit({ label: `Make ${title}`, doc: { title, width, height, nextId: layers.length + 1, active: layers[layers.length - 1].id, layers: docLayers }, files }, 'you');
  assert.equal(r.status, 200, 'the picture was saved');
  await until(async () => (await h.mock.studio()).publicState().image?.title === title, `the picture ${title} on the server`);
}

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  h = await start();
  const desk = await h.open('desk', DESK);
  deskPage = desk.page;
  await commitPicture('Pattern', 64, 64, [
    { id: 'L1', name: 'Pattern', x: 0, y: 0, w: 64, h: 64, px: patternPixels() },
    { id: 'L2', name: 'Glass', x: 40, y: 40, w: 8, h: 8, px: glassPixels() },
  ]);
});

after(async () => {
  if (h) await h.close();
});

// ---- image_probe -------------------------------------------------------------------------------------------------------

test('probe: a region of a fine checker lists two colors, the rows as runs, and exact counts', async () => {
  const out = await h.mock.studioAction('image_probe', { region: { x: 0, y: 0, w: 16, h: 16 }, format: 'runs' }, 'PM');
  const lines = out.result.split('\n');
  assert.ok(lines[0].startsWith('Probe of all visible layers on "Pattern"'), lines[0]);
  assert.ok(lines.includes('Region x 0, y 0, 16×16 px (256 pixels).'), lines.join('\n'));
  assert.ok(lines.includes('Palette (most common first, 2 colors): 0=#ff0000ff x128 1=#0000ffff x128'), lines.join('\n'));
  // Red is on the even pixels of row 0 (x + y even), so its runs are 0x1 1x1 ... and row 1 starts blue.
  assert.ok(lines.includes(`y=0 x=0: ${Array.from({ length: 16 }, (_, x) => `${x % 2}x1`).join(' ')}`), lines.join('\n'));
  assert.ok(lines.includes(`y=1 x=0: ${Array.from({ length: 16 }, (_, x) => `${(x + 1) % 2}x1`).join(' ')}`));
  assert.ok(lines.includes('y=15 x=0: ' + Array.from({ length: 16 }, (_, x) => `${(x + 15) % 2}x1`).join(' ')));
  assert.ok(lines.includes('Distinct colors: 2. Fully transparent pixels: 0. Semi-transparent pixels (alpha 1-254): 0.'), lines.join('\n'));
  assert.ok(lines.some((l) => /Stats: .*A min 255 max 255 mean 255\.0\./.test(l)), 'alpha is 255 everywhere');
});

test('probe: a solid red block is one run per row, and a flat 64 × 64 area stays short', async () => {
  const red = await h.mock.studioAction('image_probe', { region: { x: 48, y: 0, w: 16, h: 16 } }, 'PM');
  const rl = red.result.split('\n');
  assert.ok(rl.includes('Palette (most common first, 1 color): 0=#ff0000ff x256'), red.result);
  assert.ok(rl.includes('y=0 x=48: 0x16'), red.result);
  assert.ok(rl.includes('y=1..15 same'), red.result);
  assert.ok(rl.includes('Distinct colors: 1. Fully transparent pixels: 0. Semi-transparent pixels (alpha 1-254): 0.'), red.result);

  await commitPicture('Flat', 64, 64, [{ id: 'L1', name: 'Flat', x: 0, y: 0, w: 64, h: 64, px: solidPixels(64, 64, [51, 102, 153, 255]) }]);
  const flat = await h.mock.studioAction('image_probe', { region: { x: 0, y: 0, w: 64, h: 64 } }, 'PM');
  assert.ok(flat.result.length < 800, `short: ${flat.result.length} characters`);
  const fl = flat.result.split('\n');
  assert.ok(fl.length <= 10, `${fl.length} lines`);
  assert.ok(fl.includes('Palette (most common first, 1 color): 0=#336699ff x4096'), flat.result);
  assert.ok(fl.includes('y=0 x=0: 0x64') && fl.includes('y=1..63 same'), flat.result);
});

test('probe: points give each color, with x,y in image pixels; a point off the picture says so', async () => {
  await commitPicture('Pattern', 64, 64, [
    { id: 'L1', name: 'Pattern', x: 0, y: 0, w: 64, h: 64, px: patternPixels() },
    { id: 'L2', name: 'Glass', x: 40, y: 40, w: 8, h: 8, px: glassPixels() },
  ]);
  const out = await h.mock.studioAction('image_probe', { points: [[0, 0], [1, 0], [63, 63], [48, 0], [500, 500]] }, 'PM');
  const lines = out.result.split('\n');
  assert.ok(lines.includes('0,0 = 255,0,0,255 #ff0000ff'), out.result);
  assert.ok(lines.includes('1,0 = 0,0,255,255 #0000ffff'), out.result);
  assert.ok(lines.includes('63,63 = 0,255,0,255 #00ff00ff'), out.result);
  assert.ok(lines.includes('48,0 = 255,0,0,255 #ff0000ff'), out.result);
  assert.ok(lines.includes('500,500 = outside the image'), out.result);
});

test('probe of one layer: the layer is read on its own (its offset applied); the one white pixel is half see-through', async () => {
  const out = await h.mock.studioAction('image_probe', { layer: 'L2', points: [[40, 40], [42, 42]] }, 'PM');
  const lines = out.result.split('\n');
  assert.ok(lines[0].startsWith('Probe of layer L2 "Glass" on "Pattern"'), lines[0]);
  assert.ok(lines.includes('40,40 = 0,0,0,0 #00000000'), out.result);
  assert.ok(lines.includes('42,42 = 255,255,255,128 #ffffff80'), out.result);
  assert.ok(lines.some((l) => l.startsWith('The colors of semi-transparent pixels are approximate')), 'the note comes with a semi-transparent pixel');

  const region = await h.mock.studioAction('image_probe', { layer: 'L2', region: { x: 40, y: 40, w: 4, h: 4 } }, 'PM');
  assert.ok(region.result.includes('Semi-transparent pixels (alpha 1-254): 1'), region.result);
  assert.ok(region.result.includes('Fully transparent pixels: 15'), region.result);
  assert.match(region.result, /Stats: R min 0 max 255 mean .*; A min 0 max 128 mean 8\.0\./);

  // The whole picture at 42,42 is the white pixel over green, opaque.
  const all = await h.mock.studioAction('image_probe', { points: [[42, 42]] }, 'PM');
  assert.match(all.result, /^42,42 = \d+,\d+,\d+,255 #[0-9a-f]{8}$/m);
});

test('probe refuses what it cannot read, and says why', async () => {
  await assert.rejects(h.mock.studioAction('image_probe', { region: { x: 0, y: 0, w: 4, h: 4 }, points: [[1, 1]] }, 'PM'), /region or points, not both/);
  await assert.rejects(h.mock.studioAction('image_probe', { region: { x: 0, y: 0, w: 100, h: 100 } }, 'PM'), /at most 4096 pixels \(64×64\); this one is 100×100/);
  await assert.rejects(h.mock.studioAction('image_probe', { region: { x: 200, y: 0, w: 4, h: 4 } }, 'PM'), /off the picture/);
  await assert.rejects(h.mock.studioAction('image_probe', { layer: 'L9', points: [[0, 0]] }, 'PM'), /No layer L9/);
  await assert.rejects(h.mock.studioAction('image_probe', {}, 'PM'), /Give a region \(up to 64×64 pixels\) or points/);
});

// ---- image_look with scale and tile ----------------------------------------------------------------------------------

test('look at scale 1: a 16 × 16 tile of the fine checker is exact, every pixel one of its two colors', async () => {
  const out = await h.mock.studioAction('image_look', { scale: 1, tile: { col: 0, row: 0 }, tile_size: 16 }, 'PM');
  const pic = pngOf(out);
  assert.equal(pic.w, 16);
  assert.equal(pic.h, 16);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) assert.ok(same(at(pic, x, y), (x + y) % 2 === 0 ? RED : BLUE), `pixel ${x},${y}: ${at(pic, x, y)}`);
  assert.match(out.result, /tile 0,0 of 4×4 \(16 px tiles\)/);
  assert.match(out.result, /scale 1 \(each image pixel is 1×1 picture pixels\)/);
  assert.match(out.result, /next: tile \{col:1,row:0\}/);
});

test('look at scale 4: each image pixel is a 4 × 4 square of its exact color, no blending at the edges', async () => {
  const out = await h.mock.studioAction('image_look', { scale: 4, region: { x: 0, y: 0, w: 8, h: 8 } }, 'PM');
  const pic = pngOf(out);
  assert.equal(pic.w, 32);
  assert.equal(pic.h, 32);
  for (let Y = 0; Y < 32; Y++) {
    for (let X = 0; X < 32; X++) {
      const x = X >> 2;
      const y = Y >> 2;
      assert.ok(same(at(pic, X, Y), (x + y) % 2 === 0 ? RED : BLUE), `picture pixel ${X},${Y} (image ${x},${y}): ${at(pic, X, Y)}`);
    }
  }
  assert.match(out.result, /region 0,0 8×8: image rectangle x 0-7, y 0-7 \(8×8 px\), shown at 32×32, scale 4/);
});

test('look at scale 4 over a red block and the green edge: the edge pixels are not mixed', async () => {
  // Image x 44-51, y 0-3: green (x < 48) meets red (x >= 48), a hard edge that a smoothed zoom would blur.
  const out = await h.mock.studioAction('image_look', { scale: 4, region: { x: 44, y: 0, w: 8, h: 4 } }, 'PM');
  const pic = pngOf(out);
  for (let Y = 0; Y < 16; Y++) for (let X = 0; X < 32; X++) assert.ok(same(at(pic, X, Y), X < 16 ? GREEN : RED), `${X},${Y}: ${at(pic, X, Y)}`);
});

test('tiles step through the picture: col and row are right, the next hint follows, and a tile off the picture is refused', async () => {
  const first = await h.mock.studioAction('image_look', { scale: 1, tile: { col: 0, row: 0 }, tile_size: 32 }, 'PM');
  assert.match(first.result, /tile 0,0 of 2×2 \(32 px tiles\): image rectangle x 0-31, y 0-31 \(32×32 px\)/);
  assert.match(first.result, /next: tile \{col:1,row:0\}/);
  assert.ok(same(at(pngOf(first), 0, 0), RED), 'the top left pixel of tile 0,0 is red');

  const second = await h.mock.studioAction('image_look', { scale: 1, tile: { col: 1, row: 0 }, tile_size: 32 }, 'PM');
  assert.match(second.result, /tile 1,0 of 2×2 \(32 px tiles\): image rectangle x 32-63, y 0-31/);
  assert.match(second.result, /next: tile \{col:0,row:1\}/);

  const last = await h.mock.studioAction('image_look', { scale: 1, tile: { col: 1, row: 1 }, tile_size: 32 }, 'PM');
  assert.match(last.result, /tile 1,1 of 2×2 \(32 px tiles\): image rectangle x 32-63, y 32-63 \(32×32 px\)/);
  assert.match(last.result, /That is the last tile\./);
  const lastPic = pngOf(last);
  assert.ok(same(at(lastPic, 0, 0), GREEN), 'image pixel 32,32 is green');
  assert.ok(same(at(lastPic, 31, 31), GREEN), 'image pixel 63,63 is green');

  await assert.rejects(h.mock.studioAction('image_look', { scale: 1, tile: { col: 2, row: 0 }, tile_size: 32 }, 'PM'), /Tile 2,0 is not on the picture/);
  await assert.rejects(h.mock.studioAction('image_look', { scale: 1, region: { x: 0, y: 0, w: 4, h: 4 }, tile: { col: 0, row: 0 } }, 'PM'), /region or tile, not both/);
});

test('scale with no tile or region shows tile 0,0 (at scale 2 a tile is 384 image px, so the whole 64 × 64 is one tile, 128 × 128 pixels)', async () => {
  const out = await h.mock.studioAction('image_look', { scale: 2 }, 'PM');
  const pic = pngOf(out);
  assert.equal(pic.w, 128);
  assert.equal(pic.h, 128);
  assert.match(out.result, /tile 0,0 of 1×1 \(384 px tiles\)/);
  assert.ok(same(at(pic, 0, 0), RED) && same(at(pic, 1, 1), RED) && same(at(pic, 2, 0), BLUE), 'the checker is crisp at scale 2');
});

// ---- image_diff ---------------------------------------------------------------------------------------------------------

test('diff: one changed pixel is found at its exact x,y with count 1 and a 1 × 1 box; the picture marks it in magenta', async () => {
  await commitPicture('Pattern', 64, 64, [
    { id: 'L1', name: 'Pattern', x: 0, y: 0, w: 64, h: 64, px: patternPixels() },
    { id: 'L2', name: 'Glass', x: 40, y: 40, w: 8, h: 8, px: glassPixels() },
  ]);
  await h.mock.studioAction('image_draw', { shapes: [{ kind: 'rect', x: 37, y: 21, w: 1, h: 1, fill: '#ff00ff' }], new_layer: 'Dot' }, 'PM');

  const out = await h.mock.studioAction('image_diff', {}, 'PM');
  const lines = out.result.split('\n');
  assert.ok(lines[0].startsWith('Compared with the picture before step #'), lines[0]);
  assert.ok(lines.includes('Changed pixels: 1 of 4096 (0.02%).'), out.result);
  assert.ok(lines.includes('Bounding box: x 37, y 21, 1×1 px.'), out.result);
  assert.ok(lines.includes('  37,21 #00ff00ff->#ff00ffff'), out.result);

  assert.equal(out.images.length, 1, 'one picture (a 64 px picture needs no zoom)');
  const pic = pngOf(out);
  assert.equal(pic.w, 64);
  assert.equal(pic.h, 64);
  assert.ok(same(at(pic, 37, 21), [255, 0, 255, 255]), `the change: ${at(pic, 37, 21)}`);
  assert.ok(same(at(pic, 36, 20), [255, 0, 255, 255]) && same(at(pic, 38, 22), [255, 0, 255, 255]), 'the mark is 3 × 3 around it');
  // The rest is faded gray: the picture's own green is no longer green.
  const far = at(pic, 5, 5);
  assert.ok(far[0] === far[1] && far[1] === far[2] && far[0] > 150 && far[0] < 255, `faded to gray: ${far}`);
  // The box is outlined in yellow, 2 pixels out.
  assert.ok(same(at(pic, 35, 21).slice(0, 3), [255, 212, 0]), `the box: ${at(pic, 35, 21)}`);
  fs.writeFileSync(path.join(SHOTS, 'studio-image-pixels-diff.png'), Buffer.from(out.images[0].data, 'base64'));

  // The same picture with only layer L1 compared: the dot is on its own layer, so nothing changed there.
  const layerOnly = await h.mock.studioAction('image_diff', { layer: 'L1' }, 'PM');
  assert.ok(layerOnly.result.split('\n').includes('No pixels changed.'), layerOnly.result);
  assert.ok(layerOnly.result.includes('Only layer L1 was compared.'));
  assert.deepEqual(layerOnly.images ?? [], []);
});

test('diff of a small change on a big picture also gives the box zoomed, before | now', async () => {
  const big = 200;
  await commitPicture('Big', big, big, [{ id: 'L1', name: 'Field', x: 0, y: 0, w: big, h: big, px: solidPixels(big, big, GREEN) }]);
  await h.mock.studioAction('image_draw', { shapes: [{ kind: 'rect', x: 150, y: 60, w: 1, h: 1, fill: '#ff00ff' }], new_layer: 'Dot' }, 'PM');
  const out = await h.mock.studioAction('image_diff', {}, 'PM');
  assert.ok(out.result.includes('Bounding box: x 150, y 60, 1×1 px.'), out.result);
  assert.equal(out.images.length, 2, 'the picture, and the zoomed box');
  const zoom = pngOf(out, 1);
  // The box is the change with 2 pixels around it: 5 × 5 at 72 times, two panels and a gap, under an 18 px heading.
  assert.equal(zoom.w, 5 * 72 * 2 + 16);
  assert.equal(zoom.h, 5 * 72 + 18);
  assert.ok(same(at(zoom, 2 * 72 + 36, 18 + 2 * 72 + 36), GREEN), 'before: the dot is not there');
  assert.ok(same(at(zoom, 5 * 72 + 16 + 2 * 72 + 36, 18 + 2 * 72 + 36), [255, 0, 255, 255]), 'now: the dot, in magenta, at the same spot');
});

test('diff with no change to the picture says so; no picture is needed for that', async () => {
  // A new step that moves nothing: a note on a layer that is not shown changes the picture document but no pixels.
  await commitPicture('Pattern', 64, 64, [
    { id: 'L1', name: 'Pattern', x: 0, y: 0, w: 64, h: 64, px: patternPixels() },
    { id: 'L2', name: 'Glass', x: 40, y: 40, w: 8, h: 8, px: glassPixels() },
  ]);
  const studio = await h.mock.studio();
  const pic = studio.publicState().image;
  const renamed = { ...pic, layers: pic.layers.map((l) => (l.id === 'L2' ? { ...l, name: 'Glass (renamed)' } : l)) };
  await studio.imageCommit({ label: 'Rename Glass', doc: renamed, files: {} }, 'you');
  const out = await h.mock.studioAction('image_diff', {}, 'PM');
  assert.ok(out.result.split('\n').includes('No pixels changed.'), out.result);
  assert.deepEqual(out.images ?? [], []);
});
