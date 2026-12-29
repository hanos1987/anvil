'use strict';
// Anvil Studio modes, 3D mode (M4), end to end (part of npm run e2e): the three.js viewport on the server's scene, the PM's
// commands drawn on the owner's page, the owner's clicks, keys and gizmo drags seen by the PM, the look the PM asks of an open page, models
// with textures inside them under the page's CSP, play mode, a phone, and a browser without WebGL. The browser chain is the one
// studio.test.js uses (studio-harness.js). WebGL is SwiftShader, on the CPU. Desktop at 1600x1000, phone at 390x844.
// Run: xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/studio-3d.test.js
// Screenshots go to $ANVIL_SHOTS (default /tmp/anvil-e2e) as studio-3d-*.png.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { start } = require('./studio-harness');
const { viewNote } = require('../../server/pm.js');
const { ownerName } = require('../../server/local.js');

const SHOTS = process.env.ANVIL_SHOTS || '/tmp/anvil-e2e';
const DESK = { width: 1600, height: 1000 };
const PHONE = { width: 390, height: 844 };
const SWIFTSHADER = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
// What the page's CSP refused, kept for the test to read.
const CSP = "document.addEventListener('securitypolicyviolation', (e) => (window.__csp = window.__csp || []).push(e.violatedDirective + ' ' + e.blockedURI));";

let h, page;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 20000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(100);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}
const shot = (pg, name) => pg.screenshot({ path: path.join(SHOTS, name), animations: 'disabled' });

const studio = async () => h.mock.studio();
const stateOf = async () => (await studio()).publicState();
const act = async (name, input, by = 'PM') => (await h.mock.studioAction(name, input, by)).result;
const look = (input) => h.mock.studioAction('3d_look', input, 'PM');
const objects = async () => (await stateOf()).scene.objects;
const steps = async () => (await stateOf()).history.map((s) => `${s.label} (${s.by})`);
const stats = (pg) => pg.evaluate(() => window.A.studio3d.stats());
// The server's words for what is pointed at, as pm.js asks for them.
const pointerText = async () => {
  const s = await studio();
  return (id) => s.pointerText(id);
};

// How many of a picture's pixels pass the test (r, g, b) => boolean, and how many different colors it has.
function pixels(pg, dataUrl, passes) {
  return pg.evaluate(([url, source]) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      const [rr, gg, bb, min] = source;
      const inside = (v, [lo, hi]) => v >= lo && v <= hi;
      let hits = 0;
      const colors = new Set();
      for (let i = 0; i < d.length; i += 4) {
        if (inside(d[i], rr) && inside(d[i + 1], gg) && inside(d[i + 2], bb)) hits++;
        if (i % 64 === 0) colors.add(`${d[i] >> 3},${d[i + 1] >> 3},${d[i + 2] >> 3}`);
      }
      resolve({ hits, colors: colors.size, width: c.width, height: c.height, share: hits / (d.length / 4) });
    };
    img.onerror = () => reject(new Error('not a picture'));
    img.src = url;
  }), [dataUrl, passes]);
}
const RED = [[90, 255], [0, 60], [0, 60]];
const MAGENTA = [[180, 255], [0, 80], [180, 255]];
const CYAN = [[0, 80], [180, 255], [180, 255]];
const asUrl = (image) => `data:${image.mime};base64,${image.data}`;
const canvasShot = async (pg) => 'data:image/png;base64,' + (await pg.locator('#three-viewport canvas').screenshot()).toString('base64');

async function enter3d(pg) {
  await pg.evaluate(() => window.A.studio.setMode('3d'));
  await pg.locator('#three-viewport canvas').waitFor({ state: 'visible' });
  await until(async () => (await stats(pg)) && (await pg.locator('#three-msg').isHidden()), 'the viewport is up');
}
// A screen point of a place in the scene.
const screenOf = (pg, point) => pg.evaluate((p) => window.A.studio3d.screenOf(p), point);
const clickAt = async (pg, point) => {
  const [x, y] = await screenOf(pg, point);
  await pg.mouse.click(x, y);
};

// A .glb (or a .gltf with data: addresses) of a 2x2 m square facing +z, painted with one picture, unlit.
function texturedModel(picture, mime, { gltf = false } = {}) {
  const positions = Buffer.from(new Float32Array([-1, 0, 0, 1, 0, 0, 1, 2, 0, -1, 2, 0]).buffer);
  const uvs = Buffer.from(new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]).buffer);
  const indices = Buffer.from(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer);
  const image = gltf ? Buffer.alloc(0) : picture;
  const bin = Buffer.concat([positions, uvs, indices, image]);
  const webp = mime === 'image/webp';
  const json = {
    asset: { version: '2.0' },
    extensionsUsed: ['KHR_materials_unlit', ...(webp ? ['EXT_texture_webp'] : [])],
    ...(webp ? { extensionsRequired: ['EXT_texture_webp'] } : {}),
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }] }],
    materials: [{ extensions: { KHR_materials_unlit: {} }, pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [webp ? { extensions: { EXT_texture_webp: { source: 0 } } } : { source: 0 }],
    images: [gltf ? { uri: `data:${mime};base64,${picture.toString('base64')}` } : { bufferView: 3, mimeType: mime }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-1, 0, 0], max: [1, 2, 0] },
      { bufferView: 1, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 48 },
      { buffer: 0, byteOffset: 48, byteLength: 32 },
      { buffer: 0, byteOffset: 80, byteLength: 12 },
      ...(gltf ? [] : [{ buffer: 0, byteOffset: 92, byteLength: image.length }]),
    ],
    buffers: [{ byteLength: bin.length, ...(gltf ? { uri: `data:application/octet-stream;base64,${bin.toString('base64')}` } : {}) }],
  };
  if (gltf) return Buffer.from(JSON.stringify(json));
  const pad = (b, fill) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4, fill)]);
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(data.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, data]);
  };
  const body = Buffer.concat([chunk('JSON', pad(Buffer.from(JSON.stringify(json)), 0x20)), chunk('BIN\0', pad(bin, 0))]);
  const head = Buffer.alloc(12);
  head.write('glTF', 0, 'latin1');
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + body.length, 8);
  return Buffer.concat([head, body]);
}
// A one-color picture made by the browser (PNG or WebP).
const picture = async (pg, color, mime) => Buffer.from((await pg.evaluate(([color, mime]) => {
  const c = document.createElement('canvas');
  c.width = c.height = 16;
  const g = c.getContext('2d');
  g.fillStyle = color;
  g.fillRect(0, 0, 16, 16);
  return c.toDataURL(mime, 1);
}, [color, mime])).split(',')[1], 'base64');

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  h = await start({ args: SWIFTSHADER });
  ({ page } = await h.open('desk', DESK, { init: CSP }));
});

after(async () => {
  if (h) await h.close();
});

test('a page on Home that never showed 3D answers the PM\'s look, loading three.js then', async () => {
  await act('3d_add', { kind: 'box', name: 'red box', color: '#d01010' });
  assert.equal(await page.evaluate(() => !!window.AnvilThree), false, 'not loaded until it is needed');
  const r = await look({ views: ['front', 'three_quarter'], size: 320 });
  assert.equal(r.images.length, 2);
  assert.match(r.result, /2 views at 320x320: front, three_quarter\./);
  assert.match(r.result, /o1 "red box": box from \(\d+,\d+\) to \(\d+,\d+\) px/);
  for (const im of r.images) {
    assert.ok(Buffer.from(im.data, 'base64').length < 1536 * 1024);
    const seen = await pixels(page, asUrl(im), RED);
    assert.equal(seen.width, 320);
    assert.ok(seen.share > 0.05 && seen.colors > 4, `not blank: ${JSON.stringify(seen)}`);
  }
  assert.equal(await page.evaluate(() => window.A.studio.mode), 'home');
});

test('a PM action adds a box and Morgan\'s page draws it and lists it', async () => {
  await enter3d(page);
  await until(async () => (await pixels(page, await canvasShot(page), RED)).hits > 500, 'the red box is drawn');
  assert.equal(await page.locator('.three-row[data-id="o1"] .three-name').textContent(), 'red box');
  await act('3d_add', { kind: 'cylinder', name: 'post', position: [3, 0.5, 0], color: '#10d010' });
  await page.locator('.three-row[data-id="o2"]').waitFor();
  await until(async () => (await stats(page)).ids.includes('o2'), 'the new object is in the viewport');
  await act('3d_remove', { id: 'o2' });
  await until(async () => !(await stats(page)).ids.includes('o2'), 'and gone again');
});

test('the viewport draws only when something changed', async () => {
  await sleep(1500);
  const a = (await stats(page)).frames;
  await sleep(1500);
  assert.equal((await stats(page)).frames, a, 'no frames while nothing changes');
  await page.evaluate(() => window.A.studio.setMode('home'));
  await act('3d_update', { id: 'o1', color: '#d02020' });
  await sleep(600);
  assert.equal((await stats(page)).frames, a, 'no frames while 3D mode is not on show');
  await enter3d(page);
  await until(async () => (await stats(page)).frames > a, 'drawn again when it is shown');
});

test('Morgan clicks the box: the PM sees it selected', async () => {
  await clickAt(page, [0, 0.5, 0]);
  await until(async () => (await stateOf()).selected3d === 'o1', 'the server has the selection');
  assert.match(await page.locator('#three-sel-text').textContent(), /o1 'red box' · box/);
  await until(async () => (await page.evaluate(() => window.A.tabs.viewContext())).selected === "o1 'red box'", 'the view context names it');
  const view = await page.evaluate(() => window.A.tabs.viewContext());
  assert.equal(viewNote(view, null, await pointerText()), `[${ownerName()} is in 3D mode, pointing at o1 red box, box, 0 0.5 0, layer scene]`);
  await until(async () => h.mock.seen.posts.some((p) => p.path === '/api/view' && p.body.view.selected === "o1 'red box'"), 'the page reported it');
  assert.match(await act('get_state', {}), /selected o1/);
  // A click on nothing clears it; the scene list selects too.
  const box = await page.locator('#three-viewport canvas').boundingBox();
  await page.mouse.click(box.x + 20, box.y + 20);
  await until(async () => (await stateOf()).selected3d === null, 'cleared');
  await page.locator('.three-row[data-id="o1"]').click();
  await until(async () => (await stateOf()).selected3d === 'o1', 'selected from the list');
  await shot(page, 'studio-3d-desktop.png');
});

test('a pick stays while the server\'s news of it is on the way: the PM is never told that nothing is pointed at', async () => {
  await act('3d_select', { id: '' });
  await until(async () => !(await page.evaluate(() => window.A.tabs.viewContext())).selected, 'nothing is picked');
  // The state messages are held back, so the command's own answer comes first.
  await page.evaluate(() => {
    const emit = window.A.emit;
    const held = [];
    window.A.emit = (evt, data) => (evt === 'studio.state' ? held.push(data) : emit(evt, data));
    window.__release = () => { window.A.emit = emit; for (const d of held) emit('studio.state', d); };
  });
  try {
    const answered = page.waitForResponse((r) => r.url().endsWith('/api/studio/action') && /3d_select/.test(r.request().postData() || ''));
    await clickAt(page, [0, 0.5, 0]);
    await (await answered).finished();
    await sleep(500);
    assert.equal((await page.evaluate(() => window.A.tabs.viewContext())).selected, "o1 'red box'");
  } finally {
    await page.evaluate(() => window.__release());
  }
  assert.match(await page.locator('#three-sel-text').textContent(), /o1 'red box' · box/);
  assert.equal((await page.evaluate(() => window.A.tabs.viewContext())).selected, "o1 'red box'");
});

test('W picks Move, a gizmo drag is one named step, and Ctrl+Z takes it back', async () => {
  await page.keyboard.press('w');
  await until(async () => (await stateOf()).tool3d === 'move', 'the move tool');
  await until(async () => (await stats(page)).gizmo === 'o1', 'the gizmo is on the box');
  assert.equal(await page.locator('#studio-tools [data-tool="move"]').getAttribute('aria-pressed'), 'true');
  const before = (await objects())[0].position;
  const count = (await steps()).length;
  const [x, y] = await screenOf(page, before);
  // The gizmo's middle handle moves in the screen's plane.
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 90, y - 40, { steps: 6 });
  await page.mouse.move(x + 180, y - 80, { steps: 6 });
  await shot(page, 'studio-3d-gizmo.png');
  await page.mouse.up();
  await until(async () => JSON.stringify((await objects())[0].position) !== JSON.stringify(before), 'it moved');
  await sleep(400);
  assert.deepEqual((await steps()).slice(count), ['Move o1 "red box" (you)'], 'one drag, one step');
  assert.equal((await stateOf()).selected3d, 'o1', 'the drag did not count as a click');
  await page.keyboard.press('Control+z');
  await until(async () => JSON.stringify((await objects())[0].position) === JSON.stringify(before), 'undone');
  // A click on the gizmo's handle changes nothing (once the page has the undone place too).
  await until(async () => JSON.stringify(await page.evaluate(() => window.A.studioCommon.state.scene.objects[0].position)) === JSON.stringify(before), 'the page has it');
  await sleep(200);
  const undone = (await steps()).length;
  await clickAt(page, before);
  await sleep(400);
  assert.equal((await steps()).length, undone);
  assert.equal((await stateOf()).selected3d, 'o1');
});

test('keys are left alone while Morgan types, Delete removes, and Undo brings it back', async () => {
  const input = page.locator('#pm-input');
  await input.click();
  await page.keyboard.type('qwer');
  await page.keyboard.press('Delete');
  assert.equal(await input.inputValue(), 'qwer');
  assert.equal((await stateOf()).tool3d, 'move');
  assert.equal((await objects()).length, 1);
  await input.fill('');
  await page.locator('.three-row[data-id="o1"]').click();
  await page.keyboard.press('Delete');
  await until(async () => (await objects()).length === 0, 'removed');
  assert.equal((await steps()).at(-1), 'Remove o1 "red box" (you)');
  await page.locator('#three-undo').click();
  await until(async () => (await objects()).length === 1, 'back');
});

test('Morgan adds a shape from the toolbar, and it is selected', async () => {
  await page.locator('#three-add-shape').selectOption('sphere');
  await until(async () => (await objects()).length === 2, 'added');
  const ball = (await objects())[1];
  assert.equal(ball.kind, 'sphere');
  await until(async () => (await stateOf()).selected3d === ball.id, 'the new one is selected');
  await page.locator('#three-del').click();
  await until(async () => (await objects()).length === 1, 'the Delete button removes it');
});

test('textured models show under the page\'s CSP: PNG and WebP inside a .glb, and a .gltf with data: addresses', async () => {
  const cases = [
    ['png-square.glb', texturedModel(await picture(page, '#ff00ff', 'image/png'), 'image/png'), MAGENTA],
    ['webp-square.glb', texturedModel(await picture(page, '#00ffff', 'image/webp'), 'image/webp'), CYAN],
    ['data-square.gltf', texturedModel(await picture(page, '#ff00ff', 'image/png'), 'image/png', { gltf: true }), MAGENTA],
  ];
  let at = -4;
  for (const [name, bytes, color] of cases) {
    await (await studio()).upload(name, bytes, 'you');
    const asset = (await stateOf()).assets.at(-1);
    at += 3;
    await page.locator(`#three-add-model option[value="${asset.id}"]`).waitFor({ state: 'attached' });
    await page.locator('#three-add-model').selectOption(asset.id);
    const o = await until(async () => (await objects()).find((x) => x.asset_id === asset.id), `${name} is in the scene`);
    await act('3d_update', { id: o.id, position: [at, 0, 3] });
    await until(async () => (await stateOf()).measured[o.id], `${name} is measured`);
    assert.deepEqual((await stateOf()).measured[o.id].size.map(Math.round), [2, 2, 0]);
    const r = await look({ target: o.id, views: ['front'], size: 256, padding: 1 });
    const seen = await pixels(page, asUrl(r.images[0]), color);
    assert.ok(seen.share > 0.3, `${name}: the texture is drawn ${JSON.stringify(seen)}`);
    assert.match(await act('3d_get', {}), new RegExp(`\\[${o.id}\\] model from asset ${asset.id} "${name}".*size 2x2x0`));
  }
  assert.deepEqual(await page.evaluate(() => window.__csp || []), [], 'nothing was refused by the CSP');
  await page.locator('#three-frame').click();
  await sleep(1500);
  await shot(page, 'studio-3d-models.png');
});

test('a model that points at another file is refused', async () => {
  await (await studio()).upload('bad.gltf', Buffer.from(JSON.stringify({ asset: { version: '2.0' }, buffers: [{ byteLength: 4, uri: 'https://example.com/x.bin' }] })), 'you');
  const asset = (await stateOf()).assets.at(-1);
  await assert.rejects(look({ target: 'o99' }), /No object o99/);
  await assert.rejects(act('3d_add_model', { asset_id: asset.id }), /points at other files/);
});

test('play mode: walking, and T talks to the PM about what the crosshair is on', async () => {
  for (const o of (await objects()).filter((x) => x.kind === 'model')) await act('3d_remove', { id: o.id });
  await act('3d_update', { id: 'o1', position: [0, 1.5, 0], scale: [6, 3, 0.4], name: 'north wall' });
  await act('3d_select', { id: '' });
  await page.evaluate(() => window.A.studio.setMode('home'));
  await enter3d(page);
  await page.locator('#three-play').click();
  await until(async () => (await stats(page)).playing, 'playing');
  await until(async () => !(await stats(page)).frozen, 'the pointer is locked');
  const frames = (await stats(page)).frames;
  await page.keyboard.down('w');
  await sleep(700);
  await page.keyboard.up('w');
  assert.ok((await stats(page)).frames > frames, 'it draws while playing');
  await until(async () => /o1 "north wall"/.test(await page.locator('#three-look').textContent()), 'the crosshair is on the wall');
  await shot(page, 'studio-3d-play.png');
  await page.keyboard.press('t');
  await until(async () => page.evaluate(() => document.activeElement && document.activeElement.id === 'pm-input'), 'the PM input has the focus');
  await until(async () => (await stateOf()).selected3d === 'o1', 'selected');
  assert.equal(await page.locator('#pm-input').inputValue(), '', 'the t was not typed');
  assert.equal((await stats(page)).frozen, true);
  const view = await page.evaluate(() => window.A.tabs.viewContext());
  const note = viewNote(view, null, await pointerText());
  assert.match(note, new RegExp(`^\\[${ownerName()} is in 3D mode, pointing at o1 north wall, box, 0 1\\.5 0, layer scene \\(looking at it in play mode, \\d+\\.\\d m away\\)\\]$`));
  await page.locator('#three-play').click();
  await until(async () => !(await stats(page)).playing, 'stopped');
});

test('a phone: the viewport fills the width, a tap selects, and nothing scrolls sideways', async () => {
  const phone = await h.open('phone', PHONE, { init: CSP });
  await act('3d_update', { id: 'o1', position: [0, 0.5, 0], scale: [2, 1, 1] });
  await act('3d_select', { id: '' });
  await enter3d(phone.page);
  const box = await phone.page.locator('#three-viewport canvas').boundingBox();
  assert.ok(box.width >= 380 && box.height > 250, JSON.stringify(box));
  await until(async () => (await pixels(phone.page, await canvasShot(phone.page), RED)).hits > 300, 'the box is drawn');
  await clickAt(phone.page, [0, 0.5, 0]);
  await until(async () => (await stateOf()).selected3d === 'o1', 'selected by a tap');
  assert.equal(await phone.page.evaluate(() => document.documentElement.scrollWidth), PHONE.width);
  await phone.page.locator('#three-add-shape').selectOption('cone');
  await until(async () => (await objects()).length === 2, 'added from the phone');
  await until(async () => (await phone.page.locator('#three-sel-text').textContent()).includes('cone'), 'the bar names it');
  await shot(phone.page, 'studio-3d-phone.png');
  await phone.page.locator('.studio-left-tab[data-pane="page"]').click();
  await phone.page.locator('.three-row[data-id="o1"]').waitFor({ state: 'visible' });
  await shot(phone.page, 'studio-3d-phone-scene.png');
  assert.deepEqual(await phone.page.evaluate(() => window.__csp || []), []);
  await phone.ctx.close();
});

test('a browser without WebGL shows a message, keeps the scene list, and raises no page error', async () => {
  const off = await h.open('no-webgl', DESK, {
    init: "const real = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (type, ...a) { return /webgl/.test(type) ? null : real.call(this, type, ...a); };",
  });
  await off.page.evaluate(() => window.A.studio.setMode('3d'));
  await until(async () => /couldn't start WebGL/.test(await off.page.locator('#three-msg').textContent()), 'the message');
  await off.page.locator('.three-row[data-id="o1"]').waitFor();
  await off.page.locator('.three-row[data-id="o1"]').click();
  await until(async () => (await stateOf()).selected3d === 'o1', 'the list still selects');
  assert.equal(await off.page.locator('#three-play').isDisabled(), true);
  await shot(off.page, 'studio-3d-no-webgl.png');
  // A page that can draw answers the PM's look before the one that can't.
  const r = await look({ size: 256 });
  assert.equal(r.images.length, 1);
  await off.ctx.close();
});

test('no page errors', () => {
  assert.deepEqual(h.errors, []);
});
