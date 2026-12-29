'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for Image mode's pixel tools, server side and pure: the probe, diff and tile helpers (app/renderer/imagepixels.js) on
// known pixels, the registry entries (schemas, refusals before a page is asked, the diff's picture of before), the diff's
// choice of the earlier picture from the history, and the MCP wrapper handing the diff's picture over as an image block.
// Nothing here needs a browser; the page's side is in test/e2e/studio-image-pixels.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const zlib = require('zlib');

const REPO = path.join(__dirname, '..');
const P = require(path.join(REPO, 'app', 'renderer', 'imagepixels.js'));
const studio = (name) => import(path.join(REPO, 'server', 'studio', name));

// RGBA bytes of w × h pixels, from a function (x, y) => [r, g, b, a].
function rgba(w, h, at) {
  const d = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d.set(at(x, y), (y * w + x) * 4);
  return d;
}
const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];
const GREEN = [0, 255, 0, 255];

// A real RGBA PNG of w x h in one color (no fixture file).
function makePng(w, h, [r, g, b, a = 255] = [200, 30, 30]) {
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
  const row = Buffer.alloc(1 + w * 4);
  for (let x = 0; x < w; x++) row.set([r, g, b, a], 1 + x * 4);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const dataUrl = (buf) => 'data:image/png;base64,' + buf.toString('base64');

// ---- the pure helpers (imagepixels.js) ----------------------------------------------------------------------------

test('palette: the colors most common first, ties by the one met first, and the index that rows use', () => {
  // Blue on the left three columns, then red on top and green below (red and green are met once each, red first).
  const d = rgba(4, 2, (x, y) => (x < 3 ? BLUE : y === 0 ? RED : GREEN));
  const pal = P.palette(d, 4, 2);
  assert.deepEqual(pal.colors.map((e) => e.c), [BLUE, RED, GREEN]);
  assert.equal(P.hexOf(pal.colors[0].c), '#0000ffff');
  assert.equal(pal.colors[0].n, 6);
  assert.equal(pal.index.get(pal.colors[0].key), 0);
  assert.equal(P.paletteLine(pal), 'Palette (most common first, 3 colors): 0=#0000ffff x6 1=#ff0000ff x1 2=#00ff00ff x1');
});

test('region report, runs: index x count per row, rows the same are said once, stats and counts', () => {
  // Two rows of R R B R (red 3, blue 1 per row), starting at image x 10, y 5.
  const d = rgba(4, 2, (x) => (x === 2 ? BLUE : RED));
  const lines = P.regionLines(d, 4, 2, { x0: 10, y0: 5, format: 'runs' });
  assert.equal(lines[0], 'Palette (most common first, 2 colors): 0=#ff0000ff x6 1=#0000ffff x2');
  assert.equal(lines[1], 'Rows (runs: palette index x count):');
  assert.equal(lines[2], 'y=5 x=10: 0x2 1x1 0x1');
  assert.equal(lines[3], 'y=6 same');
  assert.match(lines[4], /^Stats: R min 0 max 255 mean 191\.3; G min 0 max 0 mean 0\.0; B min 0 max 255 mean 63\.8; A min 255 max 255 mean 255\.0\.$/);
  assert.equal(lines[5], 'Distinct colors: 2. Fully transparent pixels: 0. Semi-transparent pixels (alpha 1-254): 0.');
  assert.equal(lines.length, 6, 'no note about semi-transparent colors when there are none');
});

test('a flat 64 × 64 region stays short: one row line and "same" for the rest', () => {
  const d = rgba(64, 64, () => [40, 40, 40, 255]);
  const lines = P.regionLines(d, 64, 64, { x0: 0, y0: 0 });
  assert.equal(lines[2], 'y=0 x=0: 0x64');
  assert.equal(lines[3], 'y=1..63 same');
  assert.equal(lines.length, 3 + 3, 'palette, rows (two lines), stats (two lines and no note)');
  assert.ok(lines.join('\n').length < 450, String(lines.join('\n').length));
});

test('grid rows: one index per pixel; auto picks the shorter of runs and grid (a checker is grid)', () => {
  const checker = rgba(16, 16, (x, y) => ((x + y) % 2 ? BLUE : RED));
  const auto = P.regionLines(checker, 16, 16, { x0: 0, y0: 0 });
  assert.equal(auto[1], 'Rows (grid: one palette index per pixel):');
  assert.equal(auto[2], 'y=0 x=0: 0 1 0 1 0 1 0 1 0 1 0 1 0 1 0 1');
  assert.equal(auto[3], 'y=1 x=0: 1 0 1 0 1 0 1 0 1 0 1 0 1 0 1 0');
  const runs = P.regionLines(checker, 16, 16, { x0: 0, y0: 0, format: 'runs' });
  assert.equal(runs[2], 'y=0 x=0: 0x1 1x1 0x1 1x1 0x1 1x1 0x1 1x1 0x1 1x1 0x1 1x1 0x1 1x1 0x1 1x1');
});

test('stats: a semi-transparent pixel is counted and adds the note that its color is approximate', () => {
  const d = rgba(2, 1, (x) => (x === 0 ? [255, 255, 255, 128] : [0, 0, 0, 0]));
  const lines = P.regionLines(d, 2, 1, { format: 'runs' });
  assert.ok(lines.some((l) => /Fully transparent pixels: 1\. Semi-transparent pixels \(alpha 1-254\): 1\./.test(l)), lines.join('\n'));
  assert.ok(lines.includes(P.SEMI_NOTE));
  assert.match(lines.find((l) => l.startsWith('Stats:')), /A min 0 max 128 mean 64\.0/);
});

test('palette past 64 colors: 64 are listed, the rest are shown as ? in the rows', () => {
  const d = rgba(70, 1, (x) => [x, 0, 0, 255]);
  const lines = P.regionLines(d, 70, 1, { format: 'runs' });
  assert.equal(lines[0], `Palette (most common first, 70 colors): ${Array.from({ length: 64 }, (_, i) => `${i}=#${i.toString(16).padStart(2, '0')}0000ff x1`).join(' ')}, and 6 more not listed (shown as ?)`);
  assert.match(lines[2], / 63x1 \?x6$/);
});

test('points: each line is the color or that the point is off the picture; semi-transparent colors add the note', () => {
  const clear = P.pointLines([{ x: 0, y: 0, c: RED }, { x: 1, y: 0, c: BLUE }, { x: 500, y: 500, c: null }]);
  assert.deepEqual(clear, ['0,0 = 255,0,0,255 #ff0000ff', '1,0 = 0,0,255,255 #0000ffff', '500,500 = outside the image']);
  const semi = P.pointLines([{ x: 42, y: 42, c: [255, 255, 255, 128] }]);
  assert.equal(semi[0], '42,42 = 255,255,255,128 #ffffff80');
  assert.equal(semi[1], P.SEMI_NOTE);
});

test('tiles: how many fit, the cut-short last row and column, and a tile off the picture is an error', () => {
  assert.deepEqual(P.tileCount(100, 70, 32), { cols: 4, rows: 3 });
  assert.deepEqual(P.tileRect(100, 70, 32, 3, 2), { x: 96, y: 64, w: 4, h: 6 });
  assert.deepEqual(P.tileRect(100, 70, 32, 0, 0), { x: 0, y: 0, w: 32, h: 32 });
  assert.throws(() => P.tileRect(100, 70, 32, 4, 0), /Tile 4,0 is not on the picture\. It has 4×3 tiles of 32 px/);
  assert.throws(() => P.tileRect(100, 70, 32, -1, 0), /not on the picture/);
  assert.throws(() => P.tileRect(100, 70, 32, 0.5, 0), /not on the picture/);
});

test('clampRect: a region is cut to the picture, and one wholly off it is null', () => {
  assert.deepEqual(P.clampRect(100, 70, { x: -5, y: 60, w: 20, h: 20 }), { x: 0, y: 60, w: 15, h: 10 });
  assert.deepEqual(P.clampRect(100, 70, { x: 10, y: 10, w: 5, h: 5 }), { x: 10, y: 10, w: 5, h: 5 });
  assert.equal(P.clampRect(100, 70, { x: 100, y: 0, w: 5, h: 5 }), null);
  assert.equal(P.clampRect(100, 70, { x: 0, y: 0, w: 0, h: 5 }), null);
});

test('gridStep: 100 below scale 8; at 8 and up the smallest step that labels at least 64 picture pixels apart', () => {
  assert.equal(P.gridStep(1), 100);
  assert.equal(P.gridStep(4), 100);
  assert.equal(P.gridStep(8), 8);
  assert.equal(P.gridStep(16), 4);
  assert.equal(P.gridStep(32), 2);
  assert.equal(P.gridStep(64), 1);
});

test('diff: one changed pixel is found at its exact x,y with count 1 and a 1 × 1 box; the text names it', () => {
  const a = rgba(64, 64, () => GREEN);
  const b = rgba(64, 64, (x, y) => (x === 37 && y === 21 ? [255, 0, 255, 255] : GREEN));
  const res = P.diff(a, b, 64, 64, 0);
  assert.equal(res.count, 1);
  assert.deepEqual(res.bbox, { x: 37, y: 21, w: 1, h: 1 });
  assert.deepEqual(res.examples, [{ x: 37, y: 21, before: GREEN, after: [255, 0, 255, 255] }]);
  assert.equal(res.mask[21 * 64 + 37], 1);
  assert.equal(res.mask.reduce((n, v) => n + v, 0), 1);
  const lines = P.diffLines(res, { before: { w: 64, h: 64 }, now: { w: 64, h: 64 } });
  assert.equal(lines[0], 'Changed pixels: 1 of 4096 (0.02%).');
  assert.equal(lines[1], 'Bounding box: x 37, y 21, 1×1 px.');
  assert.equal(lines[2], 'Examples (x,y before->after):');
  assert.equal(lines[3], '  37,21 #00ff00ff->#ff00ffff');
});

test('diff: no change is "No pixels changed."; a tolerance hides small moves; examples are capped and the rest counted', () => {
  const a = rgba(8, 8, () => [100, 100, 100, 255]);
  const same = P.diff(a, rgba(8, 8, () => [100, 100, 100, 255]), 8, 8);
  assert.equal(same.count, 0);
  assert.equal(same.bbox, null);
  assert.deepEqual(P.diffLines(same, { before: { w: 8, h: 8 }, now: { w: 8, h: 8 } }), ['No pixels changed.']);
  const nudged = rgba(8, 8, () => [103, 100, 100, 255]);
  assert.equal(P.diff(a, nudged, 8, 8, 2).count, 64, 'a 3-step move is over a tolerance of 2');
  assert.equal(P.diff(a, nudged, 8, 8, 3).count, 0, 'and not over 3');
  const many = P.diff(a, rgba(8, 8, () => [0, 0, 0, 255]), 8, 8);
  const lines = P.diffLines(many, { before: { w: 8, h: 8 }, now: { w: 8, h: 8 } });
  assert.equal(lines.filter((l) => l.startsWith('  ')).length, 12 + 1, '12 examples and the rest said');
  assert.equal(lines.at(-1), '  ... and 52 more.');
});

test('diff: a picture that changed size says so, with the tolerance and the layer named when asked', () => {
  const lines = P.diffLines({ count: 0, total: 1, mask: new Uint8Array(1), examples: [], bbox: null }, { compared: 'step #3 "Fill" (by PM)', layer: 'L2', threshold: 5, before: { w: 64, h: 64 }, now: { w: 80, h: 64 } });
  assert.deepEqual(lines, [
    'Compared with step #3 "Fill" (by PM).',
    'Only layer L2 was compared.',
    'Tolerance: 5 per channel.',
    'The picture changed size: 64×64 before, 80×64 now. Pixels outside a picture count as transparent.',
    'No pixels changed.',
  ]);
});

// ---- the registry: the commands, their schemas, and refusals before a page is asked ----------------------------------

// A fake workspace and page: the page's answer is what the test gives, and every question asked is kept.
function fakeCtx(image, history = [], answer = { info: 'ok' }) {
  const asked = [];
  const ctx = {
    ws: { state: { image }, history },
    image: {
      ask: async (op, args) => {
        asked.push({ op, args });
        return answer;
      },
    },
  };
  return { ctx, asked };
}
const doc = (over = {}) => ({ title: 'T', width: 64, height: 64, layers: [{ id: 'L1', name: 'Base', file: null, x: 0, y: 0, w: 0, h: 0, opacity: 1, blend: 'normal', visible: true, locked: false }], active: 'L1', nextId: 2, selection: null, ...over });

test('catalog: image_probe and image_diff are in, image_look takes scale and tile, and every tool has a description', async () => {
  const { ACTIONS, catalog } = await studio('registry.mjs');
  const byName = Object.fromEntries(ACTIONS.map((a) => [a.name, a]));
  assert.ok(byName.image_probe && byName.image_diff);
  assert.equal(byName.image_probe.group, 'image');
  assert.equal(byName.image_diff.group, 'image');
  assert.match(byName.image_probe.description, /image px|image pixels/);
  assert.match(byName.image_look.description, /scale/);
  assert.match(byName.image_look.description, /Coordinates are image pixels/);
  const look = byName.image_look.input_schema.properties;
  assert.equal(look.scale.type, 'number');
  assert.deepEqual(look.tile.required, ['col', 'row']);
  assert.equal(look.tile_size.type, 'number');
  for (const a of catalog().filter((x) => x.name.startsWith('image_'))) assert.ok(a.description.length > 20, a.name);
  const { z } = require('zod');
  const { studioTools } = await studio('catalog.mjs');
  const tools = studioTools(z);
  assert.ok(tools.some((t) => t.name === 'studio_image_probe'));
  assert.ok(tools.some((t) => t.name === 'studio_image_diff'));
});

test('catalog: the probe\'s points are [x, y] pairs (up to 256); a third number or a missing y is refused', async () => {
  const { z } = require('zod');
  const { studioTools } = await studio('catalog.mjs');
  const probe = z.object(studioTools(z).find((t) => t.command === 'image_probe').inputSchema);
  assert.ok(probe.safeParse({ points: [[0, 0], [63, 63]] }).success);
  assert.ok(!probe.safeParse({ points: [[0, 0, 0]] }).success, 'three numbers');
  assert.ok(!probe.safeParse({ points: [[0]] }).success, 'one number');
  assert.ok(!probe.safeParse({ points: Array.from({ length: 257 }, () => [0, 0]) }).success, 'more than 256');
  assert.ok(!probe.safeParse({ format: 'hex' }).success, 'an unknown format');
  const look = z.object(studioTools(z).find((t) => t.command === 'image_look').inputSchema);
  assert.ok(look.safeParse({ scale: 4, tile: { col: 1, row: 0 }, tile_size: 64 }).success);
  assert.ok(!look.safeParse({ tile: { col: 1 } }).success, 'a tile needs a row');
});

test('image_probe: refused before any page is asked when the arguments are wrong; a good one asks the page for a probe', async () => {
  const { runActionRich } = await studio('registry.mjs');
  const { ctx, asked } = fakeCtx(doc());
  const region = { x: 0, y: 0, w: 4, h: 4 };
  await assert.rejects(runActionRich(ctx, 'image_probe', { region, points: [[1, 1]] }), /region or points, not both/);
  await assert.rejects(runActionRich(ctx, 'image_probe', { format: 'hex' }), /must be one of: auto, runs, grid/);
  await assert.rejects(runActionRich(ctx, 'image_probe', { points: [] }), /needs 1 items/);
  await assert.rejects(runActionRich(ctx, 'image_probe', { points: Array.from({ length: 257 }, () => [0, 0]) }), /takes 256 items/);
  await assert.rejects(runActionRich(ctx, 'image_probe', { region: { x: 0, y: 0, w: 4 } }), /Missing "h"|region/);
  assert.equal(asked.length, 0, 'nothing reached the page');
  const none = fakeCtx(null);
  await assert.rejects(runActionRich(none.ctx, 'image_probe', { region }), /No image is open/);
  const out = await runActionRich(ctx, 'image_probe', { region, format: 'grid', layer: 'L1' });
  assert.equal(out.text, 'ok');
  assert.deepEqual(out.images, []);
  assert.equal(asked[0].op, 'probe');
  assert.deepEqual(asked[0].args, { region, format: 'grid', layer: 'L1', doc: doc() });
});

test('image_look: scale and tile reach the page as they are; a tile needs both col and row', async () => {
  const { runActionRich } = await studio('registry.mjs');
  const png = makePng(4, 4, [1, 2, 3]);
  const { ctx, asked } = fakeCtx(doc(), [], { info: 'tile 0,0', images: [{ label: 't', data: dataUrl(png) }] });
  const out = await runActionRich(ctx, 'image_look', { scale: 4, tile: { col: 0, row: 0 }, tile_size: 16 });
  assert.equal(asked[0].op, 'look');
  assert.deepEqual(asked[0].args.tile, { col: 0, row: 0 });
  assert.equal(asked[0].args.scale, 4);
  assert.equal(out.images.length, 1);
  assert.equal(out.images[0].mime, 'image/png');
  await assert.rejects(runActionRich(ctx, 'image_look', { tile: { col: 0 } }), /Missing "row"/);
});

// ---- image_diff: which earlier picture it compares with -------------------------------------------------------------

// A history step as the workspace keeps it: the whole content before the step, as a JSON string.
const step = (id, label, by, image) => ({ id, label, by, at: '2026-12-14T00:00:00Z', before: JSON.stringify({ web: null, image }) });
const A = doc({ title: 'A' });
const B = doc({ title: 'B' });
const C = doc({ title: 'C' });

test('image_diff: with no step, it compares with the picture before the last step that changed the picture', async () => {
  const { runActionRich } = await studio('registry.mjs');
  // Steps 1..3 changed the picture (A before 2, B before 3); step 4 changed nothing to the picture (it is C before 4, the same as now).
  const history = [step(1, 'New image', 'you', null), step(2, 'Fill', 'PM', A), step(3, 'Rename', 'you', B), step(4, 'Note', 'you', C)];
  const { ctx, asked } = fakeCtx(C, history, { info: 'Changed pixels: 3 of 4096 (0.07%).', images: [] });
  const out = await runActionRich(ctx, 'image_diff', { threshold: 2, layer: 'L1' });
  assert.equal(asked[0].op, 'diff');
  assert.deepEqual(asked[0].args.before, B, 'before step 3, the last step that changed the picture (step 4 did not)');
  assert.equal(asked[0].args.label, 'the picture before step #3 "Rename" (by you)');
  assert.deepEqual(asked[0].args.doc, C);
  assert.equal(asked[0].args.threshold, 2);
  assert.equal(asked[0].args.layer, 'L1');
  assert.match(out.text, /Changed pixels: 3/);
  assert.deepEqual(out.images, [], 'no picture is fine');
});

test('image_diff: step picks the picture just before that step; an unknown step is a clear error', async () => {
  const { runActionRich } = await studio('registry.mjs');
  const history = [step(1, 'New image', 'you', null), step(2, 'Fill', 'PM', A), step(3, 'Rename', 'you', B)];
  const { ctx, asked } = fakeCtx(C, history);
  await runActionRich(ctx, 'image_diff', { step: 2 });
  assert.deepEqual(asked[0].args.before, A);
  assert.equal(asked[0].args.label, 'the picture before step #2 "Fill" (by PM)');
  await assert.rejects(runActionRich(ctx, 'image_diff', { step: 99 }), /No history step 99/);
  assert.equal(asked.length, 1, 'the unknown step asked nothing');
});

test('image_diff: no earlier picture is said plainly, and the page is not asked', async () => {
  const { runActionRich } = await studio('registry.mjs');
  // Only the step that made the picture: there is nothing before it.
  const onlyNew = fakeCtx(A, [step(1, 'New image', 'you', null)]);
  assert.equal(await runActionRich(onlyNew.ctx, 'image_diff', {}).then((o) => o.text), 'No earlier version of the picture to compare.');
  // No step at all.
  const none = fakeCtx(A, []);
  assert.equal((await runActionRich(none.ctx, 'image_diff', {})).text, 'No earlier version of the picture to compare.');
  assert.equal(onlyNew.asked.length + none.asked.length, 0);
  const noImage = fakeCtx(null, []);
  await assert.rejects(runActionRich(noImage.ctx, 'image_diff', {}), /No image is open/);
});

test('image_diff: the page\'s picture comes back as a picture for the PM, with the text', async () => {
  const { runActionRich } = await studio('registry.mjs');
  const png = makePng(20, 20, [255, 0, 255]);
  const history = [step(1, 'Fill', 'PM', A)];
  const { ctx } = fakeCtx(C, history, { info: 'Changed pixels: 1 of 4096 (0.02%).', images: [{ label: 'changes', data: dataUrl(png) }] });
  const out = await runActionRich(ctx, 'image_diff', {});
  assert.equal(out.images.length, 1);
  assert.equal(out.images[0].label, 'changes');
  assert.equal(out.images[0].mime, 'image/png');
  assert.equal(Buffer.from(out.images[0].data, 'base64').compare(png), 0);
  assert.match(out.text, /Changed pixels: 1/);
});

// The MCP wrapper (bin/anvil-mcp) hands image_diff's picture over as an image block after its text, as image_look does.
test('studio_image_diff over MCP: the text, then the picture as an image block; studio_image_probe is listed', { timeout: 60000 }, async () => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const png = makePng(16, 16, [10, 120, 200]);
  const stub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); // the tool list asks for the PM models with no body
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (body.name === 'image_diff') res.end(JSON.stringify({ ok: true, result: 'Changed pixels: 1 of 256 (0.39%).', images: [{ label: 'changes', mime: 'image/png', data: png.toString('base64') }] }));
      else if (body.name === 'image_probe') res.end(JSON.stringify({ ok: true, result: 'Palette (most common first, 1 color): 0=#ff0000ff' }));
      else res.end(JSON.stringify({ ok: true, result: 'plain' }));
    });
  });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const client = new Client({ name: 'image-pixels-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(REPO, 'bin', 'anvil-mcp')], env: { ANVIL_URL: `http://127.0.0.1:${stub.address().port}`, ANVIL_TOKEN: 'main-pm' } }));
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes('studio_image_probe'));
    assert.ok(names.includes('studio_image_diff'));
    const diff = await client.callTool({ name: 'studio_image_diff', arguments: {} });
    assert.equal(diff.content[0].type, 'text');
    assert.match(diff.content[0].text, /Changed pixels: 1/);
    assert.equal(diff.content[1].type, 'image');
    assert.equal(diff.content[1].mimeType, 'image/png');
    assert.equal(Buffer.from(diff.content[1].data, 'base64').compare(png), 0);
    const probe = await client.callTool({ name: 'studio_image_probe', arguments: { points: [[0, 0]] } });
    assert.match(probe.content[0].text, /#ff0000ff/);
    assert.equal(probe.content.filter((c) => c.type === 'image').length, 0);
  } finally {
    await client.close();
    await new Promise((resolve) => stub.close(resolve));
  }
});
