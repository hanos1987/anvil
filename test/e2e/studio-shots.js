'use strict';
// Screenshots of the Studio modes, for a person to look at (not part of npm run e2e). Starts the same chain as studio.test.js
// (studio-harness.js: Chromium -> nginx stand-in -> the real gateway -> the mock backend, never the live Anvil) and saves Home
// and each Studio mode at desktop 1440x900 and phone 390x844, in the light theme and the dark one. On the phone the Studio
// shots have the PM sheet open too (phone-<mode>-pm.png), since the PM is docChat's sheet there.
// Run: cd /opt/anvil && xvfb-run -a -s '-screen 0 1600x1000x24' node test/e2e/studio-shots.js <folder>
// Files: desktop-home.png, desktop-web.png, ..., phone-home.png, phone-web.png, phone-web-pm.png, ..., *-dark.png, and
// phone-drawer.png (the drawer's copy of the mode select). Image mode shows a two-layer picture (sky and sun, then a hill). Web mode also has <size>-web-selected.png (the h1 selected, with the
// Media strip open and an upload in it) and phone-web-outline.png (the left pane's outline open over the preview).
const fs = require('fs');
const path = require('path');
const { start } = require('./studio-harness');

const MODES = ['home', 'doc', 'web', 'image', '3d', 'app', 'cad'];
const SIZES = [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]];

async function main() {
  const out = process.argv[2];
  if (!out) {
    console.error('usage: node test/e2e/studio-shots.js <folder>');
    process.exit(2);
  }
  fs.mkdirSync(out, { recursive: true });
  const h = await start();
  const saved = [];
  // An upload in Media, so the strip has something in it, and the h1's id for the selected shots.
  const studio = await h.mock.studio();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await studio.upload('sky.png', png, 'you');
  const h1 = /\[(e\d+)\] <h1>/.exec(studio.publicState().outline)[1];
  // Image mode: a small picture with two layers (a sky with a sun, then a hill on its own layer), made the way the PM would.
  let imageBuilt = false;
  const buildImage = async (pg) => {
    if (imageBuilt) return;
    imageBuilt = true;
    await pg.evaluate(() => window.A.studio.setMode('image'));
    await pg.locator('#im-menus').waitFor({ state: 'visible', timeout: 15000 });
    await h.mock.studioAction('image_new', { width: 800, height: 600, background: '#bfe3f7', title: 'Hills' }, 'you');
    await h.mock.studioAction('image_draw', { shapes: [
      { kind: 'ellipse', x: 560, y: 70, w: 130, h: 130, fill: '#ffd24a' },
      { kind: 'rect', x: 80, y: 120, w: 220, h: 60, radius: 30, fill: '#ffffff', opacity: 0.9 },
    ] }, 'PM');
    await h.mock.studioAction('image_draw', { new_layer: 'Hill', shapes: [
      { kind: 'path', d: 'M0 600 L0 420 Q200 300 400 400 T800 380 L800 600 Z', fill: '#4caf50' },
      { kind: 'path', d: 'M0 600 L0 500 Q250 420 500 500 T800 480 L800 600 Z', fill: '#2e7d32' },
    ] }, 'PM');
    await pg.locator('#im-layers .im-layer').nth(1).waitFor({ state: 'visible' });
    await pg.evaluate(() => window.A.studio.setMode('home'));
  };
  // Waits for the preview's page in Web mode (the frame loads after the mode shows).
  const previewReady = (pg) => pg.frameLocator('#studio-frame').locator('h1').first().waitFor({ state: 'visible', timeout: 15000 });
  const shot = async (pg, name) => {
    const file = path.join(out, name + '.png');
    await pg.screenshot({ path: file, animations: 'disabled' });
    saved.push(file);
  };
  try {
    for (const [size, viewport] of SIZES) {
      const { page: pg, ctx } = await h.open(size, viewport);
      for (const theme of ['light', 'dark']) {
        const tail = theme === 'dark' ? '-dark' : '';
        // The theme is set on the page only (as settings.js does for a choice), not saved to the mock's settings.
        await pg.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
        for (const mode of MODES) {
          if (mode === 'image') await buildImage(pg);
          await pg.evaluate((m) => window.A.studio.setMode(m), mode);
          if (mode === 'web') await previewReady(pg);
          if (mode === 'image') {
            await pg.locator('#im-layers .im-layer').nth(1).waitFor({ state: 'visible' });
            await pg.waitForTimeout(500);
          }
          await pg.waitForTimeout(150);
          await shot(pg, `${size}-${mode}${tail}`);
          if (mode === 'web') {
            await h.mock.studioAction('web_select', { id: h1 }, 'you');
            await pg.locator('#web-selbar').waitFor({ state: 'visible' });
            await pg.locator('#studio-media-head').click();
            await pg.locator('.web-asset').first().waitFor({ state: 'visible' });
            await pg.waitForTimeout(300);
            await shot(pg, `${size}-web-selected${tail}`);
            if (size === 'phone' && theme === 'light') {
              await pg.locator('#studio-media-head').click();
              await pg.locator('.studio-left-tab[data-pane="page"]').click();
              await pg.waitForTimeout(150);
              await shot(pg, 'phone-web-outline');
              await pg.locator('.studio-left-tab[data-pane="page"]').click();
            } else await pg.locator('#studio-media-head').click();
            await h.mock.studioAction('web_select', { id: '' }, 'you');
          }
          if (size === 'phone' && mode !== 'home') {
            await pg.locator('#studio .doc-chat-rail').click();
            await pg.waitForTimeout(150);
            await shot(pg, `${size}-${mode}-pm${tail}`);
            await pg.locator('#studio .doc-chat-hide').click();
          }
        }
        await pg.evaluate(() => window.A.studio.setMode('home'));
      }
      if (size === 'phone') {
        // The drawer's copy of the mode select, for when an unread or pinned pill hides the top bar's one.
        await pg.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
        await pg.locator('#btn-menu').click();
        await pg.locator('#drawer').waitFor({ state: 'visible' });
        await shot(pg, 'phone-drawer');
        await pg.locator('#btn-menu').click();
      }
      await ctx.close();
    }
  } finally {
    await h.close();
  }
  for (const f of saved) console.log(f);
  if (h.errors.length) {
    console.error('page errors:\n' + h.errors.join('\n'));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
