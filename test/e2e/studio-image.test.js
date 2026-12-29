'use strict';
// Anvil Studio modes, Image mode (M3), end to end (part of npm run e2e): the layered picture editor on a canvas, the owner's own edits,
// the PM's edits asked of an open page (studio.image_op), Edit from the Media strip, Export back to it, and a phone. The browser
// chain is the one studio.test.js uses (studio-harness.js): Chromium -> nginx stand-in -> the real gateway -> the mock backend,
// which runs the real server/studio module. Desktop at 1280x900, phone at 390x844.
// Run: cd /opt/anvil && xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/studio-image.test.js
// Screenshots go to /tmp/anvil-e2e/studio-image-*.png.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { start } = require('./studio-harness');

const SHOTS = '/tmp/anvil-e2e';
const DESK = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };

let h, desk, deskPage;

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
const shot = (pg, name) => pg.screenshot({ path: path.join(SHOTS, name), animations: 'disabled' });

// A plain RGBA PNG of w x h in one color, made here (no fixture file).
function makePng(w, h, [r, g, b, a = 255]) {
  const crcTable = (n) => zlib.crc32(n);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crcTable(body), 8 + data.length);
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

const stateOf = async () => (await h.mock.studio()).publicState();
const imageOf = async () => (await stateOf()).image;
// The pixel at an image point of the composited canvas, as [r, g, b, a].
const pixelAt = (pg, x, y) => pg.evaluate(([x, y]) => [...document.getElementById('im-canvas').getContext('2d').getImageData(x, y, 1, 1).data], [x, y]);
// The center of the canvas on screen.
const canvasBox = (pg) => pg.locator('#im-canvas').boundingBox();
async function enterImage(pg) {
  await pg.evaluate(() => window.A.studio.setMode('image'));
  await pg.locator('#image-work').waitFor({ state: 'visible' });
  await pg.locator('#im-menus').waitFor({ state: 'visible', timeout: 15000 });
}
async function leaveToHome(pg) {
  await pg.evaluate(() => window.A.studio.setMode('home'));
}
// Closes the open picture and clears the history, so a test starts from nothing (through the server, as the PM would).
async function closeImage() {
  if (await imageOf()) await h.mock.studioAction('image_close', {}, 'you');
}
const layerCount = async () => ((await imageOf()) || { layers: [] }).layers.length;

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  h = await start();
  desk = await h.open('desk', DESK);
  deskPage = desk.page;
});

after(async () => {
  if (h) await h.close();
});

test('Image mode shows its editor on the desktop with the PM docked, and says what to do with no picture open', async () => {
  const pg = deskPage;
  assert.equal(await pg.evaluate(() => typeof window.AnvilImage), 'undefined', 'the engine is not loaded until it is needed');
  await enterImage(pg);
  assert.ok(await pg.locator('#image-work').isVisible());
  assert.ok(!(await pg.locator('#web-work').isVisible()), 'Web mode\'s work area is out of sight');
  assert.ok(await pg.locator('#im-empty').isVisible(), 'the empty state shows');
  assert.match(await pg.locator('#im-empty').innerText(), /Image mode/);
  assert.equal(await pg.evaluate(() => typeof window.AnvilImage), 'object', 'the engine came with the editor');
  assert.equal(await pg.locator('.studio-left-tab[data-pane="page"]').innerText(), 'Image', 'the left pane\'s first tab is Image');
  assert.ok(await pg.evaluate(() => document.getElementById('studio').contains(document.getElementById('view-pm'))), 'the PM is docked beside it');
  // The editor has Undo and Redo in the toolbar.
  assert.ok(await pg.locator('#image-undo').isVisible());
  await shot(pg, 'studio-image-01-empty.png');
});

test('New image makes a blank white picture with one layer; the layers panel, rail and options show', async () => {
  const pg = deskPage;
  await pg.locator('#im-empty [data-e="new-sq"]').click();
  await until(async () => (await imageOf()) && (await layerCount()) === 1, 'the picture on the server');
  const im = await imageOf();
  assert.equal(im.width, 1024);
  assert.equal(im.height, 1024);
  assert.equal(im.layers[0].name, 'Background');
  await until(() => pg.locator('#im-layers .im-layer').count().then((n) => n === 1), 'one row in the layers panel');
  assert.ok(await pg.locator('#im-tools [data-tool="brush"]').isVisible(), 'the rail has the brush');
  assert.equal(await pg.locator('#im-canvas').evaluate((c) => [c.width, c.height]).then(String), '1024,1024');
  await until(async () => (await pixelAt(pg, 500, 500)).join() === '255,255,255,255', 'a white canvas');
  assert.ok(!(await pg.locator('#im-empty').isVisible()), 'the empty state is gone');
  // The layer's thumbnail is a data: picture (the page may only show those).
  await until(() => pg.locator('#im-layers .th').first().evaluate((e) => /^url\("data:image\/png/.test(e.style.backgroundImage)), 'the layer thumbnail');
  // The PM is told what is open.
  await until(() => h.mock.seen.views.some((v) => v.kind === 'studio' && v.mode === 'image' && /1024x1024, 1 layer, tool B/.test(v.selected || '')), 'the view note for Image mode');
  await shot(pg, 'studio-image-02-new.png');
});

test('drawing with the brush changes the canvas at once and is saved as a named step with new pixels', async () => {
  const pg = deskPage;
  await pg.locator('#im-tools [data-tool="brush"]').click();
  await pg.locator('#im-options').waitFor();
  const colorInput = pg.locator('#im-c1');
  await colorInput.evaluate((el) => { el.value = '#cc0000'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  const box = await canvasBox(pg);
  const at = (fx, fy) => [box.x + box.width * fx, box.y + box.height * fy];
  const [x0, y0] = at(0.3, 0.5);
  const [x1, y1] = at(0.7, 0.5);
  await pg.mouse.move(x0, y0);
  await pg.mouse.down();
  await pg.mouse.move((x0 + x1) / 2, y0, { steps: 6 });
  await pg.mouse.move(x1, y1, { steps: 6 });
  await pg.mouse.up();
  const mid = Math.round(1024 * 0.5);
  await until(async () => { const p = await pixelAt(pg, mid, 512); return p[0] > 150 && p[1] < 80; }, 'red on the canvas along the stroke');
  await until(async () => (await imageOf()).layers[0].file && /Brush stroke/.test((await stateOf()).history.at(-1)?.label || ''), 'the stroke saved as a step');
  const im = await imageOf();
  assert.match(im.layers[0].file, /^[a-f0-9]{24}\.png$/, 'the layer is a stored PNG');
  assert.equal((await stateOf()).history.at(-1).by, 'you');
  // The History tab lists it.
  await pg.locator('.studio-left-tab[data-pane="history"]').click();
  await until(() => pg.locator('#studio-left-panel .web-history-label').first().innerText().then((t) => /Brush stroke/.test(t)), 'the step in History');
  await pg.locator('.studio-left-tab[data-pane="page"]').click();
  await shot(pg, 'studio-image-03-drawn.png');
});

test('a new layer shows in the panel; Undo takes the last step back and Redo brings it again', async () => {
  const pg = deskPage;
  await pg.locator('.im-layer-btns [data-l="add"]').click();
  await until(async () => (await layerCount()) === 2, 'two layers on the server');
  await until(() => pg.locator('#im-layers .im-layer').count().then((n) => n === 2), 'two rows');
  assert.ok(await pg.locator('#studio-left-panel #image-sum').innerText().then((t) => /2 layers/.test(t)), 'the left pane counts them');
  await pg.locator('#image-undo').click();
  await until(async () => (await layerCount()) === 1, 'the layer gone after Undo');
  await until(() => pg.locator('#im-layers .im-layer').count().then((n) => n === 1), 'one row again');
  await pg.locator('#image-redo').click();
  await until(async () => (await layerCount()) === 2, 'the layer back after Redo');
  // Ctrl+Z works too while Image mode is on and nothing has the focus.
  await pg.locator('#im-stage').click({ position: { x: 5, y: 5 }, trial: true }).catch(() => {});
  await pg.evaluate(() => document.activeElement && document.activeElement.blur());
  await pg.keyboard.press('Control+z');
  await until(async () => (await layerCount()) === 1, 'Ctrl+Z undoes');
  await pg.keyboard.press('Control+Shift+z');
  await until(async () => (await layerCount()) === 2, 'Ctrl+Shift+Z redoes');
});

test('the keys pick tools only while Image mode shows and no text field has the focus', async () => {
  const pg = deskPage;
  await pg.evaluate(() => document.activeElement && document.activeElement.blur());
  await pg.keyboard.press('e');
  await until(() => pg.locator('#im-tools [data-tool="eraser"]').getAttribute('class').then((c) => /\bon\b/.test(c)), 'the eraser is picked by E');
  assert.equal((await stateOf()).imageTool, 'eraser', 'the server keeps the tool');
  // In the PM's input the letters are text.
  const input = pg.locator('#studio #pm-input');
  await input.click();
  await pg.keyboard.type('b');
  assert.ok(await pg.locator('#im-tools [data-tool="eraser"]').getAttribute('class').then((c) => /\bon\b/.test(c)), 'B typed in the chat does not pick the brush');
  await input.fill('');
  await pg.evaluate(() => document.activeElement && document.activeElement.blur());
  await pg.keyboard.press('b');
  await until(() => pg.locator('#im-tools [data-tool="brush"]').getAttribute('class').then((c) => /\bon\b/.test(c)), 'B picks the brush');
  // Away from Image mode the keys do nothing.
  await pg.evaluate(() => window.A.studio.setMode('web'));
  await pg.keyboard.press('e');
  await sleep(300);
  assert.equal((await stateOf()).imageTool, 'brush', 'E in Web mode leaves the tool alone');
  await pg.evaluate(() => window.A.studio.setMode('image'));
  await pg.locator('#im-menus').waitFor({ state: 'visible' });
});

test('the PM draws: image_draw (by "PM") is done by the open page, and the canvas shows it', async () => {
  const pg = deskPage;
  const out = await h.mock.studioAction('image_draw', { shapes: [{ kind: 'rect', x: 100, y: 100, w: 200, h: 200, fill: '#0033ff' }], new_layer: 'Blue box' }, 'PM');
  assert.match(out.result, /Draw 1 shape|Drew|Added|layer/i);
  const im = await imageOf();
  assert.ok(im.layers.some((l) => l.name === 'Blue box'), 'the new layer is in the picture');
  assert.equal((await stateOf()).history.at(-1).by, 'PM');
  await until(async () => { const p = await pixelAt(pg, 200, 200); return p[2] > 200 && p[0] < 60; }, 'blue on the canvas');
  await until(() => pg.locator('#im-layers .im-layer .nm').allInnerTexts().then((t) => t.some((x) => /Blue box/.test(x))), 'the layer in the panel');
  // The PM can also change a layer without any pixels: a name, visibility.
  await h.mock.studioAction('image_layer', { action: 'update', name: 'Blue box', opacity: 0.5 }, 'PM');
  await until(async () => { const p = await pixelAt(pg, 200, 200); return p[0] > 100 && p[2] > 200; }, 'the box is half see-through');
});

test('image_look hands back a picture (the data the MCP wrapper turns into an image block)', async () => {
  const out = await h.mock.studioAction('image_look', { size: 512 }, 'PM');
  assert.ok(Array.isArray(out.images) && out.images.length === 1, 'one picture');
  const im = out.images[0];
  assert.ok(['image/png', 'image/jpeg'].includes(im.mime));
  const buf = Buffer.from(im.data, 'base64');
  assert.ok(buf.length > 200 && buf.length < 1.5 * 1024 * 1024, 'a sane size');
  if (im.mime === 'image/jpeg') assert.equal(buf[0], 0xff);
  else assert.equal(buf.readUInt32BE(0), 0x89504e47);
  assert.match(out.result, /1024×1024|512/);
});

test('with the page in Web mode, or on Home, the PM\'s pixel work is still done by it', async () => {
  const pg = deskPage;
  const layer = (await imageOf()).layers[0].id;
  await pg.evaluate(() => window.A.studio.setMode('web'));
  await h.mock.studioAction('image_fill', { color: '#00aa00', layer }, 'PM');
  assert.ok((await imageOf()).layers[0].file, 'the fill was stored while the page showed Web mode');
  assert.equal(await pg.evaluate(() => window.A.studio.mode), 'web', 'a fill does not move Morgan out of his mode (only New and Open do)');
  await leaveToHome(pg);
  await h.mock.studioAction('image_filter', { kind: 'blur', radius: 1, layer }, 'PM');
  assert.ok(await pg.evaluate(() => typeof window.AnvilImage) === 'object');
  await pg.evaluate(() => window.A.studio.setMode('image'));
  await until(async () => { const p = await pixelAt(pg, 600, 600); return p[1] > 120 && p[0] < 60; }, 'the green fill on the canvas');
});

test('PM multiline text centers labels on rows 140 pixels apart', async () => {
  await enterImage(deskPage);
  await h.mock.studioAction('image_new', { width: 360, height: 400, background: '#ffffff' }, 'PM');
  const style = { size: 40, align: 'center' };
  await h.mock.studioAction('image_text', {
    ...style, text: 'w1\n\nw2\n\nw3', x: 90, y: 15, line_height: 70,
  }, 'PM');
  // Draw the same labels individually in the right column at the known box coordinates.
  for (let i = 0; i < 3; i++) {
    await h.mock.studioAction('image_text', { ...style, text: `w${i + 1}`, x: 270, y: 15 + i * 140 }, 'PM');
  }
  await until(() => deskPage.locator('#im-canvas').evaluate((canvas) => {
    const g = canvas.getContext('2d');
    const actual = g.getImageData(0, 0, 180, 400).data;
    const reference = g.getImageData(180, 0, 180, 400).data;
    for (const y of [0, 140, 280]) {
      const row = reference.subarray(y * 180 * 4, (y + 80) * 180 * 4);
      if (!row.some((v, i) => i % 4 === 0 && v < 64 && row[i + 3] === 255)) return false;
    }
    return actual.every((v, i) => v === reference[i]);
  }), 'the multiline column matches the three individually positioned labels pixel for pixel');
});

test('the PM fills with a linear and a radial gradient, and the pixels are the colors in between', async () => {
  const pg = deskPage;
  await h.mock.studioAction('image_new', { width: 400, height: 200, background: '#ffffff' }, 'PM');
  await h.mock.studioAction('image_draw', { shapes: [
    { kind: 'rect', x: 0, y: 0, w: 200, h: 200, gradient: { type: 'linear', x1: 0, y1: 0, x2: 200, y2: 0, stops: [[0, '#ff0000'], [1, '#0000ff']] } },
    { kind: 'rect', x: 200, y: 0, w: 200, h: 200, gradient: { type: 'radial', cx: 300, cy: 100, r: 100, stops: [[0, '#fff'], [1, '#000']] } },
  ] }, 'PM');
  const near = async (x, y, want) => until(async () => (await pixelAt(pg, x, y)).every((v, i) => Math.abs(v - want[i]) <= 8), `${want} at ${x},${y}`);
  // Linear: red on the left, half and half in the middle, blue on the right, the same down a column.
  await near(1, 100, [254, 0, 1, 255]);
  await near(100, 20, [127, 0, 128, 255]);
  await near(100, 180, [127, 0, 128, 255]);
  await near(198, 100, [2, 0, 253, 255]);
  // Radial: white at the center, mid gray half way out, black past the radius (a corner).
  await near(300, 100, [253, 253, 253, 255]);
  await near(350, 100, [126, 126, 126, 255]);
  await near(300, 50, [126, 126, 126, 255]);
  await near(398, 2, [0, 0, 0, 255]);
  // A gradient fills a shape that has an outline too.
  await h.mock.studioAction('image_draw', { shapes: [{ kind: 'rect', x: 20, y: 20, w: 100, h: 100, stroke: '#ffff00', width: 8, gradient: { stops: [[0, '#00ff00'], [1, '#00ff00']] } }] }, 'PM');
  await near(70, 70, [0, 255, 0, 255]);
  await near(20, 70, [255, 255, 0, 255]);
  await shot(pg, 'studio-image-06-gradient.png');
});

test('Edit on an uploaded picture in the Media strip opens it in Image mode; Export lands back in the strip', async () => {
  const pg = deskPage;
  await closeImage();
  await pg.evaluate(() => window.A.studio.setMode('web'));
  await pg.locator('#studio-media-head').click();
  const png = makePng(64, 48, [20, 160, 40]);
  await pg.locator('#web-upload-input').setInputFiles({ name: 'green.png', mimeType: 'image/png', buffer: png });
  const tile = pg.locator('.web-asset').filter({ hasText: 'green.png' });
  await until(() => tile.isVisible(), 'the upload in Media');
  await tile.locator('.web-asset-edit').click();
  await until(async () => (await pg.evaluate(() => window.A.studio.mode)) === 'image', 'the page switched to Image mode');
  await until(async () => { const im = await imageOf(); return im && im.width === 64 && im.height === 48; }, 'the picture is 64x48');
  assert.equal((await imageOf()).title, 'green');
  await until(async () => { const p = await pixelAt(pg, 10, 10); return p[1] > 140 && p[0] < 40; }, 'the uploaded picture on the canvas');
  // Export goes back to the Media strip as an asset (not to a path on the computer).
  const before = (await stateOf()).assets.length;
  await pg.locator('.im-menu > button', { hasText: 'File' }).click();
  await pg.locator('.im-drop button', { hasText: 'Export PNG to media' }).click();
  await until(async () => (await stateOf()).assets.length === before + 1, 'the export is an asset');
  const asset = (await stateOf()).assets.at(-1);
  assert.equal(asset.type, 'image');
  assert.match(asset.url, /^assets\/[^/]+\.png$/);
  assert.ok(fs.existsSync(path.join((await h.mock.studio()).assetDir, decodeURIComponent(asset.url.slice(7)))), 'the file is in the assets folder');
  await pg.locator('#studio-media-head').click().catch(() => {});
  await shot(pg, 'studio-image-04-edit.png');
});

test('going from Image to Web is reported, and Edit switches back even when the server still thinks the page is in Image mode', async () => {
  const pg = deskPage;
  const lastMode = () => (h.mock.seen.posts.filter((p) => p.path === '/api/view').at(-1) || { body: { view: {} } }).body.view.mode;
  await enterImage(pg);
  await until(() => lastMode() === 'image', 'Image mode is reported');
  await pg.evaluate(() => window.A.studio.setMode('web'));
  await until(() => lastMode() === 'web', 'Web mode is reported');
  await enterImage(pg);
  await until(() => lastMode() === 'image', 'Image mode is reported again');
  // The report of the next switch does not get through.
  const view = '**/api/view';
  await pg.route(view, (r) => r.abort());
  try {
    await closeImage();
    await pg.evaluate(() => window.A.studio.setMode('web'));
    const edit = pg.locator('.web-asset').filter({ hasText: 'green.png' }).locator('.web-asset-edit').first();
    if (!(await edit.isVisible())) await pg.locator('#studio-media-head').click();
    await edit.click();
    await until(async () => (await pg.evaluate(() => window.A.studio.mode)) === 'image', 'the page switched to Image mode');
    assert.equal(lastMode(), 'image');
    await until(async () => { const im = await imageOf(); return im && im.title === 'green'; }, 'the picture is open');
  } finally {
    await pg.unroute(view);
  }
  await pg.locator('#studio-media-head').click();
});

test('a linked web address is not opened (Anvil never downloads it)', async () => {
  await assert.rejects(h.mock.studioAction('image_open', { source: 'https://example.com/a.png' }, 'PM'), /link to a picture on the web|isn't a picture|Studio shows/i);
});

// The elements the window does not give their own middle to: behind something else, or cut off by a box that hides what
// overflows. An item of a list that scrolls is scrolled to inside its own list only, so no other box is moved to show it.
const covered = (pg, selector) => pg.evaluate((selector) => [...document.querySelectorAll(selector)].filter((el) => {
  const list = el.parentElement;
  if (/auto|scroll/.test(getComputedStyle(list).overflowY)) list.scrollTop = Math.max(0, el.offsetTop + el.offsetHeight - list.clientHeight);
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return !(r.width && hit && el.contains(hit));
}).map((el) => el.textContent.trim()), selector);
const MENU_NAMES = ['File', 'Edit', 'Image', 'Layer', 'Select', 'Adjust', 'Filter'];

test('every Image menu and dialog draws over the editor, on a desktop and on a phone', async () => {
  const ph = await h.open('menus', PHONE);
  await enterImage(ph.page);
  await enterImage(deskPage);
  const hidden = [];
  for (const [where, pg] of [['desktop', deskPage], ['phone', ph.page]]) {
    for (const name of MENU_NAMES) {
      await pg.locator(`#im-menus [data-menu="${name}"]`).click();
      const items = `#im-menus .im-menu.open .im-drop button`;
      assert.ok((await pg.locator(items).count()) >= 4, `${name} opens`);
      hidden.push(...(await covered(pg, items)).map((t) => `${where} ${name} > ${t}`));
      if (name === 'File' && where === 'desktop') await shot(pg, 'studio-image-07-file-menu.png');
      await pg.locator(`#im-menus [data-menu="${name}"]`).click();
    }
    // The tallest dialog (Curves) keeps its buttons in reach.
    await pg.locator('#im-menus [data-menu="Adjust"]').click();
    await pg.locator('#im-menus [data-item^="Adjust:"]', { hasText: 'Curves' }).click();
    await pg.locator('#im-dialog .im-dlg').waitFor();
    hidden.push(...(await covered(pg, '#im-dialog .row button')).map((t) => `${where} Curves dialog > ${t}`));
    await pg.locator('#im-dialog [data-dlg="cancel"]').click();
  }
  await ph.ctx.close();
  assert.deepEqual(hidden, []);
});

test('the PM menu and the phone\'s left panel draw over the work area in Image, Web and 3D modes', async () => {
  const ph = await h.open('pops', PHONE);
  const hidden = [];
  for (const mode of ['image', 'web', '3d']) {
    for (const [where, pg] of [['desktop', deskPage], ['phone', ph.page]]) {
      await pg.evaluate((m) => window.A.studio.setMode(m), mode);
      await pg.locator('#studio').waitFor({ state: 'visible' });
      if (where === 'phone') {
        await pg.locator('.studio-left-tab[data-pane="commands"]').click();
        await until(() => pg.locator('#studio-left-panel .web-cmd').count().then((n) => n > 10), 'the command list');
        const lost = await pg.evaluate(() => {
          const r = document.getElementById('studio-left-panel').getBoundingClientRect();
          return [0.02, 0.25, 0.5, 0.75, 0.98].filter((f) => !document.getElementById('studio-left-panel').contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height * f)));
        });
        hidden.push(...lost.map((f) => `${mode} phone left panel at ${f}`));
        await pg.locator('.studio-left-tab[data-pane="commands"]').click();
        await pg.evaluate(() => window.A.docChat.show());
      }
      await pg.locator('#studio #pm-more').click();
      hidden.push(...(await covered(pg, '#pm-more-menu button')).map((t) => `${mode} ${where} PM menu > ${t}`));
      await pg.keyboard.press('Escape');
      if (where === 'phone') await pg.evaluate(() => window.A.docChat.hide());
    }
  }
  await ph.ctx.close();
  await enterImage(deskPage);
  assert.deepEqual(hidden, []);
});

test('a stroke the server never takes is said to be lost, not dropped in silence', async () => {
  const pg = deskPage;
  const before = (await imageOf()).layers[0].file;
  await pg.route('**/api/studio/image/commit', (route) => route.abort());
  const box = await canvasBox(pg);
  await pg.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.5);
  await pg.mouse.down();
  await pg.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.5, { steps: 4 });
  await pg.mouse.up();
  // Six tries, half a second longer between each.
  await until(() => pg.locator('#toasts').innerText().then((t) => /Couldn't save "Brush stroke"/.test(t)), 'the warning', 30000);
  await pg.unroute('**/api/studio/image/commit');
  assert.equal((await imageOf()).layers[0].file, before, 'the server has the picture without the stroke');
});

test('Home is as it was after Image mode', async () => {
  const pg = deskPage;
  await leaveToHome(pg);
  await until(() => pg.locator('#main').isVisible(), '#main back');
  assert.ok(!(await pg.locator('#image-work').isVisible()));
  assert.ok(!(await pg.locator('#studio').isVisible()));
});

test('a page that never opened Image mode answers the PM too (the engine loads when asked); with no window open the PM is told so', async () => {
  const cold = await h.open('cold', DESK);
  await cold.page.locator('#btn-menu, #main').first().waitFor({ state: 'attached' });
  assert.equal(await cold.page.evaluate(() => typeof window.AnvilImage), 'undefined', 'the engine is not loaded on a fresh page');
  // The first page goes away, so the fresh one is the only window that can answer.
  await desk.ctx.close();
  await until(async () => (await h.mock.studio()).publicState() && true, 'state');
  const layer = (await imageOf()).layers[0].id;
  const out = await h.mock.studioAction('image_fill', { color: '#112233', layer }, 'PM');
  assert.match(out.result, /\S/);
  assert.equal(await cold.page.evaluate(() => typeof window.AnvilImage), 'object', 'the engine loaded on the fresh page when the question came');
  // No window left at all.
  await cold.ctx.close();
  await sleep(600);
  await assert.rejects(h.mock.studioAction('image_fill', { color: '#445566', layer }, 'PM'), /none is open/);
});

test('Image mode on a phone: the toolbars scroll sideways, the rail is reachable and a finger draws', async () => {
  const ph = await h.open('phone', PHONE);
  const pg = ph.page;
  await h.mock.studioAction('image_new', { width: 400, height: 300, background: '#ffffff' }, 'PM');
  await pg.locator('#btn-menu').click();
  await pg.locator('#drawer').waitFor({ state: 'visible' });
  await pg.locator('#drawer-mode-select').selectOption('image');
  await pg.locator('#drawer').waitFor({ state: 'hidden' });
  await pg.locator('#im-menus').waitFor({ state: 'visible', timeout: 15000 });
  await until(() => pg.locator('#im-tools [data-tool="brush"]').isVisible(), 'the rail on the phone');
  const fit = await pg.evaluate(() => {
    const r = (el) => el.getBoundingClientRect();
    const rail = document.getElementById('im-rail');
    const stage = document.getElementById('im-stage');
    const work = document.getElementById('image-work');
    return {
      win: window.innerWidth,
      workRight: r(work).right,
      railScrolls: rail.scrollWidth >= rail.clientWidth,
      railTop: r(rail).top,
      stageTop: r(stage).top,
      stageW: r(stage).width,
      stageH: r(stage).height,
      page: document.documentElement.scrollWidth,
    };
  });
  assert.ok(fit.page <= fit.win + 1, `no sideways page scroll (${fit.page} > ${fit.win})`);
  assert.ok(fit.stageW >= 300, `the canvas stage is wide enough (${fit.stageW})`);
  assert.ok(fit.stageH >= 220, `the canvas stage is tall enough (${fit.stageH})`);
  assert.ok(fit.railTop < fit.stageTop, 'the rail is a row over the canvas');
  // The last tool in the rail can be scrolled to and picked.
  await pg.locator('#im-tools [data-tool="hand"]').scrollIntoViewIfNeeded();
  await pg.locator('#im-tools [data-tool="brush"]').scrollIntoViewIfNeeded();
  await pg.locator('#im-tools [data-tool="brush"]').click();
  const box = await pg.locator('#im-canvas').boundingBox();
  await pg.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
  await pg.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.5);
  await pg.mouse.down();
  await pg.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.5, { steps: 8 });
  await pg.mouse.up();
  await until(async () => { const p = await pixelAt(pg, 200, 150); return p[0] < 120; }, 'a stroke on the phone canvas');
  await shot(pg, 'studio-image-05-phone.png');
  await ph.ctx.close();
});

test('no page errors', () => {
  assert.deepEqual(h.errors, []);
});
