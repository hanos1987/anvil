'use strict';
// Anvil desktop UI test. Starts the mock backend, launches the real Electron app against it with
// Playwright, and drives it like the owner would: the top bar and the drawer (projects, to dos, agents), the + menu and
// website tabs, PM chat, terminals, settings, voice (fake microphone), focus messages and the backend-down screen.
// Run: cd /opt/anvil && xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/ui.test.js
// Screenshots go to /tmp/anvil-e2e/.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { _electron } = require('playwright');
const { create } = require('./mock-backend');
const { clickMode } = require('./mode-tabs');

const ROOT = path.resolve(__dirname, '..', '..');
const SHOTS = '/tmp/anvil-e2e';
const TOKEN = 'e2e-token-' + Math.random().toString(16).slice(2);

let mock, app, page, userData, popoutFile, dlDir;
const pageErrors = [];
const consoleErrors = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Poll until fn() is truthy (or throws no more); fail with a message after the timeout.
async function until(fn, what, ms = 8000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(60);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}
const shot = (name) => page.screenshot({ path: path.join(SHOTS, name + '.png') });
const termText = () => page.evaluate(() => {
  const v = [...document.querySelectorAll('.term-view')].find((e) => !e.classList.contains('hidden'));
  return v ? v.querySelector('.xterm-rows').innerText : '';
});

// ---- drawer helpers --------------------------------------------------------------------------
// The projects, to dos and agents live in the drawer, which starts closed. The menu button opens it and Escape closes
// it, the way the owner does it. Both are safe to call when the drawer is already in that state, so a test can always call them.
// Read from the class on #app, which changes at once. The drawer's visibility lags by its 0.2 s slide, so reading that
// right after a dialog closed it would say "still open".
const drawerShown = () => page.evaluate(() => document.getElementById('app').classList.contains('drawer-open'));
async function openDrawer() {
  if (await drawerShown()) return;
  await page.click('#btn-menu');
  await page.locator('#drawer').waitFor({ state: 'visible' });
}
async function closeDrawer() {
  if (!(await drawerShown())) return;
  // Focus may still sit on a project chevron, which does not pass Escape on (see the known-bug test below), so it is
  // taken off first. The cleanup then does not depend on that bug.
  await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
  await page.keyboard.press('Escape');
  await page.locator('#drawer').waitFor({ state: 'hidden' });
}
// A point in the main area to click on the dimmed backdrop. Not the bottom right, where the toasts stack.
const mainAreaPoint = () => page.evaluate(() => ({ x: window.innerWidth - 60, y: 200 }));

// ---- website helpers -------------------------------------------------------------------------
// A small website for the website tab tests, on 127.0.0.1. It sends the headers that normally keep a page out of a
// frame (X-Frame-Options and frame-ancestors), so the test shows Electron lifts them for the frame. The probe line
// says what the page can see: a page in a frame must not see window.anvil.
let site = null;
let siteBase = '';
const SITE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
};
function startSite() {
  return new Promise((resolve) => {
    site = http.createServer((req, res) => {
      const body = req.url.startsWith('/second')
        ? '<h1>Second page</h1><p id="probe">second page here</p>'
        : '<h1>Probe page</h1><p id="probe">probe: running</p>' +
          '<script>document.getElementById("probe").textContent = "probe: anvil bridge is " + typeof window.anvil;</script>';
      res.writeHead(200, SITE_HEADERS);
      res.end('<!doctype html><html><body style="font-family:sans-serif">' + body + '</body></html>');
    });
    site.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + site.address().port));
  });
}

// ---- pictures helpers ----------------------------------------------------------------------------
// A small PNG (a gradient) as base64, drawn by the page's own canvas.
const pngBase64 = (w = 96, h = 64, from = '#e0463c', to = '#3b63cf') => page.evaluate(([w, h, from, to]) => {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  const gr = g.createLinearGradient(0, 0, w, h);
  gr.addColorStop(0, from);
  gr.addColorStop(1, to);
  g.fillStyle = gr;
  g.fillRect(0, 0, w, h);
  return c.toDataURL('image/png').split(',')[1];
}, [w, h, from, to]);

// Puts picture files into a paste, a drop or a drag event on a selector, the way the browser would. Returns whether
// the default was prevented (a picture-only paste is taken over; a file dropped anywhere must never be left to the
// browser, which would open it).
const dispatchFiles = (kind, selector, files) => page.evaluate(({ kind, selector, files }) => {
  const dt = new DataTransfer();
  for (const f of files) {
    const bytes = Uint8Array.from(atob(f.data || ''), (ch) => ch.charCodeAt(0));
    dt.items.add(new File([bytes], f.name, { type: f.type }));
  }
  const ev = kind === 'paste'
    ? new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
    : new DragEvent(kind, { dataTransfer: dt, bubbles: true, cancelable: true });
  document.querySelector(selector).dispatchEvent(ev);
  return ev.defaultPrevented;
}, { kind, selector, files });

// Drops a big, noisy 4000 x 3000 picture made in the page onto the composer. Resolves the original size in bytes.
const dropBigPicture = () => page.evaluate(async () => {
  const w = 4000;
  const h = 3000;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  const img = g.createImageData(w, h);
  for (let i = 0; i < img.data.length; i += 4) {
    img.data[i] = (Math.random() * 256) | 0;
    img.data[i + 1] = (Math.random() * 256) | 0;
    img.data[i + 2] = (Math.random() * 256) | 0;
    img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
  const dt = new DataTransfer();
  dt.items.add(new File([blob], 'big-noise.png', { type: 'image/png' }));
  document.querySelector('#pm-composer').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  return blob.size;
});

// Every picture in a bubble has loaded (naturalWidth above zero), and there is at least one.
const picturesLoaded = (loc) => loc.locator('.bubble-pic img').evaluateAll((imgs) => imgs.length > 0 && imgs.every((i) => i.complete && i.naturalWidth > 0));
const lightboxOpen = () => page.locator('.lightbox').count().then((n) => n > 0);
// The bubble that holds a given picture id (each picture button carries its id as data-id), so a test never
// picks up an older bubble by position.
const bubbleWithPicture = (id) => page.locator('.bubble', { has: page.locator(`.bubble-pic[data-id="${id}"]`) });
// The id of the picture the PM sent in its latest picture entry.
const latestPmPictureId = () => { const e = mock.state.transcript.filter((x) => x.role === 'pm' && x.images).at(-1); return e ? e.images[0].id : null; };

// ---- files helpers -------------------------------------------------------------------------------
// A service-account-like JSON key, about 2.3 KB, with random key material so every run is different.
const serviceAccount = () => Buffer.from(JSON.stringify({
  type: 'service_account',
  project_id: 'anvil-e2e',
  private_key_id: crypto.randomBytes(20).toString('hex'),
  private_key: ['-----BEGIN', 'PRIVATE KEY-----'].join(' ') + '\n' + crypto.randomBytes(1400).toString('base64').match(/.{1,64}/g).join('\n') + '\n' + ['-----END', 'PRIVATE KEY-----'].join(' ') + '\n',
  client_email: 'anvil-e2e@anvil-e2e.iam.gserviceaccount.com',
}, null, 2));
// The size text the page shows for a file of this many bytes, between 1 KB and 1 MB (one decimal).
const kbText = (n) => (n / 1024).toFixed(1) + ' KB';
const b64 = (s) => Buffer.from(s).toString('base64');

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-e2e-ud-'));
  mock = await create({ token: TOKEN }).listen();
  siteBase = await startSite();
  // A fake gnome-terminal first on PATH records how pop-out would open a real terminal window.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-e2e-bin-'));
  popoutFile = path.join(bin, 'popout-args.txt');
  fs.writeFileSync(path.join(bin, 'gnome-terminal'), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done >> '${popoutFile}'\n`, { mode: 0o755 });
  // The wrappit stub on the same PATH, so nothing here reaches the real wrappit.
  fs.symlinkSync(path.join(ROOT, 'test', 'fake', 'wrappit-stub.js'), path.join(bin, 'wrappit'));
  app = await _electron.launch({
    executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'),
    // The test runs as root, so the sandbox is off; GPU is off so the busy graphics cards are never touched.
    args: ['--disable-gpu', '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', path.join(ROOT, 'app/main.js')],
    env: {
      ...process.env, ANVIL_URL: mock.url, ANVIL_TOKEN: TOKEN, ANVIL_USER_DATA: userData, ANVIL_DISABLE_GPU: '1', ANVIL_TMUX_SOCKET: '/tmp/anvil-e2e.sock', PATH: bin + ':' + process.env.PATH,
      CUDA_VISIBLE_DEVICES: '', __GLX_VENDOR_LIBRARY_NAME: 'mesa', LIBGL_ALWAYS_SOFTWARE: '1',
    },
  });
  page = await app.firstWindow();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  // The drawer starts closed, so the project rows are in the page but not visible yet.
  await page.waitForSelector('#project-list .proj', { state: 'attached' });
  // Downloads from the page are saved into a folder of the test's own, not the home folder, so the bytes can be read back.
  dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-e2e-dl-'));
  await app.evaluate(({ session }, folder) => {
    session.defaultSession.on('will-download', (event, item) => { item.setSavePath(folder + '/' + item.getFilename()); });
  }, dlDir);
});

after(async () => {
  if (app) { try { await app.close(); } catch { /* already closed */ } }
  if (mock) await mock.close();
  if (site) site.close();
});

test('window opens with the Anvil title, PM tab and a connected snapshot', async () => {
  assert.equal(await page.title(), 'Anvil');
  assert.equal(await app.evaluate(({ app: a }) => a.getName()), 'Anvil');
  const info = await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    const b = w.getBounds();
    const wp = w.webContents.getLastWebPreferences();
    return { w: b.width, h: b.height, ctx: wp.contextIsolation, node: wp.nodeIntegration, bg: w.getBackgroundColor() };
  });
  assert.equal(info.ctx, true);
  assert.equal(info.node, false);
  assert.ok(info.w >= 1000 && info.h >= 650, `window size ${info.w}x${info.h}`);
  await page.waitForSelector('#tab-pm.active');
  assert.equal(await page.locator('#tab-pm').innerText(), 'Project Manager');
  assert.equal(await page.locator('#tab-pm .tab-x').count(), 0, 'PM tab must not be closable');
  assert.equal(await page.locator('#down').isVisible(), false);
  assert.match(await page.locator('#pm-status').innerText(), /Idle/);
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined', 'no node in the page');
  await shot('01-pm-tab');
});

test('the default view: a top bar with the menu, the usage strip and the wordmark; the drawer and the tab strip start closed', async () => {
  const bar = page.locator('#topbar');
  assert.equal(await bar.locator('#btn-menu').count(), 1, 'menu button in the top bar');
  assert.equal(await bar.locator('#usage-strip').count(), 1, 'usage strip in the top bar');
  assert.equal(await bar.locator('#wordmark').count(), 1, 'wordmark in the top bar');
  assert.equal(await page.locator('#btn-menu').getAttribute('aria-expanded'), 'false');
  const top = await bar.boundingBox();
  assert.ok(top.y < 1, 'the top bar is at the top: ' + JSON.stringify(top));
  // On a desktop the bar is two rows (26 px and 44 px) and a 1 px hairline: 71 px. (The phone keeps its own height.)
  if (await page.evaluate(() => window.innerWidth >= 821)) assert.equal(Math.round(top.height), 71, 'the desktop top bar is 71 px: ' + JSON.stringify(top));
  // Nothing from the drawer shows until the menu button is pressed.
  assert.equal(await page.locator('#drawer').isVisible(), false, 'drawer closed');
  assert.equal(await page.locator('#project-list').isVisible(), false, 'no project list');
  assert.equal(await page.locator('#agent-list').isVisible(), false, 'no agent list');
  assert.equal(await page.locator('#btn-new-agent').isVisible(), false, 'no + Agent');
  assert.equal(await page.evaluate(() => document.getElementById('app').classList.contains('drawer-open')), false);
  assert.equal(await page.evaluate(() => window.A.drawer.isOpen()), false);
  assert.equal(await page.locator('#wordmark').evaluate((img) => img.complete && img.naturalWidth > 0), true, 'the wordmark loaded');
  // The tab strip holds the PM tab, the + button and the agents-working label at the end, and nothing else.
  assert.deepEqual(await page.locator('#tabbar > *').evaluateAll((els) => els.map((e) => e.id)), ['tab-pm', 'btn-new-tab', 'agents-working']);
  await shot('15-default-top-bar');
});

// The usage strip's fit, measured in the page. A visible item is one that is drawn (its display is not none). `outside` lists the
// visible items whose box sticks out of the strip's box (a cut-off item), `rowSpread` is how far apart their middles are (one
// row when it is small), and `sw`/`cw` are the strip's scroll and client widths.
const usageFit = () => page.evaluate(() => {
  const strip = document.getElementById('usage-strip');
  const r = strip.getBoundingClientRect();
  const shown = [...strip.querySelectorAll('.usage-seg')].filter((e) => getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0);
  const rects = shown.map((e) => e.getBoundingClientRect());
  const mids = rects.map((b) => b.top + b.height / 2);
  return {
    sw: strip.scrollWidth, cw: strip.clientWidth, stripW: r.width, stripH: r.height, visible: shown.length,
    outside: shown.filter((e, i) => rects[i].left < r.left - 0.5 || rects[i].right > r.right + 0.5 || rects[i].top < r.top - 0.5 || rects[i].bottom > r.bottom + 0.5).map((e) => e.dataset.provider),
    rowSpread: mids.length ? Math.max(...mids) - Math.min(...mids) : 0,
  };
});

// ---- one column: the top bar, the tab row and the prompt box line up with the chat column ----------------------------
// On a desktop the chat column (760 px, centred on the window) sets the left edge of the top bar's menu and wordmark, the tab
// row and the prompt box, and the right edge of the Desktop switch, the prompt box and its control row. The top bar has two
// rows: the usage strip alone on top (centred), the menu, wordmark and switch below. The bars keep their full-width fill.
const columnEdges = () => page.evaluate(() => {
  const box = (sel) => { const e = document.querySelector(sel); if (!e) return null; const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, top: r.top, bottom: r.bottom }; };
  return {
    bar: box('#topbar'), tabbar: box('#tabbar'), menu: box('#btn-menu'), brand: box('#topbar .desk-brand'), strip: box('#usage-strip'),
    tab: box('#tab-pm'), transcript: box('#pm-scroll .transcript'), input: box('.composer .input-box'), controls: box('.composer .control-row'),
  };
});
test('layout: on a desktop the top bar, the tab row and the prompt box line up with the chat column at 1600 and 1280 px', async (t) => {
  const [w0, h0] = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
  try {
    for (const width of [1600, 1280]) {
      await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setContentSize(w, 900), width);
      await until(() => page.evaluate(() => window.innerWidth).then((n) => n === width), 'the window is ' + width + ' wide');
      const e = await columnEdges();
      const col = e.transcript;
      assert.ok(Math.abs(col.width - 760) < 1, `${width}: the chat column is 760 px: ${JSON.stringify(col)}`);
      assert.ok(Math.abs(col.left - (width - 760) / 2) < 1, `${width}: the column is centred on the window: ${col.left}`);
      assert.ok(Math.abs(e.bar.width - width) < 1 && e.bar.left < 1, `${width}: the top bar keeps its full-width fill: ${JSON.stringify(e.bar)}`);
      assert.ok(Math.abs(e.tabbar.width - width) < 1 && e.tabbar.left < 1, `${width}: the tab row keeps its full-width line: ${JSON.stringify(e.tabbar)}`);
      // Left edges: the menu button, the first tab, the prompt box and the control row all start on the column's left edge.
      for (const [name, b] of [['menu button', e.menu], ['first tab', e.tab], ['prompt box', e.input], ['control row', e.controls]]) {
        assert.ok(Math.abs(b.left - col.left) <= 1, `${width}: the ${name} starts on the column's left edge: ${b.left} vs ${col.left}`);
      }
      // Right edges: the prompt box and the control row end on the column's right edge.
      for (const [name, b] of [['prompt box', e.input], ['control row', e.controls]]) {
        assert.ok(Math.abs(b.right - col.right) <= 1, `${width}: the ${name} ends on the column's right edge: ${b.right} vs ${col.right}`);
      }
      // The Desktop switch cell ends on the column's right edge.
      assert.ok(Math.abs(e.brand.right - col.right) <= 1, `${width}: the switch cell ends on the column's right edge: ${JSON.stringify(e.brand)} vs ${col.right}`);
      // The usage strip is centred on the window and sits in the top row, above the menu and switch row.
      assert.ok(Math.abs((e.strip.left + e.strip.right) / 2 - width / 2) <= 2, `${width}: the usage strip is centred on the window: ${JSON.stringify(e.strip)}`);
      assert.ok(e.strip.bottom <= e.menu.top + 1, `${width}: the usage strip is in the top row, above the menu: ${JSON.stringify([e.strip, e.menu])}`);
      assert.ok(e.strip.width <= Math.min(760, width - 36) + 1, `${width}: the usage strip is at most 760 px (the chat column), or the window less 18 px a side: ${JSON.stringify(e.strip)}`);
      // The strip fits: no visible item is cut off, the visible items share one row, and nothing scrolls sideways.
      const stripFit = await usageFit();
      assert.ok(stripFit.sw <= stripFit.cw, `${width}: the usage strip is clipped (scrolls sideways): ${JSON.stringify(stripFit)}`);
      assert.ok(stripFit.outside.length === 0, `${width}: a visible usage item is cut off by the strip: ${JSON.stringify(stripFit)}`);
      assert.ok(stripFit.visible > 0 && stripFit.rowSpread <= 2, `${width}: the usage items share one row: ${JSON.stringify(stripFit)}`);
      assert.ok(stripFit.stripH <= 30, `${width}: the usage strip is one row tall: ${JSON.stringify(stripFit)}`);
      t.diagnostic(`${width} px usage strip: ${stripFit.stripW.toFixed(1)} px wide, ${stripFit.visible} items drawn`);
      await shot(`usage-${width}`);
      // The hairline between the two rows sits at the end of the top row (26 px).
      const hairTop = await page.evaluate(() => getComputedStyle(document.getElementById('topbar'), '::after').top);
      assert.equal(hairTop, '26px', `${width}: the hairline sits between the two rows`);
      await shot(`layout-column-${width}`);
    }
  } finally {
    await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), [w0, h0]);
  }
});

test('X11 window class is Anvil/anvil so the dock groups it with the launcher', async (t) => {
  const { spawnSync } = require('child_process');
  const ids = spawnSync('xdotool', ['search', '--name', '^Anvil$'], { encoding: 'utf8' });
  if (ids.error || ids.status !== 0) return t.skip('xdotool not available');
  const classes = ids.stdout.trim().split('\n').map((id) => spawnSync('xprop', ['-id', id, 'WM_CLASS'], { encoding: 'utf8' }).stdout.trim());
  assert.ok(classes.some((c) => c === 'WM_CLASS(STRING) = "anvil", "Anvil"'), classes.join(' | '));
});

test('typed message shows a bubble and the PM reply', async () => {
  await page.fill('#pm-input', 'hello anvil');
  await page.press('#pm-input', 'Enter');
  await page.locator('.bubble.owner', { hasText: 'hello anvil' }).waitFor();
  assert.equal(await page.inputValue('#pm-input'), '');
  await page.waitForSelector('#pm-status.p-thinking', { timeout: 3000 });
  await shot('02-pm-thinking');
  await page.locator('.bubble.pm', { hasText: 'echo: hello anvil' }).waitFor();
  await until(() => page.locator('#pm-status.p-idle').count(), 'PM back to idle');
  assert.deepEqual(mock.seen.pmSends.at(-1), { text: 'hello anvil', source: 'typed', images: [] });
  // The send names this page, and the page opened its /audio socket with the same id (reply routing).
  const sentBy = mock.seen.pmClientIds.at(-1);
  assert.ok(sentBy, 'the send carries the page client id');
  assert.ok(mock.seen.audioClients.includes(sentBy), 'the same id is on the audio socket');
  await until(() => mock.seen.audioJson.some((m) => m.type === 'active'), 'the page tells the backend it is active');
  // Shift+Enter makes a new line instead of sending.
  await page.fill('#pm-input', 'line one');
  await page.press('#pm-input', 'Shift+Enter');
  await page.keyboard.type('line two');
  assert.equal(await page.inputValue('#pm-input'), 'line one\nline two');
  await page.fill('#pm-input', '');
  await shot('03-pm-reply');
});

test('Morgan messages show the device they came from after the time; a message with no tag shows no tag', async () => {
  // The seeded message from the PM phone app, as the transcript carries it (tag: client and place).
  const phone = page.locator('.row', { has: page.locator('.bubble.owner', { hasText: 'Check the build from my phone.' }) });
  const tag = phone.locator('.bubble-meta .msg-tag');
  assert.equal(await tag.innerText(), 'PM phone app · Tailscale');
  assert.equal(await tag.getAttribute('title'), 'PM phone app · Tailscale', 'the full text is in the title');
  assert.match(await phone.locator('.bubble-meta').textContent(), /\d{1,2}:\d{2}.*· PM phone app · Tailscale$/, 'the tag comes after the time');
  // An older message with no tag gets no tag element at all.
  const plain = page.locator('.row', { has: page.locator('.bubble.owner', { hasText: 'What is going on across my projects?' }) });
  assert.equal(await plain.locator('.msg-tag').count(), 0, 'no tag element for an untagged message');
  // The PM's own replies never carry a tag.
  assert.equal(await page.locator('.bubble.pm .msg-tag').count(), 0, 'no tag on the PM replies');
  // A message just sent arrives on the bus event with its tag, and shows it at once.
  mock.setLiveOwnerTag({ client: 'desktop', place: 'home LAN' });
  await page.fill('#pm-input', 'tagged live message');
  await page.press('#pm-input', 'Enter');
  const live = page.locator('.row', { has: page.locator('.bubble.owner', { hasText: 'tagged live message' }) }).locator('.bubble-meta .msg-tag');
  await live.waitFor();
  assert.equal(await live.innerText(), 'Desktop app · home LAN');
  mock.setLiveOwnerTag(null);
  await page.locator('.bubble.pm', { hasText: 'echo: tagged live message' }).waitFor();
  await until(() => page.locator('#pm-status.p-idle').count(), 'PM back to idle');
  await shot('02b-owner-tags');
});

test('ToolSearch tool entries are hidden and mcp__ prefixes are stripped from the steps', async () => {
  const steps = () => page.locator('.fold-label').allTextContents();
  mock.tool('ToolSearch', 'ToolSearch select:mcp__anvil__list_agents');
  mock.tool('mcp__anvil__list_agents', 'mcp__anvil__list_agents');
  mock.tool('mcp__claude_ai_Wrappit__list_pages', 'mcp__claude_ai_Wrappit__list_pages');
  await until(async () => (await steps()).includes('list_pages'), 'real tool steps shown');
  const texts = await steps();
  assert.ok(texts.includes('list_agents'), 'anvil prefix stripped: ' + texts);
  assert.ok(!texts.some((t) => /ToolSearch|mcp__/.test(t)), 'no ToolSearch or mcp__ in the steps: ' + texts);
  assert.equal(await page.locator('.fold-names', { hasText: /ToolSearch|mcp__/ }).count(), 0, 'nor on a closed line');
  await shot('02b-tool-steps');
});

test('a run of tool steps is one closed line that opens and closes, one step has a line too, the live step shows while the PM works', async () => {
  const lastRun = () => page.locator('.fold').last();
  const runSum = () => lastRun().locator('.fold-sum');
  const words = async () => `${await runSum().locator('.fold-text').textContent()}: ${await runSum().locator('.fold-names').textContent()}`;
  const expanded = async () => (await runSum().getAttribute('aria-expanded')) === 'true';
  const stepCount = async () => lastRun().locator('.fold-body > .row').count();
  // A message from the owner closes the run before it, so this run is new.
  mock.ownerEntry('Build me the level.');
  for (const name of ['doc_create', 'doc_add_block', 'doc_add_block', 'doc_add_block', 'Read']) mock.tool(name, name);
  await until(async () => (await stepCount()) === 5, 'five steps in the run');
  assert.equal(await runSum().count(), 1, 'one line for the run');
  assert.equal(await words(), '5 steps: doc_create, doc_add_block ×3, Read');
  assert.match(await runSum().getAttribute('title'), /^5 steps · doc_create, doc_add_block ×3, Read · \d/, 'the full text is in the title');
  assert.equal(await expanded(), false, 'collapsed by default');
  assert.equal(await lastRun().locator('.fold-line').first().isVisible(), false, 'the steps are hidden');
  await shot('02c-tool-group');
  // A click opens the run and shows the steps, one line each.
  await runSum().click();
  await until(expanded, 'the line opens the run');
  assert.equal(await lastRun().locator('.fold-line').first().isVisible(), true, 'the steps show');
  assert.equal(await lastRun().locator('.tool-detail').first().isVisible(), false, 'their details do not');
  // A new step joins the open run and the run stays open.
  mock.tool('Edit', 'Edit');
  await until(async () => (await stepCount()) === 6, 'sixth step');
  assert.equal(await expanded(), true, 'still open after a new step');
  assert.equal(await words(), '6 steps: doc_create, doc_add_block ×3, Read, Edit');
  // Enter and Space on the focused line close and open it again (a native button, so no key handler is needed).
  await runSum().focus();
  await page.keyboard.press('Enter');
  await until(async () => !(await expanded()), 'Enter closes the run');
  await page.keyboard.press('Space');
  await until(expanded, 'Space opens the run');
  // A PM reply ends that run. The next run starts collapsed.
  mock.pmEntry('Built the level.');
  mock.tool('doc_create', 'doc_create');
  mock.tool('doc_create', 'doc_create');
  await until(async () => (await stepCount()) === 2, 'a second run of two');
  assert.equal(await expanded(), false, 'a new run starts collapsed');
  assert.equal(await lastRun().locator('.fold-line').first().isVisible(), false, 'its steps are hidden');
  // One step alone is a line too, and opens to the step, which opens to its details.
  mock.ownerEntry('And one more.');
  mock.tool('Read', 'Read /opt/x.md');
  await until(async () => (await stepCount()) === 1, 'a single step run');
  assert.equal(await words(), '1 step: Read');
  assert.equal(await expanded(), false, 'one step is collapsed too');
  await runSum().click();
  assert.equal(await lastRun().locator('.fold-label').innerText(), 'Read /opt/x.md');
  await lastRun().locator('.fold-line').click();
  assert.equal(await lastRun().locator('.tool-detail').innerText(), '{}', 'the step opens to its details');
  await runSum().click();
  assert.equal(await lastRun().locator('.fold-line').isVisible(), false, 'the line closes it');
  // A second step joins it, and the run stays collapsed.
  mock.tool('Bash', 'Bash');
  await until(async () => (await stepCount()) === 2, 'a second step');
  assert.equal(await expanded(), false, 'the grown run stays collapsed');
  // While the PM works on the last run, the line shows the newest step; when it stops, the counts come back.
  await page.evaluate(() => { A.state.pm = { ...A.state.pm, status: 'thinking' }; A.pm.status(); });
  await until(async () => (await words()) === '2 steps: … Bash', 'the live step shows');
  await page.evaluate(() => { A.state.pm = { ...A.state.pm, status: 'idle' }; A.pm.status(); });
  await until(async () => (await words()) === '2 steps: Read, Bash', 'the counts come back');
  // Dark theme: the line keeps a visible colour of its own.
  const theme0 = await page.evaluate(() => document.documentElement.dataset.theme);
  const lightColor = await runSum().evaluate((el) => getComputedStyle(el).color);
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  const darkColor = await runSum().evaluate((el) => getComputedStyle(el).color);
  assert.equal(await runSum().isVisible(), true, 'the line shows in dark');
  assert.notEqual(darkColor, lightColor, 'dark theme recolours the line');
  await shot('02e-tool-group-dark');
  await page.evaluate((th) => { document.documentElement.dataset.theme = th || 'light'; }, theme0);
});

test('an opened event shows its whole text, however long, with no second click; an opened step and quiet reply show theirs beside it', async () => {
  const body = Array.from({ length: 14 }, (_, i) => `Line ${i + 1} of the report, with enough words in it to run on past the edge of the card and wrap to a second line.`).join('\n');
  mock.ownerEntry('Tell me how the roof is going.');
  const ev = mock.rawEntry('event', `[Anvil event] Agent "roof-fix" (a-4d5e6f, project puzzlebox, headed) finished its turn.\n${body}`);
  const step = mock.tool('read_agent', 'read_agent roof-fix');
  const quiet = mock.pmEntry('Noted, the roof is done.', { quiet: true });
  await pmRow(quiet.id).waitFor({ state: 'attached' });
  const group = foldWith(ev.id);
  await group.locator('.fold-sum').click();
  for (const e of [ev, step, quiet]) await pmRow(e.id).locator('.fold-line').click();
  const card = await pmRow(ev.id).locator('.event-body').evaluate((n) => ({ scroll: n.scrollHeight, client: n.clientHeight, line: parseFloat(getComputedStyle(n).lineHeight) }));
  assert.equal(card.scroll, card.client, 'nothing of the text is cut: ' + JSON.stringify(card));
  assert.ok(card.client > 14 * card.line - 1, 'all of its lines have room: ' + JSON.stringify(card));
  assert.equal(await pmRow(ev.id).locator('.event-body').textContent(), body);
  assert.equal(await pmRow(step.id).locator('.tool-detail').isVisible(), true, 'the step shows its input');
  assert.equal(await pmRow(quiet.id).locator('.bubble').isVisible(), true, 'the quiet reply shows its text');
  await shot('02f-fold-open-items');
  await group.locator('.fold-sum').click();
});

// ---- pictures for the PM: attach, paste, drop, the tray, sending, the transcript, the lightbox -----------------

let bigPicture = null;   // the upload of the big picture, used by later tests

test('pictures: the attach button, a paste and a drop fill the tray; a sent message shows its pictures', async () => {
  await page.locator('#tab-pm').click();
  const red = await pngBase64();
  const blue = await pngBase64(96, 64, '#3fd48a', '#ffb224');
  const uploads0 = mock.seen.uploads.length;
  // The attach button's file input (the gallery or files picker on a phone).
  await page.setInputFiles('#pm-file', { name: 'red.png', mimeType: 'image/png', buffer: Buffer.from(red, 'base64') });
  await until(() => page.locator('#pm-tray .att.att-ready').count().then((n) => n === 1), 'first picture ready');
  assert.equal(await page.locator('#pm-tray').isVisible(), true, 'the tray shows');
  // A paste that carries only a picture is taken over: the browser does not paste anything else.
  assert.equal(await dispatchFiles('paste', '#pm-input', [{ name: 'pasted.png', type: 'image/png', data: blue }]), true, 'picture paste default prevented');
  // A drop on the composer attaches it.
  await dispatchFiles('drop', '#pm-composer', [{ name: 'dropped.png', type: 'image/png', data: red }]);
  await until(() => page.locator('#pm-tray .att.att-ready').count().then((n) => n === 3), 'three pictures ready');
  assert.equal(mock.seen.uploads.length - uploads0, 3, 'each picture uploaded once');
  assert.equal(await page.locator('#pm-tray .att img').count(), 3, 'a thumbnail per picture');
  await shot('pm-images-tray');
  // Remove the middle one.
  await page.locator('#pm-tray .att').nth(1).locator('.att-x').click();
  assert.equal(await page.locator('#pm-tray .att').count(), 2, 'one picture removed');
  // Enter sends the text with the two pictures that are left.
  await page.fill('#pm-input', 'two pictures for you');
  await page.press('#pm-input', 'Enter');
  const sent = await until(() => { const s = mock.seen.pmSends.at(-1); return s && s.text === 'two pictures for you' ? s : null; }, 'send with pictures');
  assert.deepEqual(sent.images, [mock.seen.uploads[uploads0].id, mock.seen.uploads[uploads0 + 2].id], 'the message names the two pictures left in the tray');
  const bubble = page.locator('.bubble.owner', { hasText: 'two pictures for you' });
  await until(() => bubble.locator('.bubble-pic.ready').count().then((n) => n === 2), 'both thumbnails in the bubble');
  assert.equal(await picturesLoaded(bubble), true, 'thumbnails have pixels');
  await until(() => page.locator('#pm-tray').evaluate((el) => el.classList.contains('hidden')), 'tray cleared after the send');
  await shot('pm-images-sent');
});

test('a big picture is shrunk to fit before it goes up; a picture-only message has no empty text line; the lightbox opens it full size', async () => {
  const uploads0 = mock.seen.uploads.length;
  const size = await dropBigPicture();
  assert.ok(size > 700000, 'the original is over the cap: ' + size);
  await until(() => mock.seen.uploads.length === uploads0 + 1, 'big picture uploaded', 30000);
  bigPicture = mock.seen.uploads.at(-1);
  assert.equal(bigPicture.type, 'image/jpeg', 'noise only fits as JPEG');
  assert.ok(Math.max(bigPicture.width, bigPicture.height) <= 1568, `longest side ${bigPicture.width}x${bigPicture.height}`);
  assert.ok(Math.max(bigPicture.width, bigPicture.height) >= 300, 'still a useful size');
  assert.ok(bigPicture.bytes <= 700000, 'bytes ' + bigPicture.bytes);
  assert.ok(bigPicture.thumbSize && Math.max(bigPicture.thumbSize.width, bigPicture.thumbSize.height) <= 320, 'thumbnail at most 320 px');
  // Enter with no text sends the picture alone.
  await page.locator('#pm-input').focus();
  await page.press('#pm-input', 'Enter');
  await until(() => { const s = mock.seen.pmSends.at(-1); return s && s.images.includes(bigPicture.id); }, 'picture-only send');
  assert.equal(mock.seen.pmSends.at(-1).text, '');
  const bubble = bubbleWithPicture(bigPicture.id);
  await until(() => picturesLoaded(bubble), 'big picture thumbnail loads');
  assert.equal(await bubble.locator('.bubble-text').count(), 0, 'no empty text line');
  // Open it: the lightbox shows the full picture at the size the upload had.
  await bubble.locator('.bubble-pic').first().click();
  await page.locator('.lightbox').waitFor();
  await until(() => page.locator('.lightbox-img').evaluate((i) => i.complete && i.naturalWidth > 0), 'full picture loads');
  const nat = await page.locator('.lightbox-img').evaluate((i) => [i.naturalWidth, i.naturalHeight]);
  assert.deepEqual(nat, [bigPicture.width, bigPicture.height], 'full size is the uploaded size');
  await shot('pm-images-lightbox');
  // Escape closes it.
  await page.keyboard.press('Escape');
  await until(async () => !(await lightboxOpen()), 'Escape closes the lightbox');
  // A click on the dark part closes it.
  await bubble.locator('.bubble-pic').first().click();
  await page.locator('.lightbox').waitFor();
  await page.mouse.click(5, 5);
  await until(async () => !(await lightboxOpen()), 'a click outside closes the lightbox');
  // The close button closes it, and focus goes back to the picture.
  await bubble.locator('.bubble-pic').first().click();
  await page.locator('.lightbox-x').click();
  await until(async () => !(await lightboxOpen()), 'the close button closes the lightbox');
});

test('dragging pictures over the composer lights it up; a file dropped outside never opens in the window', async () => {
  const pic = { name: 'a.png', type: 'image/png', data: await pngBase64(16, 16) };
  await dispatchFiles('dragenter', '#pm-composer', [pic]);
  assert.equal(await page.locator('#pm-composer.drop-hot').count(), 1, 'highlighted while files are over it');
  await dispatchFiles('dragleave', '#pm-composer', [pic]);
  assert.equal(await page.locator('#pm-composer.drop-hot').count(), 0, 'highlight goes when they leave');
  // Dropped on the transcript, not the composer: nothing is attached, and the window stays where it is.
  const url = page.url();
  const uploads0 = mock.seen.uploads.length;
  assert.equal(await dispatchFiles('drop', '#views', [pic]), true, 'the drop default is prevented');
  assert.equal(page.url(), url, 'the window did not navigate');
  await sleep(300);
  assert.equal(mock.seen.uploads.length, uploads0, 'nothing uploaded from a drop outside the composer');
});

test('pictures: unreadable and non-picture files get a plain message, the limit is four, a picture holds Send while it uploads, a failed one can be retried', async () => {
  const red = await pngBase64();
  // A picture the browser cannot read: a plain message, and nothing lands in the tray.
  await page.setInputFiles('#pm-file', { name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not a real picture') });
  await page.locator('.toast', { hasText: "Couldn't read that image. Try a JPEG or PNG." }).waitFor();
  assert.equal(await page.locator('#pm-tray .att').count(), 0);
  // HEIC is not one of the picture types, so it goes the file way: a file tile, not a picture.
  await page.setInputFiles('#pm-file', { name: 'photo.heic', mimeType: 'image/heic', buffer: Buffer.from('not a real picture') });
  await page.locator('#pm-tray .att-file.att-ready').waitFor();
  assert.equal(await page.locator('#pm-tray .att-file-name').innerText(), 'photo.heic');
  await page.locator('#pm-tray .att-file .att-x').click();
  // A zero-byte PDF: a file tile too, and ready at once.
  await dispatchFiles('drop', '#pm-composer', [{ name: 'notes.pdf', type: 'application/pdf', data: '' }]);
  await page.locator('#pm-tray .att-file.att-ready').waitFor();
  await page.locator('#pm-tray .att-file .att-x').click();
  assert.equal(await page.locator('#pm-tray .att').count(), 0, 'tray empty again');
  // Send is held with a spinner while a picture uploads.
  mock.setUploadDelay(1500);
  await dispatchFiles('drop', '#pm-composer', [{ name: 'slow.png', type: 'image/png', data: red }]);
  await until(() => page.locator('#pm-send:disabled').count().then((n) => n === 1), 'Send held while uploading');
  assert.equal(await page.locator('#pm-send .spin').isVisible(), true, 'Send shows a spinner');
  await until(() => page.locator('#pm-send:not(:disabled)').count().then((n) => n === 1), 'Send free after the upload', 8000);
  mock.setUploadDelay(0);
  await page.locator('#pm-tray .att .att-x').click();
  // A failed upload shows the error tile; Send refuses while it is there and keeps the text; Retry sends it again.
  mock.failNextUpload(500, 'The picture store is full.');
  await dispatchFiles('drop', '#pm-composer', [{ name: 'second.png', type: 'image/png', data: red }]);
  await page.locator('#pm-tray .att.att-err').waitFor();
  await page.locator('.toast', { hasText: 'The picture store is full.' }).waitFor();
  await page.fill('#pm-input', 'retry me');
  await page.press('#pm-input', 'Enter');
  await page.locator('.toast', { hasText: 'did not upload' }).waitFor();
  assert.equal(await page.inputValue('#pm-input'), 'retry me', 'the text stays in the box');
  assert.equal(mock.seen.pmSends.at(-1).text === 'retry me', false, 'nothing sent while a picture failed');
  await page.locator('#pm-tray .att-retry').click();
  await until(() => page.locator('#pm-tray .att.att-ready').count().then((n) => n === 1), 'retry uploads');
  await page.press('#pm-input', 'Enter');
  await until(() => mock.seen.pmSends.at(-1).text === 'retry me', 'retried picture sent with the text');
  assert.equal(mock.seen.pmSends.at(-1).images.length, 1);
  // The limit: five pictures at once give four and a toast.
  const five = [1, 2, 3, 4, 5].map((n) => ({ name: `many${n}.png`, type: 'image/png', data: red }));
  await dispatchFiles('drop', '#pm-composer', five);
  await page.locator('.toast', { hasText: 'You can attach up to 4 pictures' }).waitFor();
  await until(() => page.locator('#pm-tray .att.att-ready').count().then((n) => n === 4), 'four pictures ready');
  assert.equal(await page.locator('#pm-tray .att').count(), 4);
  for (let i = 0; i < 4; i++) await page.locator('#pm-tray .att .att-x').first().click();
  assert.equal(await page.locator('#pm-tray').evaluate((el) => el.classList.contains('hidden')), true, 'tray empty again');
});

test('a picture the server has pruned shows a neat placeholder after a reload', async () => {
  mock.prunePicture(bigPicture.id);
  await page.reload();
  await page.waitForSelector('#tab-pm', { state: 'attached' });
  await page.locator('#tab-pm').click();
  const gone = page.locator('.bubble-pic.gone');
  await until(() => gone.count().then((n) => n >= 1), 'placeholder for the pruned picture', 8000);
  assert.equal(await gone.first().innerText(), 'Image no longer stored');
  await shot('pm-images-gone');
});

test('the PM shows a picture: a left bubble with the image and caption, which opens full size in the lightbox', async () => {
  await page.locator('#tab-pm').click();
  await page.fill('#pm-input', 'show me the chart');
  await page.press('#pm-input', 'Enter');
  const pmPicId = await until(() => latestPmPictureId(), 'the PM picture entry', 8000);
  const shown = bubbleWithPicture(pmPicId);
  await shown.locator('.bubble-pic').waitFor({ timeout: 8000 });
  await until(() => picturesLoaded(shown), 'PM picture loads', 8000);
  assert.match(await shown.innerText(), /Here is the picture you asked for/, 'caption under the picture');
  assert.equal(await page.locator('.bubble-pics.big').count() >= 1, true, 'PM pictures are the large kind');
  // The frame hugs the picture: no empty band under it.
  const frame = await shown.locator('.bubble-pic').boundingBox();
  const picBox = await shown.locator('.bubble-pic img').boundingBox();
  // No empty band: the frame is the picture's height, plus at most the 1 px border on each side (chat.css draws none now).
  const extra = frame.height - picBox.height;
  assert.ok(extra > -0.5 && extra < 2.5, `frame ${frame.height} vs picture ${picBox.height}`);
  // The attach button sits in the control row under the text box, with the Send and Hold to talk split button.
  assert.equal(await page.locator('.control-row #pm-attach').count(), 1, 'attach button in the control row');
  await shot('pm-image-shown');
  await shown.locator('.bubble-pic').click();
  await page.locator('.lightbox').waitFor();
  await until(() => page.locator('.lightbox-img').evaluate((i) => i.complete && i.naturalWidth > 0), 'lightbox picture loads');
  assert.equal(await page.locator('.lightbox-img').evaluate((i) => i.naturalWidth), 360, 'full size');
  await page.keyboard.press('Escape');
  await until(async () => !(await lightboxOpen()), 'Escape closes the PM picture');
  await shown.locator('.bubble-pic').click();
  await page.locator('.lightbox-x').click();
  await until(async () => !(await lightboxOpen()), 'close button closes the PM picture');
});

// ---- files for the PM: the paperclip, drop and paste, the tray tiles, chips and downloads ------------------------

test('files: the paperclip takes any file; a picture still goes the picture way; the sent message carries the file and Morgan\'s chip shows it', async () => {
  await page.locator('#tab-pm').click();
  const red = await pngBase64();
  const pics0 = mock.seen.uploads.length;
  // A picture through the paperclip: the picture way, so a picture tile, and it goes to the picture store.
  await page.setInputFiles('#pm-file', { name: 'diagram.png', mimeType: 'image/png', buffer: Buffer.from(red, 'base64') });
  await until(() => page.locator('#pm-tray .att.att-ready').count().then((n) => n === 1), 'picture ready through the paperclip');
  assert.equal(mock.seen.uploads.length - pics0, 1, 'the picture went to the picture store');
  assert.equal(await page.locator('#pm-tray .att-file').count(), 0, 'a picture has no file tile');
  // A JSON key through the same paperclip: a file tile, uploaded in chunks.
  const key = serviceAccount();
  const files0 = mock.seen.fileUploads.length;
  await page.setInputFiles('#pm-file', { name: 'service-account.json', mimeType: 'application/json', buffer: key });
  await until(() => page.locator('#pm-tray .att-file.att-ready').count().then((n) => n === 1), 'file tile ready');
  assert.equal(await page.locator('#pm-tray .att-file-name').innerText(), 'service-account.json');
  assert.equal(await page.locator('#pm-tray .att-file-meta').innerText(), kbText(key.length));
  assert.equal(mock.seen.fileUploads.length - files0, 1, 'the file reached the store');
  await shot('pm-files-tray');
  // Send with text: the picture and the file both go, and the owner's bubble shows a chip with the name and the size.
  await page.fill('#pm-input', 'here is the key');
  await page.press('#pm-input', 'Enter');
  const sent = await until(() => { const s = mock.seen.pmSends.at(-1); return s && s.text === 'here is the key' ? s : null; }, 'send with a file');
  const fileId = mock.seen.fileUploads.at(-1).id;
  assert.deepEqual(sent.files, [fileId], 'the message names the file');
  assert.equal(sent.images.length, 1, 'the picture went with it');
  assert.ok(mock.fileBytes(fileId).equals(key), 'the file reached the mock byte for byte');
  const chip = page.locator('.bubble.owner', { hasText: 'here is the key' }).locator('.file-chip');
  await chip.waitFor();
  assert.equal(await chip.getAttribute('data-id'), fileId);
  assert.equal(await chip.getAttribute('title'), 'Download service-account.json');
  assert.equal(await chip.locator('.file-chip-name').innerText(), 'service-account.json');
  assert.equal(await chip.locator('.file-chip-size').innerText(), kbText(key.length));
  await until(() => page.locator('#pm-tray').evaluate((el) => el.classList.contains('hidden')), 'tray cleared after the send');
});

test('files: a drop and a paste take files too, an empty file is ready at once, and four files is the limit; over 25 MB gets a toast', async () => {
  await dispatchFiles('drop', '#pm-composer', [{ name: 'notes.txt', type: 'text/plain', data: b64('a note from a drop') }]);
  await until(() => page.locator('#pm-tray .att-file.att-ready').count().then((n) => n === 1), 'dropped file ready');
  // A paste with no text in it is taken over, so the browser does not paste anything else.
  assert.equal(await dispatchFiles('paste', '#pm-input', [{ name: 'data.bin', type: 'application/octet-stream', data: b64('binary-ish') }]), true, 'file-only paste default prevented');
  await until(() => page.locator('#pm-tray .att-file.att-ready').count().then((n) => n === 2), 'pasted file ready');
  // An empty file goes at once: no chunks, and its tile says 0 B.
  await dispatchFiles('drop', '#pm-composer', [{ name: 'empty.log', type: 'text/plain', data: '' }]);
  await until(() => page.locator('#pm-tray .att-file.att-ready').count().then((n) => n === 3), 'empty file ready');
  assert.equal(await page.locator('#pm-tray .att-file', { hasText: 'empty.log' }).locator('.att-file-meta').innerText(), '0 B');
  // The fourth file fills the message; a fifth gets a toast and is not taken.
  await dispatchFiles('drop', '#pm-composer', [{ name: 'four.txt', type: 'text/plain', data: b64('four') }]);
  await until(() => page.locator('#pm-tray .att-file.att-ready').count().then((n) => n === 4), 'fourth file ready');
  await dispatchFiles('drop', '#pm-composer', [{ name: 'five.txt', type: 'text/plain', data: b64('five') }]);
  await page.locator('.toast', { hasText: 'You can attach up to 4 files to one message.' }).waitFor();
  assert.equal(await page.locator('#pm-tray .att-file').count(), 4, 'the fifth file is not in the tray');
  for (let i = 0; i < 4; i++) await page.locator('#pm-tray .att-file .att-x').first().click();
  await until(() => page.locator('#pm-tray').evaluate((el) => el.classList.contains('hidden')), 'tray empty after removing the files');
  // Over 25 MB: a toast with the name, and the file is not taken.
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(26214401)], 'huge.bin', { type: 'application/octet-stream' }));
    document.querySelector('#pm-composer').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await page.locator('.toast', { hasText: 'huge.bin is over the 25 MB limit.' }).waitFor();
  assert.equal(await page.locator('#pm-tray .att-file').count(), 0, 'the file over the limit is not in the tray');
});

test('files: a message can be just a file; files from the PM download with the same bytes, and a big one comes in chunks', async () => {
  const key = serviceAccount();
  await page.setInputFiles('#pm-file', { name: 'keys.json', mimeType: 'application/json', buffer: key });
  await until(() => page.locator('#pm-tray .att-file.att-ready').count().then((n) => n === 1), 'file ready for a file-only message');
  await page.press('#pm-input', 'Enter');
  const sent = await until(() => { const s = mock.seen.pmSends.at(-1); return s && s.files && s.text === '' ? s : null; }, 'a file-only send');
  assert.deepEqual(sent.images, [], 'no pictures in a file-only message');
  const own = page.locator('.bubble.owner', { has: page.locator('.file-chip-name', { hasText: 'keys.json' }) });
  await own.locator('.file-chip').waitFor();
  assert.equal(await own.locator('.bubble-text').count(), 0, 'no empty text line for a file-only message');
  // the owner's own chip saves the file back to the same bytes.
  await own.locator('.file-chip').click();
  await until(() => fs.existsSync(path.join(dlDir, 'keys.json')) && fs.readFileSync(path.join(dlDir, 'keys.json')).equals(key), 'keys.json saved with the same bytes', 15000);
  // The PM sends the owner a report with a caption, and a big export (1.3 MB, so three chunks down).
  const report = Buffer.from('name,score\nada,9\nbabbage,7\n');
  const big = crypto.randomBytes(1300000);
  mock.pmShareFile({ name: 'report.csv', type: 'text/csv', data: report, caption: 'The report is ready.' });
  mock.pmShareFile({ name: 'big-export.bin', type: 'application/octet-stream', data: big, caption: 'And the big export.' });
  const reportChip = page.locator('.bubble.pm', { hasText: 'The report is ready.' }).locator('.file-chip');
  await reportChip.waitFor({ timeout: 8000 });
  await page.locator('.bubble.pm', { hasText: 'And the big export.' }).locator('.file-chip').waitFor({ timeout: 8000 });
  assert.equal(await reportChip.locator('.file-chip-name').innerText(), 'report.csv');
  assert.equal(await reportChip.locator('.file-chip-size').innerText(), report.length + ' B', 'small sizes are in bytes');
  await shot('pm-files-chips');
  await reportChip.click();
  await until(() => fs.existsSync(path.join(dlDir, 'report.csv')) && fs.readFileSync(path.join(dlDir, 'report.csv')).equals(report), 'report.csv saved with the same bytes', 15000);
  await page.locator('.bubble.pm', { hasText: 'And the big export.' }).locator('.file-chip').click();
  await until(() => fs.existsSync(path.join(dlDir, 'big-export.bin')) && fs.readFileSync(path.join(dlDir, 'big-export.bin')).equals(big), 'big-export.bin saved with the same bytes', 20000);
});

test('files: a file the server no longer has says so with a toast', async () => {
  const gone = mock.pmShareFile({ name: 'gone.txt', type: 'text/plain', data: Buffer.from('bye'), caption: 'This one is going.' });
  mock.pruneFile(gone.files[0].id);
  await page.locator('.bubble.pm', { hasText: 'This one is going.' }).locator('.file-chip').click();
  await page.locator('.toast', { hasText: 'This file is no longer stored.' }).waitFor();
});

test('files: a failed upload shows a tile with Retry, Send waits for it, and Retry sends it with the text', async () => {
  mock.failNextFileChunk(500, 'The file store is full.');
  const body = Buffer.from('{"retry":true}');
  await page.setInputFiles('#pm-file', { name: 'retry.json', mimeType: 'application/json', buffer: body });
  await page.locator('#pm-tray .att-file.att-err').waitFor();
  await page.locator('.toast', { hasText: "retry.json didn't upload. The file store is full." }).waitFor();
  await page.fill('#pm-input', 'retry the key');
  await page.press('#pm-input', 'Enter');
  await page.locator('.toast', { hasText: 'A file did not upload.' }).waitFor();
  assert.equal(await page.inputValue('#pm-input'), 'retry the key', 'the text stays in the box');
  assert.notEqual(mock.seen.pmSends.at(-1).text, 'retry the key', 'nothing sent while a file failed');
  await page.locator('#pm-tray .att-file .att-retry').click();
  await until(() => page.locator('#pm-tray .att-file.att-ready').count().then((n) => n === 1), 'retry uploads the file');
  await page.press('#pm-input', 'Enter');
  const sent = await until(() => { const s = mock.seen.pmSends.at(-1); return s && s.text === 'retry the key' ? s : null; }, 'retried file sent with the text');
  assert.equal(sent.files.length, 1, 'the retried file went with the text');
  assert.ok(mock.fileBytes(sent.files[0]).equals(body), 'the retried file reached the mock byte for byte');
  await page.locator('.bubble.owner', { hasText: 'retry the key' }).locator('.file-chip-name', { hasText: 'retry.json' }).waitFor();
});

// ---- media: audio and video from the PM play inline ------------------------------------------------------------------

test('media: an mp3 and an mp4 from the PM play inline with their controls, read from the raw route, with no page errors', async () => {
  const errors0 = pageErrors.length;
  const console0 = consoleErrors.length;
  const mp3 = fs.readFileSync(path.join(ROOT, 'test/fixtures/media/sample.mp3'));
  const mp4 = fs.readFileSync(path.join(ROOT, 'test/fixtures/media/sample.mp4'));
  const audio = mock.pmShareFile({ name: 'sample.mp3', type: 'audio/mpeg', data: mp3, caption: 'A tone for you.' });
  const video = mock.pmShareFile({ name: 'sample.mp4', type: 'video/mp4', data: mp4, caption: 'A test pattern.' });
  const audioId = audio.files[0].id;
  const videoId = video.files[0].id;
  // The audio row: a play button, a seek bar, the time, a mute button, a volume range and a download button. No chip.
  const row = page.locator('.bubble.pm', { hasText: 'A tone for you.' }).locator('.media-audio');
  await row.locator('.media-play').waitFor({ timeout: 8000 });
  // The source is set once the row is on screen (media.js, A.onScreen), so wait for it; the check itself is the same.
  await until(() => row.locator('audio').getAttribute('src').then((src) => !!src && src.includes(`/api/pm/files/${audioId}/raw?token=`)), 'the audio gets its raw route once on screen');
  assert.equal(await row.locator('audio').getAttribute('src').then((src) => src.includes(`/api/pm/files/${audioId}/raw?token=`)), true, 'the audio reads the raw route');
  assert.equal(await row.locator('input[type=range][aria-label="Seek"]').count(), 1, 'a seek bar');
  assert.equal(await row.locator('input[type=range][aria-label="Volume"]').count(), 1, 'a volume range');
  assert.equal(await row.locator('button[aria-label="Mute"]').count(), 1, 'a mute button');
  assert.equal(await row.locator('button[aria-label="Download sample.mp3"]').count(), 1, 'a download button');
  assert.equal(await page.locator('.bubble.pm', { hasText: 'A tone for you.' }).locator('.file-chip').count(), 0, 'no chip for audio');
  await until(() => row.locator('.media-time').innerText().then((t) => t === '0:00 / 0:01'), 'the audio length shown');
  // The video box: a video element, the controls on it, a full screen button and a download button. No chip.
  const box = page.locator('.bubble.pm', { hasText: 'A test pattern.' }).locator('.media-video');
  await box.locator('video').waitFor({ timeout: 8000 });
  await until(() => box.locator('video').getAttribute('src').then((src) => !!src && src.includes(`/api/pm/files/${videoId}/raw?token=`)), 'the video gets its raw route once on screen');
  assert.equal(await box.locator('video').getAttribute('src').then((src) => src.includes(`/api/pm/files/${videoId}/raw?token=`)), true, 'the video reads the raw route');
  assert.equal(await box.locator('button[aria-label="Full screen"]').count(), 1, 'a full screen button');
  assert.equal(await box.locator('button[aria-label="Download sample.mp4"]').count(), 1, 'a download button');
  assert.equal(await box.locator('input[type=range][aria-label="Seek"]').count(), 1, 'a seek bar on the video');
  assert.equal(await page.locator('.bubble.pm', { hasText: 'A test pattern.' }).locator('.file-chip').count(), 0, 'no chip for video');
  await until(() => box.locator('.media-time').innerText().then((t) => t === '0:00 / 0:01'), 'the video length shown');
  // Play and pause from the buttons, and the space bar on the focused video box.
  await row.locator('.media-play').click();
  await until(() => row.evaluate((el) => el.classList.contains('playing')), 'the audio is playing');
  await row.locator('.media-play').click();
  await until(() => row.evaluate((el) => !el.classList.contains('playing')), 'the audio is paused');
  await box.locator('.media-box').focus();
  await page.keyboard.press('Space');
  await until(() => box.evaluate((el) => el.classList.contains('playing')), 'space plays the video');
  await page.keyboard.press('Space');
  await until(() => box.evaluate((el) => !el.classList.contains('playing')), 'space pauses the video');
  await shot('media-players');
  // Both files were read from the raw route with a 200 or a 206.
  const reads = mock.seen.mediaReads;
  assert.ok(reads.some((r) => r.id === audioId && (r.status === 200 || r.status === 206)), 'the audio was read: ' + JSON.stringify(reads));
  assert.ok(reads.some((r) => r.id === videoId && (r.status === 200 || r.status === 206)), 'the video was read: ' + JSON.stringify(reads));
  // The download button saves the same bytes as the chip did.
  await row.locator('button.media-dl').click();
  await until(() => fs.existsSync(path.join(dlDir, 'sample.mp3')) && fs.readFileSync(path.join(dlDir, 'sample.mp3')).equals(mp3), 'sample.mp3 saved with the same bytes', 15000);
  // Nothing fell back to the download line, and no error reached the page.
  assert.equal(await page.locator('.media-fail').count(), 0, 'no player gave up');
  assert.deepEqual(pageErrors.slice(errors0), [], 'no page errors');
  assert.deepEqual(consoleErrors.slice(console0), [], 'no console errors');
});

// ---- the top bar, the drawer, the + menu, website tabs and the prompt box split button -------------------------

test('the drawer: the menu button opens it and a second press closes it; it holds the projects, the to dos and the agents', async () => {
  const menu = page.locator('#btn-menu');
  await menu.click();
  await page.locator('#drawer').waitFor({ state: 'visible' });
  assert.equal(await menu.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('#drawer').getAttribute('aria-hidden'), 'false');
  assert.equal(await page.evaluate(() => document.getElementById('app').classList.contains('drawer-open')), true, '#app has drawer-open');
  assert.equal(await page.evaluate(() => window.A.drawer.isOpen()), true);
  assert.equal(await page.locator('#drawer-backdrop').isVisible(), true, 'the backdrop is up behind the drawer');
  assert.equal(await page.locator('#project-list .proj.all').count(), 1, 'the project list is in the drawer');
  assert.equal(await page.locator('#agent-list .agent-card').count(), 6, 'the agents are in the drawer');
  assert.equal(await page.locator('#drawer #todo-panel').count(), 1, 'the to dos are in the drawer');
  assert.equal(await page.locator('#sidebar .side-foot #btn-settings').count(), 1, 'Settings sits in the drawer footer');
  await shot('16-drawer-open');
  await menu.click();
  await page.locator('#drawer').waitFor({ state: 'hidden' });
  assert.equal(await menu.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#drawer-backdrop').isVisible(), false, 'the backdrop goes with it');
  assert.equal(await page.evaluate(() => window.A.drawer.isOpen()), false);
});

test('the drawer closes on Escape, a backdrop click, a dialog or an agent card; a project pick and a fold keep it open', async () => {
  // Escape closes it.
  await openDrawer();
  await page.keyboard.press('Escape');
  await page.locator('#drawer').waitFor({ state: 'hidden' });
  // A click on the dimmed backdrop, in the main area, closes it.
  await openDrawer();
  const p = await mainAreaPoint();
  await page.mouse.click(p.x, p.y);
  await page.locator('#drawer').waitFor({ state: 'hidden' });
  // A dialog closes it: Settings opens over the page, and the drawer is gone before the dialog shows.
  await openDrawer();
  await page.click('#btn-settings');
  await page.waitForSelector('.modal.wide');
  await page.locator('#drawer').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.A.drawer.isOpen()), false, 'a dialog closes the drawer');
  await page.locator('.modal .modal-actions button', { hasText: 'Cancel' }).click();
  await page.waitForSelector('.modal', { state: 'detached' });
  // Picking a project keeps the drawer open and filters the agents.
  await openDrawer();
  await page.locator('#project-list .proj[data-project="hover-racer"]').click();
  await until(async () => (await page.locator('#agent-list .agent-card').count()) === 1, 'filtered to hover-racer');
  assert.equal(await drawerShown(), true, 'a project pick keeps the drawer open');
  // Folding a group keeps it open as well.
  const tools = page.locator('#project-list .proj-group[data-fold="g:Tools"]');
  await tools.click();
  await until(async () => (await tools.getAttribute('aria-expanded')) === 'false', 'Tools folded');
  assert.equal(await drawerShown(), true, 'a fold keeps the drawer open');
  await tools.click();
  await until(async () => (await tools.getAttribute('aria-expanded')) === 'true', 'Tools unfolded');
  await page.locator('#project-list .proj.all').click();
  await until(async () => (await page.locator('#agent-list .agent-card').count()) === 6, 'every agent again');
  // An agent card closes the drawer and opens its tab.
  await page.locator('#agent-list .agent-card', { hasText: 'anvil-1' }).click();
  await page.locator('#drawer').waitFor({ state: 'hidden' });
  await page.waitForSelector('.tab.active .tab-name:text("anvil-1")');
  await until(async () => (await termText()).includes('mock terminal for anvil-1'), 'terminal opened from the drawer');
  await page.locator('.term-view:not(.hidden) button', { hasText: 'Close tab' }).click();
  await page.waitForSelector('#tab-pm.active');
});

// With the focus on a project chevron, Escape still closes the drawer. The chevron's keydown handler (app/renderer/agents.js)
// only stops Enter and Space, so the drawer's Escape listener sees the key.
test('Escape closes the drawer even when a project chevron has the focus', async () => {
  await openDrawer();
  try {
    await page.locator('#project-list .proj[data-project="hover-racer"] .proj-fold').focus();
    await page.keyboard.press('Escape');
    await page.locator('#drawer').waitFor({ state: 'hidden', timeout: 3000 });
  } finally {
    await closeDrawer();
  }
});

// The same for an Archive? button in a row's foot line: its keydown stops only Enter and Space, so Escape closes the drawer.
test('Escape closes the drawer even when an Archive? button has the focus', async () => {
  await openDrawer();
  try {
    const archive = page.locator('#project-list .proj[data-project="wrappit"] .row-act', { hasText: 'Archive?' });
    await archive.focus();
    assert.equal(await archive.evaluate((b) => b === document.activeElement), true, 'the Archive? button has the focus');
    await page.keyboard.press('Escape');
    await page.locator('#drawer').waitFor({ state: 'hidden', timeout: 3000 });
    assert.equal(await drawerShown(), false, 'the drawer is closed');
    assert.equal(await archive.count(), 1, 'Escape did not press Archive?');
    assert.equal(mock.seen.archives.length, 0, 'no archive request was sent');
  } finally {
    await closeDrawer();
  }
});

test('the + menu: opens under the button, Escape and an outside click close it, Agent terminal opens its dialog', async () => {
  const menu = page.locator('#newtab-menu');
  const plus = page.locator('#btn-new-tab');
  const tabCount = () => page.locator('#tabbar .tab').count();
  const n0 = await tabCount();
  await plus.click();
  await menu.waitFor({ state: 'visible' });
  assert.equal(await plus.getAttribute('aria-expanded'), 'true');
  assert.match(await page.locator('#nt-agent').innerText(), /Agent terminal/);
  assert.match(await page.locator('#nt-web').innerText(), /Website/);
  assert.equal(await menu.locator('[role="menuitem"]').count(), 3, 'Agent terminal, Website and Document');
  await shot('17-newtab-menu');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  assert.equal(await plus.getAttribute('aria-expanded'), 'false');
  // A click anywhere else closes it.
  await plus.click();
  await menu.waitFor({ state: 'visible' });
  const p = await mainAreaPoint();
  await page.mouse.click(p.x, p.y);
  await menu.waitFor({ state: 'hidden' });
  assert.equal(await tabCount(), n0, 'no tab from a menu that was only opened');
  // Agent terminal opens the Start an agent dialog, and the menu closes.
  await plus.click();
  await menu.waitFor({ state: 'visible' });
  await page.click('#nt-agent');
  await page.locator('.modal h2', { hasText: 'Start an agent' }).waitFor();
  await menu.waitFor({ state: 'hidden' });
  await page.locator('.modal .modal-actions button', { hasText: 'Cancel' }).click();
  await page.waitForSelector('.modal', { state: 'detached' });
  assert.equal(await tabCount(), n0, 'cancelling the dialog adds no tab');
});

test('website tab: + Website shows the address dialog, a bad address says why, and a page opens in the tab with no Anvil bridge', async () => {
  const home = siteBase + '/page.html';
  await page.click('#btn-new-tab');
  await page.click('#nt-web');
  await page.locator('#web-url').waitFor({ state: 'visible' });
  await shot('18-web-dialog');
  await page.fill('#web-url', 'ftp://example.com');
  await page.click('.modal button[type=submit]');
  assert.match(await page.locator('.modal .form-error').innerText(), /Only web addresses \(http or https\)/);
  await page.fill('#web-url', '');
  await page.click('.modal button[type=submit]');
  assert.match(await page.locator('.modal .form-error').innerText(), /Type a web address first/);
  assert.equal(await page.locator('#tabbar .tab[data-id^="web-"]').count(), 0, 'no tab from a bad address');
  await page.fill('#web-url', home);
  await page.click('.modal button[type=submit]');
  await page.waitForSelector('.modal', { state: 'detached' });
  const tab = page.locator('#tabbar .tab[data-id^="web-"]');
  await tab.waitFor();
  await page.waitForSelector('.tab.active[data-id^="web-"]');
  assert.equal(await tab.locator('.tab-name').innerText(), '127.0.0.1', 'the tab shows the host name');
  assert.equal(await page.locator('.web-view:not(.hidden) .web-url').inputValue(), home, 'the address bar shows it');
  // The page renders inside the frame, even though it refuses to be framed.
  const frame = page.frameLocator('.web-view:not(.hidden) .web-frame');
  await frame.locator('h1', { hasText: 'Probe page' }).waitFor({ timeout: 10000 });
  assert.equal(await frame.locator('#probe').innerText(), 'probe: anvil bridge is undefined', 'the page cannot see window.anvil');
  const inner = page.frames().find((f) => f.url() === home);
  assert.ok(inner, 'the page is a frame of the window');
  assert.equal(await inner.evaluate(() => typeof window.anvil), 'undefined', 'no bridge inside the frame');
  await shot('19-web-tab');
});

test('website tab: Enter in the address bar goes to another page, a bad address keeps the page, and a bare host gets https://', async () => {
  const tab = page.locator('#tabbar .tab[data-id^="web-"]').first();
  const bar = page.locator('.web-view:not(.hidden) .web-url');
  await bar.fill(siteBase + '/second.html');
  await bar.press('Enter');
  await page.frameLocator('.web-view:not(.hidden) .web-frame').locator('h1', { hasText: 'Second page' }).waitFor({ timeout: 10000 });
  await until(async () => (await tab.getAttribute('title')).endsWith('/second.html'), 'the tab remembers the new address');
  // A bad address shows a toast and the page stays where it is.
  await bar.fill('ftp://example.com');
  await bar.press('Enter');
  await page.locator('.toast', { hasText: 'Only web addresses (http or https) can be opened.' }).waitFor();
  assert.ok((await tab.getAttribute('title')).endsWith('/second.html'), 'the tab keeps its address');
  // A bare host gets https://. The site is not reachable from here, so only the address bar is checked.
  await page.click('#btn-new-tab');
  await page.click('#nt-web');
  await page.fill('#web-url', 'example.test');
  await page.click('.modal button[type=submit]');
  await page.waitForSelector('.modal', { state: 'detached' });
  assert.equal(await page.locator('.web-view:not(.hidden) .web-url').inputValue(), 'https://example.test/');
  assert.equal(await page.locator('#tabbar .tab.active .tab-name').innerText(), 'example.test');
  await page.keyboard.press('Control+w');
  await page.waitForSelector('#tabbar .tab[data-id^="web-"]', { state: 'attached' });
  await until(async () => (await page.locator('#tabbar .tab[data-id^="web-"]').count()) === 1, 'only the first website tab is left');
});

test('website tabs come back with their address after a reload, and Ctrl+W closes the open one', async () => {
  await page.reload();
  await page.waitForSelector('#tab-pm', { state: 'attached' });
  const tabs = page.locator('#tabbar .tab[data-id^="web-"]');
  await until(async () => (await tabs.count()) === 1, 'the website tab came back');
  await until(() => tabs.first().evaluate((el) => el.classList.contains('active')), 'the website tab is the active one again');
  const address = siteBase + '/second.html';
  assert.equal(await page.locator('.web-view:not(.hidden) .web-url').inputValue(), address, 'the address is kept');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('anvil.openTabs')));
  assert.deepEqual(saved.filter((e) => e.kind === 'web').map((e) => e.url), [address], 'saved with its address');
  await page.frameLocator('.web-view:not(.hidden) .web-frame').locator('h1', { hasText: 'Second page' }).waitFor({ timeout: 10000 });
  await shot('19b-web-tab-after-reload');
  // Ctrl+W closes the website tab; the PM tab comes back and nothing is saved for the website.
  await page.keyboard.press('Control+w');
  await page.waitForSelector('#tab-pm.active');
  assert.equal(await page.locator('#tabbar .tab[data-id^="web-"]').count(), 0, 'the website tab is closed');
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('anvil.openTabs'))), [], 'nothing saved for it any more');
});

test('the prompt box: Send and Hold to talk share one split button under the text box; More opens its menu', async () => {
  await page.locator('#tab-pm').click();
  const box = await page.locator('.composer .input-box').boundingBox();
  assert.equal(await page.locator('.split-btn').count(), 1, 'one split button');
  const send = await page.locator('.split-btn #pm-send').boundingBox();
  const talk = await page.locator('.split-btn #mic-btn').boundingBox();
  assert.ok(Math.abs(send.y - talk.y) < 2, `side by side: Send ${send.y} vs Hold to talk ${talk.y}`);
  assert.ok(talk.x >= send.x + send.width - 2, 'Hold to talk sits to the right of Send');
  assert.ok(send.y > box.y + box.height, `the buttons are under the text box: ${send.y} vs box bottom ${box.y + box.height}`);
  assert.equal((await page.locator('.split-btn #mic-btn').innerText()).trim(), 'Hold to talk');
  assert.equal((await page.locator('#pm-send').innerText()).trim(), 'Send');
  // More opens its menu; Escape and a click in the text box close it.
  await page.click('#pm-more');
  await page.locator('#pm-more-menu').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#pm-more').getAttribute('aria-expanded'), 'true');
  await shot('20-pm-split-composer');
  await page.keyboard.press('Escape');
  await page.locator('#pm-more-menu').waitFor({ state: 'hidden' });
  await page.click('#pm-more');
  await page.locator('#pm-more-menu').waitFor({ state: 'visible' });
  await page.click('#pm-input');
  await page.locator('#pm-more-menu').waitFor({ state: 'hidden' });
});

test('projects list shows every project and filters the agent list', async () => {
  await openDrawer();
  const names = await page.locator('#project-list .proj:not(.all) .proj-name').allInnerTexts();
  // Recent order, family by family: Games (its newest project is the most recent) first, then anvil, Tools and Racer.
  assert.deepEqual(names, ['puzzlebox', 'hover-racer', 'hover-racer-track', 'hover-racer-neural', 'anvil', 'mill', 'mill-ui', 'wrappit', 'racer-engine', 'crowd-sim', 'walk-cycle-motion-capture', 'stars-discovery'], 'most recently worked on first');
  assert.equal(await page.locator('#project-list .proj:not(.all) .proj-badge').count(), 6);
  assert.equal(await page.locator('#agent-list .agent-card').count(), 6);
  await page.locator('#project-list .proj', { hasText: 'anvil' }).click();
  await until(async () => (await page.locator('#agent-list .agent-card').count()) === 1, 'filtered to one agent');
  assert.match(await page.locator('#agent-list .agent-card').innerText(), /anvil-1/);
  assert.match(await page.locator('#agents-title').innerText(), /anvil/i);
  await shot('04-project-filter');
  await page.locator('#project-list .proj.all').click();
  await until(async () => (await page.locator('#agent-list .agent-card').count()) === 6, 'filter cleared');
  await closeDrawer();
});

test('agent list shows names, status chips and the attention agent first', async () => {
  await openDrawer();
  const cards = await page.locator('#agent-list .agent-card').allInnerTexts();
  assert.match(cards[0], /puzzlebox-1[\s\S]*Needs you/);
  assert.match(cards.join('|'), /anvil-1[\s\S]*Working/);
  assert.match(cards.join('|'), /hover-racer-1[\s\S]*Done/);
  assert.match(cards.join('|'), /wrappit-1[\s\S]*Error/);
  await closeDrawer();
});

// The "agents working" label at the right end of the tab row (working.js). The expected words come from the mock's
// agents at the time of the check, so earlier tests that start or stop agents do not break it.
const workingNow = () => mock.state.agents.filter((a) => a.status === 'working');
const workingWords = (n) => (n === 0 ? 'No agents working' : n === 1 ? '1 agent working' : n + ' agents working');
const modelWords = { 'claude-opus-5-6': 'Opus 5.6', 'claude-sonnet-5-6': 'Sonnet 5.6', 'claude-haiku-5-5': 'Haiku 5.5', 'claude-fable-5-1': 'Fable 5.1', 'claude-fable-5-2': 'Fable 5.2' };
test('agents working: the tab row label counts the working agents, hover and a tap show the list, and none working says so', async () => {
  await closeDrawer();
  const label = page.locator('#agents-working');
  const list = page.locator('#agents-working-list');
  const rows = () => list.locator('[role="listitem"]').allTextContents();
  const labelText = () => label.textContent();
  const away = await mainAreaPoint();
  // (a) the label reads the count, singular or plural, with a status dot when agents are working.
  await until(async () => (await labelText()) === workingWords(workingNow().length), 'label counts the working agents');
  assert.equal(await label.locator('.dot.s-working').count(), workingNow().length ? 1 : 0, 'dot only when agents work');
  assert.equal(await label.getAttribute('aria-expanded'), 'false');
  // (b) hovering shows one row per working agent: name, project, model. Leaving the label hides it again.
  await label.hover();
  await list.waitFor({ state: 'visible' });
  await until(async () => JSON.stringify(await rows()) === JSON.stringify(workingNow().map((a) => `${a.name}, ${a.projectName}, ${modelWords[a.model] || a.model}`)), 'list rows match the working agents');
  await shot('agents-working-hover');
  await page.mouse.move(away.x, away.y);
  await list.waitFor({ state: 'hidden' });
  // (c) a click opens the list and it stays open when the mouse leaves; a second click closes it; Escape closes it too.
  await label.click();
  await list.waitFor({ state: 'visible' });
  assert.equal(await label.getAttribute('aria-expanded'), 'true');
  await page.mouse.move(away.x, away.y);
  await sleep(250);
  assert.equal(await list.isVisible(), true, 'a tapped list stays open when the mouse leaves');
  await label.click();
  await list.waitFor({ state: 'hidden' });
  assert.equal(await label.getAttribute('aria-expanded'), 'false');
  await label.click();
  await list.waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await list.waitFor({ state: 'hidden' });
  // It stays closed while the mouse rests on the label: opening it did not put new elements under the mouse, which would have
  // counted as the mouse coming in again.
  const kept = await label.evaluateHandle((el) => [...el.children]);
  await label.click();
  await list.waitFor({ state: 'visible' });
  assert.ok(await label.evaluate((el, was) => was.length > 0 && was.every((c, i) => el.children[i] === c), kept), 'the label keeps its elements');
  await page.keyboard.press('Escape');
  await sleep(400);
  assert.equal(await list.isVisible(), false, 'the list does not open again by itself');
  // The mouse goes off the label, so the hover below is a new one.
  await page.mouse.move(away.x, away.y);
  // (d) with no agent working: the label says so, the dot goes, and the list has one row saying so. The agents are put
  // back afterwards.
  const working = workingNow();
  try {
    for (const a of working) mock.update(a.id, { status: 'done' });
    await until(async () => (await labelText()) === 'No agents working', 'label says no agents working');
    assert.equal(await label.locator('.dot').count(), 0, 'no dot when nothing works');
    assert.match(await label.getAttribute('class'), /is-empty/);
    await label.hover();
    await list.waitFor({ state: 'visible' });
    assert.deepEqual(await rows(), ['No agents working']);
    await page.mouse.move(away.x, away.y);
    await list.waitFor({ state: 'hidden' });
  } finally {
    for (const a of working) mock.update(a.id, { status: 'working' });
  }
  await until(async () => (await labelText()) === workingWords(workingNow().length), 'label back to the count');
});

test('project rows show days idle, size and a to do badge; only idle ones offer Archive?', async () => {
  await openDrawer();
  const row = (name) => page.locator('#project-list .proj:not(.all)', { has: page.locator('.proj-name', { hasText: new RegExp('^' + name + '$') }) });
  assert.equal(await row('puzzlebox').locator('.proj-meta').innerText(), 'today · 340 MB');
  assert.equal(await row('anvil').locator('.proj-meta').innerText(), '1d ago · 1.2 GB');
  assert.equal(await row('hover-racer').locator('.proj-meta').innerText(), '12d ago · 2.8 GB');
  assert.equal(await row('wrappit').locator('.proj-meta').innerText(), '45d ago · 86 MB');
  assert.equal(await row('anvil').locator('.todo-badge').innerText(), '3');
  assert.equal(await row('puzzlebox').locator('.todo-badge').innerText(), '1');
  assert.equal(await row('hover-racer').locator('.todo-badge').count(), 0, 'no badge without open to dos');
  assert.equal(await row('wrappit').locator('.row-act').innerText(), 'Archive?');
  assert.equal(await page.locator('#project-list .row-act', { hasText: 'Archive?' }).count(), 1, 'only wrappit is past 30 days');
  assert.equal(await page.locator('#archived-toggle').innerText(), 'Archived (4)');
  assert.equal(await page.locator('#archived-list').isVisible(), false, 'archived section starts collapsed');
  await shot('03b-sidebar-rows');
  await closeDrawer();
});

test('sort toggle switches between recent and A to Z and is remembered', async () => {
  await openDrawer();
  const names = () => page.locator('#project-list .proj:not(.all) .proj-name').allInnerTexts();
  assert.equal(await page.locator('#btn-sort').innerText(), 'Recent');
  await page.click('#btn-sort');
  assert.deepEqual(await names(), ['anvil', 'hover-racer', 'hover-racer-track', 'hover-racer-neural', 'puzzlebox', 'stars-discovery', 'racer-engine', 'crowd-sim', 'walk-cycle-motion-capture', 'mill', 'mill-ui', 'wrappit']);
  assert.equal(await page.locator('#btn-sort').innerText(), 'A to Z');
  assert.equal(await page.evaluate(() => localStorage.getItem('anvil.projectSort')), '"az"');
  await shot('03c-sorted-az');
  await page.reload();
  // The drawer starts closed after a reload: the rows are in the page, and the drawer is opened again to read them.
  await page.waitForSelector('#project-list .proj:not(.all)', { state: 'attached' });
  await openDrawer();
  assert.deepEqual(await names(), ['anvil', 'hover-racer', 'hover-racer-track', 'hover-racer-neural', 'puzzlebox', 'stars-discovery', 'racer-engine', 'crowd-sim', 'walk-cycle-motion-capture', 'mill', 'mill-ui', 'wrappit'], 'choice survives a restart');
  await page.click('#btn-sort');
  assert.deepEqual(await names(), ['puzzlebox', 'hover-racer', 'hover-racer-track', 'hover-racer-neural', 'anvil', 'mill', 'mill-ui', 'wrappit', 'racer-engine', 'crowd-sim', 'walk-cycle-motion-capture', 'stars-discovery']);
  await closeDrawer();
});

test('Archive? archives with an Undo toast, Archived (n) lists it, Unarchive brings it back', async () => {
  await openDrawer();
  const names = () => page.locator('#project-list .proj:not(.all) .proj-name').allInnerTexts();
  await page.locator('#project-list .proj', { hasText: 'wrappit' }).locator('.row-act').click();
  await until(() => mock.seen.archives.at(-1), 'archive POST');
  assert.deepEqual(mock.seen.archives.at(-1), { project: 'wrappit', archived: true });
  assert.deepEqual(await names(), ['puzzlebox', 'hover-racer', 'hover-racer-track', 'hover-racer-neural', 'anvil', 'mill', 'mill-ui', 'racer-engine', 'crowd-sim', 'walk-cycle-motion-capture', 'stars-discovery']);
  const toast = page.locator('.toast', { hasText: 'Archived wrappit' });
  await toast.waitFor();
  assert.equal(await page.locator('#archived-toggle').innerText(), 'Archived (5)');
  await shot('03d-archived-toast');
  await toast.locator('.toast-act', { hasText: 'Undo' }).click();
  await until(async () => (await names()).includes('wrappit'), 'Undo put it back');
  assert.deepEqual(mock.seen.archives.at(-1), { project: 'wrappit', archived: false });
  assert.equal(await page.locator('#archived-toggle').innerText(), 'Archived (4)');
  // archive again, then open the collapsed section and use Unarchive
  await page.locator('#project-list .proj', { hasText: 'wrappit' }).locator('.row-act').click();
  await until(async () => !(await names()).includes('wrappit'), 'archived again');
  await page.click('#archived-toggle');
  await page.waitForSelector('#archived-list:not(.hidden)');
  const archived = await page.locator('#archived-list .proj-name').allInnerTexts();
  assert.deepEqual(archived, ['hover-racer-v1', 'mill', 'old-bot', 'puzzlebox-demo', 'wrappit']);
  assert.match(await page.locator('#archived-list .proj', { hasText: 'old-bot' }).innerText(), /120d ago/);
  await shot('03e-archived-open');
  await page.locator('#archived-list .proj', { hasText: 'wrappit' }).locator('.row-act', { hasText: 'Unarchive' }).click();
  await until(async () => (await names()).includes('wrappit'), 'Unarchive put it back');
  assert.equal(await page.locator('#archived-toggle').innerText(), 'Archived (4)');
  await page.click('#archived-toggle');
  await page.waitForSelector('#archived-list', { state: 'hidden' });
  await closeDrawer();
});

test('archiveAfterDays in settings controls which rows offer Archive?', async () => {
  await openDrawer();
  await page.click('#btn-settings');
  const field = page.locator('.modal .field', { hasText: 'Offer to archive projects idle for' }).locator('input');
  assert.equal(await field.inputValue(), '30');
  await field.fill('10');
  await page.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
  await page.waitForSelector('.modal', { state: 'detached' });
  assert.equal((await until(() => mock.seen.settingsPuts.at(-1), 'PUT')).ui.archiveAfterDays, 10);
  await openDrawer();
  await until(async () => (await page.locator('#project-list .row-act', { hasText: 'Archive?' }).count()) === 2, 'hover-racer (12d) now offers Archive?');
  await page.click('#btn-settings');
  await page.locator('.modal .field', { hasText: 'Offer to archive projects idle for' }).locator('input').fill('30');
  await page.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
  await page.waitForSelector('.modal', { state: 'detached' });
  await until(async () => (await page.locator('#project-list .row-act', { hasText: 'Archive?' }).count()) === 1, 'back to one Archive? button');
});

test('settings Places: add a row, save it, reopen and see it; a refused range shows the server text; remove a row and save', async () => {
  await openDrawer();
  await page.click('#btn-settings');
  const places = page.locator('.modal #settings-places');
  await places.locator('h3', { hasText: 'Places' }).waitFor();
  assert.equal(await places.locator('.place-row').count(), 0, 'an empty list to start with');
  // One row: a name and a range, saved with the rest of the settings.
  await places.locator('.place-add button').click();
  await places.locator('.place-row').nth(0).locator('.place-name').fill('work');
  await places.locator('.place-row').nth(0).locator('.place-range').fill('203.0.113.0/24');
  await page.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
  await page.waitForSelector('.modal', { state: 'detached' });
  assert.deepEqual((await until(() => mock.seen.settingsPuts.at(-1), 'PUT')).places, [{ name: 'work', range: '203.0.113.0/24' }]);
  assert.deepEqual(mock.state.settings.places, [{ name: 'work', range: '203.0.113.0/24' }]);
  // Reopened, the saved place is in the list.
  await openDrawer();
  await page.click('#btn-settings');
  const again = page.locator('.modal #settings-places');
  await again.locator('.place-row').nth(0).waitFor();
  assert.equal(await again.locator('.place-row').count(), 1);
  assert.equal(await again.locator('.place-row').nth(0).locator('.place-name').inputValue(), 'work');
  assert.equal(await again.locator('.place-row').nth(0).locator('.place-range').inputValue(), '203.0.113.0/24');
  // A bad range is refused: the Save error shows the server's words and the dialog stays open.
  await again.locator('.place-add button').click();
  await again.locator('.place-row').nth(1).locator('.place-name').fill('home');
  await again.locator('.place-row').nth(1).locator('.place-range').fill('192.168.1');
  const puts = mock.seen.settingsPuts.length;
  await page.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
  const refused = page.locator('.modal .modal-actions .form-error:not(.hidden)');
  await refused.waitFor();
  assert.match(await refused.innerText(), /Could not save: .*is not an IP address or a range/);
  assert.equal(mock.seen.settingsPuts.length, puts + 1, 'the refused save was sent once');
  assert.equal(mock.state.settings.places.length, 1, 'nothing changed on the server');
  // Remove the bad row, and the save goes through again.
  await again.locator('.place-row').nth(1).locator('.icon-btn').click();
  assert.equal(await again.locator('.place-row').count(), 1);
  await page.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
  await page.waitForSelector('.modal', { state: 'detached' });
  assert.deepEqual(mock.state.settings.places, [{ name: 'work', range: '203.0.113.0/24' }]);
});

test('the agent update digest field in settings shows 10 and saves pm.digestMinutes', async () => {
  await openDrawer();
  await page.click('#btn-settings');
  const field = page.locator('.modal .field', { hasText: 'Agent update digest (minutes)' }).locator('input');
  assert.equal(await field.inputValue(), '10');
  await field.fill('5');
  await page.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
  await page.waitForSelector('.modal', { state: 'detached' });
  assert.equal((await until(() => mock.seen.settingsPuts.at(-1), 'PUT')).pm.digestMinutes, 5);
  await until(() => mock.state.settings.pm.digestMinutes === 5, 'digest saved as 5');
  // back to the default, so later tests see 10
  await openDrawer();
  await page.click('#btn-settings');
  await page.locator('.modal .field', { hasText: 'Agent update digest (minutes)' }).locator('input').fill('10');
  await page.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
  await page.waitForSelector('.modal', { state: 'detached' });
  await until(() => mock.state.settings.pm.digestMinutes === 10, 'digest back to 10');
});

// ---- project tree: groups, nesting, folds, sorting inside families, archived parents and children ----

test('project tree: group headers show active counts and agent dots, and each level steps in 12 px deeper', async () => {
  await openDrawer();
  const group = (key) => page.locator(`#project-list .proj-group[data-fold="${key}"]`);
  assert.equal(await group('g:Games').locator('.proj-name').innerText(), 'Games');
  assert.equal(await group('g:Games').locator('.proj-count').innerText(), '4', 'puzzlebox, hover-racer and its two children');
  assert.equal(await group('g:Games').locator('.proj-badge').innerText(), '2', 'two agents inside');
  assert.equal(await group('g:Games/Puzzle').locator('.proj-count').innerText(), '1', 'a group inside a group');
  assert.equal(await group('g:Tools').locator('.proj-count').innerText(), '2', 'wrappit and mill-ui; the archived mill is not counted');
  assert.equal(await group('g:Tools').locator('.proj-badge').innerText(), '1');
  assert.equal(await group('g:Racer').locator('.proj-count').innerText(), '4', 'racer-engine, its two children and stars-discovery');
  // Polled rather than read once: this read came back empty in one run, while the same header reads 2 when probed alone.
  await until(async () => (await group('g:Racer').locator('.proj-badge').innerText()) === '2', 'Racer header shows its two agents');
  assert.equal(await group('g:Racer/Racer Model').locator('.proj-count').innerText(), '1', 'a group inside Racer');
  assert.equal(await page.locator('#project-list .proj-group[data-fold="g:Old"]').count(), 0, 'a group with only archived projects is not drawn');
  // Where each name starts, from its computed padding. All the rows are read in one step, so a redraw cannot split
  // them between two states.
  const insets = () => page.evaluate(() => {
    const inset = (sel) => {
      const el = document.querySelector(sel);
      return el ? parseFloat(getComputedStyle(el).paddingLeft) : NaN;
    };
    return {
      games: inset('.proj-group[data-fold="g:Games"]'), puzzle: inset('.proj-group[data-fold="g:Games/Puzzle"]'),
      fuzz: inset('.proj[data-project="puzzlebox"]'), sky: inset('.proj[data-project="hover-racer"]'),
      track: inset('.proj[data-project="hover-racer-track"]'), neural: inset('.proj[data-project="hover-racer-neural"]'),
      anvil: inset('.proj[data-project="anvil"]'),
      racer: inset('.proj-group[data-fold="g:Racer"]'), model: inset('.proj-group[data-fold="g:Racer/Racer Model"]'),
      astro: inset('.proj[data-project="stars-discovery"]'), engine: inset('.proj[data-project="racer-engine"]'),
      human: inset('.proj[data-project="crowd-sim"]'), walk: inset('.proj[data-project="walk-cycle-motion-capture"]'),
    };
  });
  const v = await until(async () => {
    const x = await insets();
    return Object.values(x).every(Number.isFinite) ? x : null;
  }, 'every row is drawn');
  const near = (a, b) => Math.abs(a - b) < 0.5;
  assert.ok(near(v.puzzle - v.games, 12), `group inside a group: ${v.puzzle - v.games}`);
  assert.ok(near(v.fuzz - v.puzzle, 12), `project inside a group: ${v.fuzz - v.puzzle}`);
  assert.ok(near(v.sky, v.puzzle), 'siblings line up');
  assert.ok(near(v.track - v.sky, 12), `child: ${v.track - v.sky}`);
  assert.ok(near(v.neural - v.track, 12), `grandchild: ${v.neural - v.track}`);
  assert.ok(near(v.anvil, v.games), 'a top-level project lines up with a top-level group');
  // The three-deep chain: Racer > racer-engine > crowd-sim > walk-cycle-motion-capture, and Racer > Racer Model > stars.
  assert.ok(near(v.engine - v.racer, 12) && near(v.human - v.engine, 12) && near(v.walk - v.human, 12), `chain: ${v.engine - v.racer} ${v.human - v.engine} ${v.walk - v.human}`);
  assert.ok(near(v.model - v.racer, 12) && near(v.astro - v.model, 12), `model: ${v.model - v.racer} ${v.astro - v.model}`);
  await page.locator('#sidebar').screenshot({ path: path.join(SHOTS, '05-project-tree-sidebar.png') });
  await closeDrawer();
});

test('sidebar: no project name or meta line is cut off, long names wrap, and the top-level meta is whole', async () => {
  await openDrawer();
  const cut = (sel) => page.locator(sel).evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth + 0.5).map((el) => el.textContent));
  assert.deepEqual(await cut('#project-list .proj-name'), [], 'names cut off');
  assert.deepEqual(await cut('#project-list .proj-meta'), [], 'meta lines cut off');
  assert.match(await page.locator('#project-list .proj[data-project="anvil"] .proj-meta').innerText(), /1d ago · 1\.2 GB/, 'the top-level meta is whole');
  // A long name at depth 3 wraps onto a second line; a short name on one line is about one line tall.
  const height = (name) => page.locator(`#project-list .proj[data-project="${name}"] .proj-name`).evaluate((el) => el.getBoundingClientRect().height);
  const one = await height('anvil');
  const two = await height('walk-cycle-motion-capture');
  assert.ok(two > one * 1.8, `long name ${two}px tall, short name ${one}px`);
  // The badges stay on the first line, to the right of the name.
  const badgeTop = await page.locator('#project-list .proj[data-project="walk-cycle-motion-capture"] .proj-badges').evaluate((el) => el.getBoundingClientRect().top);
  const nameTop = await page.locator('#project-list .proj[data-project="walk-cycle-motion-capture"] .proj-name').evaluate((el) => el.getBoundingClientRect().top);
  assert.ok(Math.abs(badgeTop - nameTop) < 6, `badges top ${badgeTop} vs name top ${nameTop}`);
  await closeDrawer();
});

test('folding a group hides its rows, the fold survives a reload, and Enter and Space work on the header', async () => {
  await openDrawer();
  const names = () => page.locator('#project-list .proj:not(.all) .proj-name').allInnerTexts();
  const header = page.locator('#project-list .proj-group[data-fold="g:Games"]');
  // Select a project inside Games: the folded header should then say the selection is inside it.
  await page.locator('#project-list .proj[data-project="puzzlebox"]').click();
  await until(async () => (await page.locator('#agent-list .agent-card').count()) === 1, 'selected puzzlebox');
  await header.click();
  await until(async () => (await header.getAttribute('aria-expanded')) === 'false', 'Games folded');
  assert.deepEqual(await names(), ['anvil', 'mill', 'mill-ui', 'wrappit', 'racer-engine', 'crowd-sim', 'walk-cycle-motion-capture', 'stars-discovery'], 'the rows inside Games are hidden');
  assert.equal(await header.locator('.proj-count').innerText(), '4', 'a folded group still counts its projects');
  assert.equal(await header.locator('.proj-badge').innerText(), '2', 'and shows its agents');
  assert.match(await header.getAttribute('class'), /has-selected/, 'the selected project is inside');
  // Folded state is kept in this machine's storage, so it comes back after a reload.
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('anvil.projectFolds'))), { 'g:Games': true });
  await page.reload();
  await page.waitForSelector('#project-list .proj-group', { state: 'attached' });
  await openDrawer();
  assert.equal(await page.locator('#project-list .proj-group[data-fold="g:Games"]').getAttribute('aria-expanded'), 'false', 'still folded after a reload');
  assert.deepEqual(await names(), ['anvil', 'mill', 'mill-ui', 'wrappit', 'racer-engine', 'crowd-sim', 'walk-cycle-motion-capture', 'stars-discovery'], 'and still hidden');
  // Keyboard: Enter unfolds the header, Space folds it again, Space unfolds it.
  await page.locator('#project-list .proj-group[data-fold="g:Games"]').focus();
  await page.keyboard.press('Enter');
  await until(async () => (await names()).includes('puzzlebox'), 'Enter unfolded Games');
  assert.equal(await page.locator('#project-list .proj-group[data-fold="g:Games"]').getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Space');
  await until(async () => !(await names()).includes('puzzlebox'), 'Space folded Games');
  await page.keyboard.press('Space');
  await until(async () => (await names()).includes('puzzlebox'), 'Space unfolded Games');
  assert.equal(await page.evaluate(() => localStorage.getItem('anvil.projectFolds')), '{}', 'nothing folded now');
  await page.locator('#project-list .proj.all').click();
  await closeDrawer();
});

test('a project chevron folds its children without selecting the project', async () => {
  await openDrawer();
  const names = () => page.locator('#project-list .proj:not(.all) .proj-name').allInnerTexts();
  const row = page.locator('#project-list .proj[data-project="hover-racer"]');
  await row.locator('.proj-fold').click();
  await until(async () => !(await names()).includes('hover-racer-track'), 'hover-racer folded');
  assert.equal(await row.locator('.proj-fold').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#project-list .proj:not(.all).selected').count(), 0, 'folding did not select it');
  assert.equal(await page.locator('#agent-list .agent-card').count(), 6, 'the agent list still shows every agent');
  await row.locator('.proj-fold').click();
  await until(async () => (await names()).includes('hover-racer-neural'), 'hover-racer unfolded');
  assert.equal(await row.locator('.proj-fold').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('#project-list .proj[data-project="anvil"] .proj-fold').count(), 0, 'no chevron without children');
  await closeDrawer();
});

test('a change that arrives while a project row is pressed does not take the click away, and is drawn after it', async () => {
  await openDrawer();
  const row = page.locator('#project-list .proj[data-project="hover-racer"]');
  await row.locator('.proj-name').hover();
  const before = await row.elementHandle();
  await page.mouse.down();
  mock.setSettings({});   // the page draws the project list again on this
  await sleep(200);
  assert.equal(await before.evaluate((n) => n.isConnected), true, 'the row stays while it is pressed');
  await page.mouse.up();
  await until(() => row.evaluate((n) => n.classList.contains('selected')), 'the click picked the project');
  // Without a press the list is drawn at once, and a press that is over holds nothing back.
  await sleep(100);
  const after = await row.elementHandle();
  mock.setSettings({});
  await until(() => after.evaluate((n) => !n.isConnected), 'the list is drawn again');
  await page.locator('#project-list .proj.all').click();
  await closeDrawer();
});

test('sort only reorders siblings: a recently worked child stays in its group, and the group moves up among its siblings', async () => {
  await openDrawer();
  const tree = () => page.locator('#project-list > *').evaluateAll((els) => els
    .filter((el) => !el.classList.contains('all'))
    .map((el) => '  '.repeat(parseFloat(el.style.getPropertyValue('--depth') || '0')) + (el.classList.contains('proj-group') ? '[' + el.querySelector('.proj-name').textContent + ']' : el.dataset.project)));
  const recent = ['[Games]', '  [Puzzle]', '    puzzlebox', '  hover-racer', '    hover-racer-track', '      hover-racer-neural', 'anvil', '[Tools]', '  mill', '    mill-ui', '  wrappit', '[Racer]', '  racer-engine', '    crowd-sim', '      walk-cycle-motion-capture', '  [Racer Model]', '    stars-discovery'];
  const az = ['anvil', '[Games]', '  hover-racer', '    hover-racer-track', '      hover-racer-neural', '  [Puzzle]', '    puzzlebox', '[Racer]', '  [Racer Model]', '    stars-discovery', '  racer-engine', '    crowd-sim', '      walk-cycle-motion-capture', '[Tools]', '  mill', '    mill-ui', '  wrappit'];
  assert.deepEqual(await tree(), recent, 'recent: puzzlebox is the newest, but it stays inside Games');
  await page.click('#btn-sort');
  assert.deepEqual(await tree(), az, 'A to Z: anvil moves above Games; the children keep their families');
  await page.click('#btn-sort');
  assert.deepEqual(await tree(), recent, 'back to recent');
  await closeDrawer();
});

test('an archived child is listed in Archived with where it lives, and its active parent stays in the main list', async () => {
  await openDrawer();
  await page.click('#archived-toggle');
  await page.waitForSelector('#archived-list:not(.hidden)');
  assert.deepEqual(await page.locator('#archived-list .proj-name').allInnerTexts(), ['hover-racer-v1', 'mill', 'old-bot', 'puzzlebox-demo']);
  const where = (name) => page.locator(`#archived-list .proj[data-project="${name}"] .proj-where`).innerText();
  assert.equal(await where('hover-racer-v1'), 'in Games › hover-racer');
  assert.equal(await where('puzzlebox-demo'), 'in Games › Puzzle › puzzlebox');
  assert.equal(await where('mill'), 'in Tools');
  assert.equal(await where('old-bot'), 'in Old');
  assert.equal(await page.locator('#project-list .proj[data-project="hover-racer-v1"]').count(), 0, 'the archived child is not in the main list');
  assert.equal(await page.locator('#project-list .proj[data-project="hover-racer"]').count(), 1, 'its active parent stays');
  assert.equal(await page.locator('#project-list .proj[data-project="puzzlebox"]').count(), 1, 'an active parent stays when all its children are archived');
  await page.click('#archived-toggle');
  await page.waitForSelector('#archived-list', { state: 'hidden' });
  await closeDrawer();
});

test('an archived parent with an active project inside stays in the main list, dimmed and tagged, and can be selected', async () => {
  await openDrawer();
  const mill = page.locator('#project-list .proj[data-project="mill"]');
  assert.match(await mill.getAttribute('class'), /ctx-row/);
  assert.equal(await mill.locator('.arch-tag').innerText(), 'archived');
  assert.equal(await mill.locator('.row-act', { hasText: 'Unarchive' }).count(), 1, 'still has its Unarchive button');
  const opacity = (sel) => page.locator(sel).evaluate((el) => parseFloat(getComputedStyle(el).opacity));
  const dimmed = await opacity('#project-list .proj[data-project="mill"]');
  const normal = await opacity('#project-list .proj[data-project="anvil"]');
  assert.ok(dimmed < normal, `dimmed ${dimmed} vs ${normal}`);
  assert.equal(await page.locator('#project-list .proj[data-project="mill-ui"]').count(), 1, 'its active child is under it');
  // Click until it is selected. Never click a selected row again, since that would unselect it.
  await until(async () => {
    // textContent, not innerText: the title is uppercase on screen.
    if ((await page.locator('#agents-title').textContent()) === 'Agents · mill') return true;
    // force: the row grows on hover, which moves the name, so the usual stability wait keeps failing.
    await mill.locator('.proj-name').click({ timeout: 2000, force: true }).catch(() => {});
    return false;
  }, 'mill selected');
  assert.equal(await page.locator('#project-list .proj:not(.all).selected').count(), 1);
  await page.locator('#project-list .proj.all').click();
  await closeDrawer();
});

test('To do panel: hidden for All projects, lists open items, tick, add, Show done', async () => {
  await openDrawer();
  assert.equal(await page.locator('#todo-panel').isVisible(), false, 'hidden with All projects');
  await page.locator('#project-list .proj', { hasText: 'anvil' }).click();
  await page.locator('#todo-panel').waitFor();
  const items = () => page.locator('#todo-list .todo-item .todo-text').allInnerTexts();
  await until(async () => (await items()).length === 3, 'three open items');
  assert.deepEqual(await items(), ['Write the install notes', 'Add a dark/light toggle', 'Show cost per agent']);
  assert.match(await page.locator('#todo-title').innerText(), /to do.*3/i);
  assert.equal(await page.locator('#todo-list .todo-date').first().innerText(), 'Oct 20');
  await shot('03f-todo-panel');
  // tick one off
  await page.locator('#todo-list .todo-item', { hasText: 'Add a dark/light toggle' }).locator('input').click();
  await until(() => mock.seen.todoChanges.at(-1), 'todo POST');
  assert.deepEqual(mock.seen.todoChanges.at(-1), { project: 'anvil', id: 2, state: 'done' });
  await until(async () => (await items()).length === 2, 'item left the open list');
  await until(async () => (await page.locator('#project-list .proj', { hasText: 'anvil' }).locator('.todo-badge').innerText()) === '2', 'sidebar badge now 2');
  // add one
  await page.fill('#todo-input', 'Record a demo video');
  await page.press('#todo-input', 'Enter');
  await until(async () => (await items()).includes('Record a demo video'), 'new item listed');
  assert.equal(mock.seen.posts.filter((p) => p.path === '/api/projects/todos').at(-1).body.text, 'Record a demo video');
  assert.equal(await page.inputValue('#todo-input'), '');
  await until(async () => (await page.locator('#project-list .proj', { hasText: 'anvil' }).locator('.todo-badge').innerText()) === '3', 'badge back to 3');
  // show done
  await page.click('#todo-showdone');
  await until(async () => (await items()).length === 5, 'done items shown too');
  const done = page.locator('#todo-list .todo-item.done');
  assert.equal(await done.count(), 2);
  assert.equal(await done.first().locator('input').isChecked(), true);
  await shot('03g-todo-show-done');
  // untick reopens
  await page.locator('#todo-list .todo-item', { hasText: 'Fix pop-out on Wayland' }).locator('input').click();
  await until(() => mock.seen.todoChanges.at(-1).state === 'open', 'reopen POST');
  await page.click('#todo-showdone');
  await until(async () => (await items()).length === 4, 'four open after reopening');
  // other project, then back to All
  await page.locator('#project-list .proj', { hasText: 'puzzlebox' }).click();
  await until(async () => (await items()).join() === 'Tune level 12', 'puzzlebox list');
  await page.locator('#project-list .proj.all').click();
  await page.locator('#todo-panel').waitFor({ state: 'hidden' });
  await closeDrawer();
});

test('PM model chip keeps an old session selected without offering it for a new choice', async () => {
  const current = await page.locator('#pm-model').inputValue();
  const previous = 'claude2/claude-opus-5-5';
  const show = (model) => page.evaluate((id) => {
    A.state.pm = { ...A.state.pm, model: id };
    A.pm.status();
  }, model);
  const sel = page.locator('#pm-model');
  try {
    await show(previous);
    assert.equal(await sel.inputValue(), previous);
    assert.equal(await sel.locator('option:not([hidden])[value="claude2/claude-opus-5-5"]').count(), 0);
    assert.equal(await sel.locator('option:not([hidden])[value="claude2/claude-opus-5-6"]').count(), 1);
  } finally {
    await show(current);
  }
  assert.equal(await sel.locator('option[hidden]').count(), 0);
});

test('PM model chip is a dropdown: choosing a model shows switching... until pm.status confirms', async () => {
  const sel = page.locator('#pm-model');
  const labels = await sel.locator('option').allInnerTexts();
  const agy = ['Gemini 4 Carbon', 'Gemini 4 Carbon (High)', 'Gemini 4 Carbon (Low)'];
  assert.deepEqual(labels.slice(0, 6), ['Sonnet 5.6', 'Opus 5.6', 'Haiku 5.5', 'Fable 5.1', 'Fable 5.2', 'GLM 5.3 Flash (opencode)']);
  assert.deepEqual(labels.slice(6, 7), ['Qwen4 35B-A3B (local)']);
  assert.deepEqual(labels.slice(7, 10), ['GPT-6.3 Astra (Codex)', 'GPT-6.2 Astra (Codex)', 'GPT-6.2 Sol (Codex)']);
  assert.deepEqual(labels.slice(10, 15), ['Muse Spark 1.3 (Muse)', 'Muse Spark 1.2 (Muse)', 'Muse Ember 1.1 (Muse)', 'Muse Ember 1.0 (Muse)', 'Muse Wonder 1.0 (Muse)']);
  assert.deepEqual(labels.slice(15, 18), agy);
  assert.equal(labels.length, 6 + 1 + 3 + 5 + 21 + 5, 'the local model, 3 Codex, 5 Muse and 21 agy models follow the claude and opencode ones, then the 5 Claude 2 ones');
  assert.deepEqual(labels.slice(-5), ['Sonnet 5.6 · Claude 2', 'Opus 5.6 · Claude 2', 'Haiku 5.5 · Claude 2', 'Fable 5.1 · Claude 2', 'Fable 5.2 · Claude 2']);
  await sel.waitFor();
  await sel.selectOption('claude-fable-5-1');
  await page.locator('#pm-model-note').waitFor({ timeout: 2000 });
  assert.equal(await page.locator('#pm-model-note').innerText(), 'switching...');
  assert.equal(await sel.isDisabled(), true);
  await shot('03h-model-switching');
  assert.equal(mock.seen.modelPuts.at(-1), 'claude-fable-5-1');
  await page.locator('#pm-model-note').waitFor({ state: 'hidden', timeout: 5000 });
  assert.equal(await sel.inputValue(), 'claude-fable-5-1');
  assert.equal(await sel.isDisabled(), false);
  await page.locator('.system-line', { hasText: 'Switched to claude-fable-5-1' }).waitFor();
  await shot('03i-model-fable');
  await sel.selectOption('claude-sonnet-5-6');
  await page.locator('#pm-model-note').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
  await until(() => mock.state.pm.model === 'claude-sonnet-5-6', 'back on Sonnet');
  await until(async () => (await sel.inputValue()) === 'claude-sonnet-5-6', 'dropdown shows Sonnet');
  // Fable 5.2: same flow, then back to Sonnet.
  await sel.selectOption('claude-fable-5-2');
  await page.locator('#pm-model-note').waitFor({ timeout: 2000 });
  assert.equal(await sel.isDisabled(), true);
  assert.equal(mock.seen.modelPuts.at(-1), 'claude-fable-5-2');
  await page.locator('#pm-model-note').waitFor({ state: 'hidden', timeout: 5000 });
  assert.equal(await sel.inputValue(), 'claude-fable-5-2');
  await page.locator('.system-line', { hasText: 'Switched to claude-fable-5-2' }).waitFor();
  await sel.selectOption('claude-sonnet-5-6');
  await until(() => mock.state.pm.model === 'claude-sonnet-5-6', 'back on Sonnet after Fable 5.2');
  await until(async () => (await sel.inputValue()) === 'claude-sonnet-5-6', 'dropdown shows Sonnet after Fable 5.2');
});

test('PM effort select sits next to the model: low for Fable, changing it sends PUT /api/pm/effort until pm.status confirms', async () => {
  const model = page.locator('#pm-model');
  const effort = page.locator('#pm-effort');
  await model.waitFor();
  await effort.waitFor();
  assert.deepEqual(await effort.locator('option').allInnerTexts(), ['Default', 'Low', 'Medium', 'High', 'XHigh', 'Max']);
  // Same row as the model chip, just after it.
  const a = await model.boundingBox();
  const b = await effort.boundingBox();
  assert.ok(Math.abs(a.y - b.y) < 12, 'same row');
  assert.ok(b.x > a.x, 'after the model chip');
  // Sonnet 5.6 runs at medium by default.
  assert.equal(await effort.inputValue(), 'medium');
  // Fable runs at low by default, and the select shows that.
  await model.selectOption('claude-fable-5-2');
  await until(async () => (await model.inputValue()) === 'claude-fable-5-2', 'model shows Fable 5.2');
  await until(async () => (await effort.inputValue()) === 'low', 'Fable shows low');
  await shot('03j-effort-fable');
  // High: the select waits ("switching...") until pm.status reports high.
  await effort.selectOption('high');
  await page.locator('#pm-effort-note').waitFor({ timeout: 2000 });
  assert.equal(await page.locator('#pm-effort-note').innerText(), 'switching...');
  assert.equal(await effort.isDisabled(), true);
  assert.equal(mock.seen.effortPuts.at(-1), 'high');
  await page.locator('#pm-effort-note').waitFor({ state: 'hidden', timeout: 5000 });
  assert.equal(await effort.inputValue(), 'high');
  assert.equal(await effort.isDisabled(), false);
  // Max, the top effort: the same wait as High, then the select shows max.
  await effort.selectOption('max');
  await page.locator('#pm-effort-note').waitFor({ timeout: 2000 });
  assert.equal(await page.locator('#pm-effort-note').innerText(), 'switching...');
  assert.equal(await effort.isDisabled(), true);
  await until(() => mock.seen.effortPuts.at(-1) === 'max', 'max sent to the server');
  await page.locator('#pm-effort-note').waitFor({ state: 'hidden', timeout: 5000 });
  assert.equal(await effort.inputValue(), 'max');
  assert.equal(await effort.isDisabled(), false);
  // A model change without an effort clears it, so Sonnet shows medium again.
  await model.selectOption('claude-sonnet-5-6');
  await until(() => mock.state.pm.model === 'claude-sonnet-5-6', 'back on Sonnet');
  await until(async () => (await effort.inputValue()) === 'medium', 'Sonnet shows medium');
});

test('headed agent opens a terminal tab: output shows and typing echoes', async () => {
  await openDrawer();
  await page.locator('#agent-list .agent-card', { hasText: 'anvil-1' }).click();
  await page.waitForSelector('.tab.active .tab-name:text("anvil-1")');
  await until(async () => (await termText()).includes('mock terminal for anvil-1'), 'bash output in xterm');
  await page.locator('.term-view:not(.hidden) .xterm').click();
  await page.keyboard.type('echo typed-$((6*7))', { delay: 15 });
  await page.keyboard.press('Enter');
  await until(async () => /^typed-42$/m.test(await termText()), 'echo result in the terminal');
  assert.ok(mock.seen.termInputs.join('').includes('echo typed-'), 'keystrokes reached /term');
  assert.ok(mock.seen.termResizes.length > 0, 'a resize was sent');
  await shot('05-terminal-tab');
  // header buttons
  const head = await page.locator('.term-view:not(.hidden) .view-head').innerText();
  for (const label of ['Pop out', 'Stop', 'Close tab']) assert.ok(head.includes(label), label);
});

test('closing a tab never stops the agent; the PM tab comes back', async () => {
  const stopsBefore = mock.seen.posts.filter((p) => /\/stop$/.test(p.path)).length;
  await page.locator('.term-view:not(.hidden) button', { hasText: 'Close tab' }).click();
  await page.waitForSelector('#tab-pm.active');
  assert.equal(await page.locator('.tab:not(#tab-pm)').count(), 0);
  assert.equal(mock.seen.posts.filter((p) => /\/stop$/.test(p.path)).length, stopsBefore);
  assert.equal(mock.state.agents.find((a) => a.name === 'anvil-1').status, 'working');
});

test('headless agent tab shows the log, sends a follow-up and opens as terminal', async () => {
  await openDrawer();
  await page.locator('#agent-list .agent-card', { hasText: 'hover-racer-1' }).click();
  await page.waitForSelector('.log-view:not(.hidden) .log');
  await until(async () => (await page.locator('.log-view:not(.hidden) .log').innerText()).includes('Fixed the track spline bug'), 'log text');
  assert.match(await page.locator('.log-view:not(.hidden) .log-meta').innerText(), /\$0\.42/);
  await shot('06-headless-tab');
  await page.fill('.log-view:not(.hidden) .follow-input', 'also add a changelog line');
  await page.locator('.log-view:not(.hidden) button', { hasText: 'Send follow-up' }).click();
  await until(() => mock.seen.posts.find((p) => /hover-racer-1|a-[0-9a-f]+\/send$/.test(p.path) && p.body.text === 'also add a changelog line'), 'follow-up POST');
  const a = mock.state.agents.find((x) => x.name === 'hover-racer-1');
  await until(() => a.status === 'done' && a.lastMessage.includes('fake reply'), 'mock finished the follow-up');
  await page.locator('.log-view:not(.hidden) button', { hasText: 'Open as terminal' }).click();
  await until(async () => (await termText()).includes('mock terminal for hover-racer-1'), 'promoted agent shows a terminal');
  assert.equal(a.mode, 'headed');
  await page.locator('.term-view:not(.hidden) button', { hasText: 'Close tab' }).click();
});

test('+ Agent dialog starts an agent and opens its tab; headless needs a task', async () => {
  await openDrawer();
  await page.click('#btn-new-agent');
  await page.waitForSelector('.modal');
  await shot('07-new-agent-dialog');
  await page.click('#na-headless');
  await page.click('.modal button[type=submit]');
  assert.match(await page.locator('.modal .form-error').innerText(), /needs a task/);
  await page.selectOption('#na-project', { label: 'wrappit' });
  await page.fill('#na-task', 'Run the notes check');
  await page.click('#na-headless');
  await page.click('.modal button[type=submit]');
  await page.waitForSelector('.modal', { state: 'detached' });
  await page.waitForSelector('.tab.active .tab-name:text("wrappit-2")');
  const post = mock.seen.posts.filter((p) => p.path === '/api/agents').at(-1).body;
  assert.equal(post.mode, 'headless');
  assert.equal(post.task, 'Run the notes check');
  assert.match(post.project, /wrappit/);
  await page.locator('.log-view:not(.hidden) button', { hasText: 'Close tab' }).click();
});

test('new project and add-folder dialogs work and validate', async () => {
  await openDrawer();
  await page.click('#btn-add-project');
  await page.fill('#np-name', 'Bad Name');
  await page.click('.modal button[type=submit]');
  assert.match(await page.locator('.modal .form-error').innerText(), /lowercase/);
  await page.fill('#np-name', 'tetris-pro');
  await page.fill('#np-desc', 'A puzzle game');
  await page.click('.modal button[type=submit]');
  await page.waitForSelector('.modal', { state: 'detached' });
  // The dialog closed the drawer, so it is opened again to see the new row.
  await openDrawer();
  await page.locator('#project-list .proj', { hasText: 'tetris-pro' }).waitFor();
  assert.deepEqual(mock.seen.posts.filter((p) => p.path === '/api/projects').at(-1).body, { name: 'tetris-pro', description: 'A puzzle game' });
  await page.click('#btn-add-project');
  await page.click('.modal .seg:text("Add existing folder")');
  await page.fill('#np-path', '/home/user/Projects/stuff');
  await page.click('.modal button[type=submit]');
  await page.waitForSelector('.modal', { state: 'detached' });
  await openDrawer();
  await page.locator('#project-list .proj', { hasText: 'stuff' }).waitFor();
  await page.locator('#project-list .proj.all').click();
  await closeDrawer();
});

test('settings modal opens, edits and saves with PUT /api/settings', async () => {
  await openDrawer();
  await page.click('#btn-settings');
  await page.waitForSelector('.modal.wide');
  await shot('08-settings');
  const selects = page.locator('.modal select');
  await selects.nth(0).selectOption('claude-opus-5-6');            // PM model
  await page.locator('.modal input[type=range]').nth(0).fill('1.25'); // speed
  await page.locator('.modal .key-capture').nth(0).click();         // PTT key capture
  await page.keyboard.press('F9');
  assert.equal(await page.locator('.modal .key-capture').nth(0).innerText(), 'F9');
  await page.locator('.modal .key-capture').nth(1).click();         // global shortcut capture
  await page.keyboard.press('Control+Shift+KeyV');
  assert.equal(await page.locator('.modal .key-capture').nth(1).innerText(), 'CommandOrControl+Shift+V');
  await page.locator('.modal input[type=range]').last().fill('17');  // terminal font size
  await page.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
  await page.waitForSelector('.modal', { state: 'detached' });
  const put = await until(() => mock.seen.settingsPuts.at(-1), 'settings PUT');
  assert.equal(put.pm.model, 'claude-opus-5-6');
  assert.equal(put.voice.speed, 1.25);
  assert.equal(put.voice.pttKey, 'F9');
  assert.equal(put.voice.toggleShortcut, 'CommandOrControl+Shift+V');
  assert.equal(put.ui.terminalFontSize, 17);
  assert.equal(mock.state.settings.pm.model, 'claude-opus-5-6');
  // put the hold-to-talk key back for the voice tests
  await openDrawer();
  await page.click('#btn-settings');
  await page.locator('.modal .key-capture').nth(0).click();
  await page.keyboard.press('F8');
  await page.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
  await page.waitForSelector('.modal', { state: 'detached' });
  await until(() => mock.state.settings.voice.pttKey === 'F8', 'PTT key back to F8');
});

test('About in Settings credits Pocket TTS under CC-BY-4.0', async () => {
  await openDrawer();
  await page.click('#btn-settings');
  await page.waitForSelector('.modal.wide');
  const about = page.locator('#settings-about');
  assert.equal(await about.count(), 1, 'an About section in Settings');
  const text = await about.innerText();
  assert.match(text, /Pocket TTS by Kyutai/, 'the voice model is credited: ' + text);
  assert.match(text, /CC-BY-4\.0/, 'with its licence: ' + text);
  await about.scrollIntoViewIfNeeded();
  await shot('21-settings-about');
  await page.locator('.modal .modal-actions button', { hasText: 'Cancel' }).click();
  await page.waitForSelector('.modal', { state: 'detached' });
  await closeDrawer();
});

test('push to talk: mic frames reach the backend, transcript bubble, speech plays', async () => {
  await until(() => mock.audioOpen() === 1, 'audio socket connected');
  const before = mock.seen.audioFrames;
  const mic = page.locator('#mic-btn');
  const box = await mic.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForSelector('#mic-btn.listening', { timeout: 6000 });
  assert.match(await page.locator('.listen-bar').innerText(), /Listening/);
  await sleep(900);
  await shot('09-listening');
  await page.mouse.up();
  await until(() => mock.seen.audioFrames > before + 10, 'binary audio frames at the mock');
  assert.ok(mock.seen.audioBytes > 0 && mock.seen.audioBytes % 4 === 0, 'frames are whole Float32 samples');
  await until(() => mock.seen.audioJson.some((m) => m.type === 'ptt.end'), 'ptt.end');
  const types = mock.seen.audioJson.map((m) => m.type);
  assert.ok(types.includes('ptt.start') && types.includes('ptt.end'), 'ptt.start and ptt.end: ' + types);
  assert.ok(types.indexOf('ptt.start') < types.indexOf('ptt.end'));
  await page.locator('.bubble.owner', { hasText: 'test transcript' }).waitFor();
  await page.locator('.bubble.pm', { hasText: 'echo: test transcript' }).waitFor();
  assert.deepEqual(mock.seen.pmSends.at(-1), { text: 'test transcript', source: 'voice', images: [] });
  await until(() => mock.seen.audioJson.some((m) => m.type === 'tts.playing' && m.on === true), 'tts.playing on');
  await until(() => mock.seen.audioJson.some((m) => m.type === 'tts.playing' && m.on === false), 'tts.playing off after the chunk ends', 10000);
  const idx = (on) => mock.seen.audioJson.findIndex((m) => m.type === 'tts.playing' && m.on === on);
  assert.ok(idx(true) < idx(false));
  await shot('10-after-voice');
});

test('hold the talk key (F8) from the message box also records', async () => {
  const before = mock.seen.audioJson.filter((m) => m.type === 'ptt.start').length;
  await page.focus('#pm-input');
  await page.keyboard.down('F8');
  await page.waitForSelector('#mic-btn.listening', { timeout: 6000 });
  await sleep(400);
  await page.keyboard.up('F8');
  await until(() => mock.seen.audioJson.filter((m) => m.type === 'ptt.start').length === before + 1, 'second ptt.start');
  await until(() => mock.seen.audioJson.filter((m) => m.type === 'ptt.end').length >= 2, 'second ptt.end');
  await until(() => mock.seen.pmSends.filter((s) => s.source === 'voice').length === 2, 'second voice message');
  // stop speaking button cancels playback and tells the backend
  await page.locator('#stop-speak-btn:not([disabled])').waitFor({ timeout: 6000 }).catch(() => {});
  await page.click('#stop-speak-btn', { force: true }).catch(() => {});
});

// A cancelled hold: ptt.start went out, ptt.cancel follows it, no ptt.end and no new message. Call after the release.
async function assertCancelledHold(ptt0, sends0) {
  await until(() => mock.seen.audioJson.slice(ptt0).some((m) => m.type === 'ptt.cancel'), 'ptt.cancel at the mock');
  await sleep(500);
  const types = mock.seen.audioJson.slice(ptt0).map((m) => m.type);
  assert.ok(types.includes('ptt.start'), 'ptt.start went out before the cancel: ' + types);
  assert.ok(types.indexOf('ptt.start') < types.indexOf('ptt.cancel'), 'cancel after start: ' + types);
  assert.equal(types.includes('ptt.end'), false, 'no ptt.end after a cancel: ' + types);
  assert.equal(mock.seen.pmSends.length, sends0, 'nothing sent to the PM');
}

test('hold the mic button and right-click: the hold is cancelled, the menu stays shut, nothing is sent, and the release does nothing', async () => {
  const ptt0 = mock.seen.audioJson.length;
  const sends0 = mock.seen.pmSends.length;
  const box = await page.locator('#mic-btn').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForSelector('#mic-btn.listening', { timeout: 6000 });
  await sleep(300);
  // A cancelable contextmenu while held: the page must block the menu.
  const prevented = await page.evaluate(() => {
    const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    document.dispatchEvent(e);
    return e.defaultPrevented;
  });
  assert.equal(prevented, true, 'the context menu is blocked while holding');
  await until(async () => (await page.locator('#mic-btn .mic-label').textContent()).includes('Cancelled'), 'Cancelled on the talk button');
  await shot('voice-cancel-right-click');
  await page.mouse.up();
  await assertCancelledHold(ptt0, sends0);
  assert.equal(await page.locator('#mic-btn.listening').count(), 0, 'the button is no longer listening');
});

test('hold the talk key (F8) and press Escape: the hold is cancelled, nothing is sent, and the key release does nothing', async () => {
  const ptt0 = mock.seen.audioJson.length;
  const sends0 = mock.seen.pmSends.length;
  await page.focus('#pm-input');
  await page.keyboard.down('F8');
  await page.waitForSelector('#mic-btn.listening', { timeout: 6000 });
  await sleep(300);
  await page.keyboard.press('Escape');
  await until(async () => (await page.locator('#mic-btn .mic-label').textContent()).includes('Cancelled'), 'Cancelled on the talk button');
  await page.keyboard.up('F8');
  await assertCancelledHold(ptt0, sends0);
  assert.equal(await page.locator('#mic-btn.listening').count(), 0, 'the button is no longer listening');
});

test('hands-free and the speaker toggle talk to the backend', async () => {
  await page.click('#hf-btn');
  await until(() => mock.seen.audioJson.some((m) => m.type === 'handsfree' && m.on === true), 'handsfree on sent');
  await until(() => mock.state.settings.voice.handsFree === true, 'handsFree saved');
  await page.click('#hf-btn');
  await until(() => mock.seen.audioJson.some((m) => m.type === 'handsfree' && m.on === false), 'handsfree off sent');
  await page.click('#speak-btn');
  await until(() => mock.state.settings.voice.speak === false, 'speak off saved');
  assert.match(await page.locator('#speak-btn').innerText(), /Voice off/);
  await page.click('#speak-btn');
  await until(() => mock.state.settings.voice.speak === true, 'speak on saved');
});

test('the driving toggle shows only while the mode is on, and a click turns it off', async () => {
  const driveOn = () => page.locator('#drive-btn').evaluate((b) => b.classList.contains('on') && b.getAttribute('aria-pressed') === 'true');
  const shows = () => page.locator('#drive-btn').isVisible();
  assert.equal(await shows(), false, 'no driving button while the mode is off');
  mock.setSettings({ pm: { driving: true } });
  await until(shows, 'the driving button shows once the mode is on');
  await until(driveOn, 'driving button is on');
  await page.locator('#pm-composer').screenshot({ path: path.join(SHOTS, 'drive-desktop.png') });
  await page.click('#drive-btn');
  await until(() => mock.state.settings.pm.driving === false, 'driving off saved');
  await until(async () => !(await shows()), 'the button goes away with the mode');
  // On and off again by the server (a change from another page): the button follows, no click.
  mock.setSettings({ pm: { driving: true } });
  await until(shows, 'the button follows the server on');
  mock.setSettings({ pm: { driving: false } });
  await until(async () => !(await shows()), 'the button follows the server off');
});

test('Pop out opens a real terminal window attached to the agent tmux session', async () => {
  const a = mock.state.agents.find((x) => x.name === 'anvil-1');
  await openDrawer();
  await page.locator('#agent-list .agent-card', { hasText: 'anvil-1' }).click();
  await page.waitForSelector('.term-view:not(.hidden)');
  await page.locator('.term-view:not(.hidden) button', { hasText: 'Pop out' }).click();
  const args = await until(() => fs.existsSync(popoutFile) && fs.readFileSync(popoutFile, 'utf8').trim().split('\n'), 'gnome-terminal was started');
  assert.deepEqual(args.slice(0, 7), ['--title', 'Anvil: anvil-1', '--', 'tmux', '-S', '/tmp/anvil-e2e.sock', 'attach']);
  assert.deepEqual(args.slice(7), ['-t', 'anvil-' + a.id]);
  fs.unlinkSync(popoutFile);
  // a focus message with popout:true opens the tab and pops it out too
  mock.focus(a.id, true);
  await until(() => fs.existsSync(popoutFile), 'focus with popout started a terminal');
  fs.unlinkSync(popoutFile);
  await page.locator('.term-view:not(.hidden) button', { hasText: 'Close tab' }).click();
});

test('global talk shortcut is registered, follows settings, and toggles recording', async () => {
  const registered = (acc) => app.evaluate(({ globalShortcut }, a) => globalShortcut.isRegistered(a), acc);
  assert.equal(await registered('CommandOrControl+Shift+V'), true, 'shortcut from the saved settings');
  assert.equal(await registered('CommandOrControl+Alt+Space'), false, 'the old shortcut is released');
  const starts = () => mock.seen.audioJson.filter((m) => m.type === 'ptt.start').length;
  const ends = () => mock.seen.audioJson.filter((m) => m.type === 'ptt.end').length;
  const s0 = starts(), e0 = ends();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('anvil:voice-toggle'));
  await until(() => starts() === s0 + 1, 'toggle starts recording');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('anvil:voice-toggle'));
  await until(() => ends() === e0 + 1, 'toggle again stops recording');
  await until(() => page.locator('#mic-btn.listening').count().then((n) => n === 0), 'mic back to idle');
});

test('New conversation sits in the More menu, asks first, then adds a divider; the menu closes on a pick', async () => {
  const dividers = () => page.locator('.system-line', { hasText: 'New conversation.' }).count();
  const n0 = await dividers();
  // Open More, then New conversation: the confirmation shows, and Cancel changes nothing.
  await page.click('#pm-more');
  await page.locator('#pm-more-menu').waitFor({ state: 'visible' });
  await page.click('#pm-new');
  await page.waitForSelector('.modal');
  await page.locator('.modal button', { hasText: 'Cancel' }).click();
  await sleep(200);
  assert.equal(await dividers(), n0, 'cancel changes nothing');
  // Again, and this time start it: a divider line is added, and the More menu is shut.
  await page.click('#pm-more');
  await page.locator('#pm-more-menu').waitFor({ state: 'visible' });
  await page.click('#pm-new');
  await page.locator('.modal button', { hasText: 'Start new' }).click();
  await until(async () => (await dividers()) === n0 + 1, 'divider line added');
  await page.locator('#pm-more-menu').waitFor({ state: 'hidden' });
  await shot('11b-new-conversation');
});

test('Remove deletes an agent after confirming', async () => {
  await openDrawer();
  await page.locator('#agent-list .agent-card', { hasText: 'wrappit-1' }).click();
  await page.waitForSelector('.log-view:not(.hidden)');
  await page.locator('.log-view:not(.hidden) button', { hasText: 'Remove' }).click();
  await page.locator('.modal button', { hasText: 'Remove' }).click();
  await until(() => !mock.state.agents.find((a) => a.name === 'wrappit-1'), 'agent deleted on the backend');
  await page.waitForSelector('#tab-pm.active');
  await openDrawer();
  assert.equal(await page.locator('#agent-list .agent-card', { hasText: 'wrappit-1' }).count(), 0);
  await closeDrawer();
});

test('a focus message opens that agent tab', async () => {
  const a = mock.state.agents.find((x) => x.name === 'puzzlebox-1');
  mock.focus(a.id, false);
  await page.waitForSelector('.tab.active .tab-name:text("puzzlebox-1")');
  await until(async () => (await termText()).includes('mock terminal for puzzlebox-1'), 'terminal for the focused agent');
  await shot('11-focus-tab');
  await page.locator('.term-view:not(.hidden) button', { hasText: 'Close tab' }).click();
});

test('an agent needing attention raises a toast and an amber dot', async () => {
  mock.update('anvil-1', { status: 'attention', attention: 'Claude needs your permission to use Edit' });
  await page.locator('.toast.warn', { hasText: 'anvil-1 needs you' }).waitFor();
  await openDrawer();
  await page.locator('#project-list .proj', { hasText: 'anvil' }).locator('.dot.d-attention').waitFor();
  await shot('12-attention-toast');
  await closeDrawer();
  mock.update('anvil-1', { status: 'working', attention: '' });
});

test('backend down shows the clear screen and the app recovers when it returns', async () => {
  await mock.close();
  await page.waitForSelector('#down:not(.hidden)', { timeout: 8000 });
  assert.match(await page.locator('#down').innerText(), /Anvil server isn't running/);
  assert.match(await page.locator('#down').innerText(), /sudo systemctl start anvil/);
  await shot('13-backend-down');
  await sleep(3500); // it keeps retrying while down
  assert.equal(await page.locator('#down').isVisible(), true);
  await mock.listen();
  await page.waitForSelector('#down', { state: 'hidden', timeout: 10000 });
  // The agents came back with the page. The drawer is closed, so the rows are checked as attached, not visible.
  await page.locator('#agent-list .agent-card').first().waitFor({ state: 'attached' });
  await until(() => mock.audioOpen() === 1, 'audio socket reconnected');
  // a message still works after recovering
  await page.fill('#pm-input', 'back again');
  await page.press('#pm-input', 'Enter');
  await page.locator('.bubble.pm', { hasText: 'echo: back again' }).waitFor();
  await shot('14-recovered');
});

test('headed terminal reconnects after the backend comes back', async () => {
  await openDrawer();
  await page.locator('#agent-list .agent-card', { hasText: 'anvil-1' }).click();
  await until(async () => (await termText()).includes('mock terminal for anvil-1'), 'terminal output');
  await mock.close();
  await page.waitForSelector('#down:not(.hidden)', { timeout: 8000 });
  await mock.listen();
  await page.waitForSelector('#down', { state: 'hidden', timeout: 10000 });
  await until(async () => (await termText()).includes('mock terminal for anvil-1'), 'terminal re-attached after restart');
  await page.locator('.term-view:not(.hidden) button', { hasText: 'Close tab' }).click();
});

// ---- AI usage strip --------------------------------------------------------------------------------
// The strip sits in the top bar, between the menu button and the wordmark: a segment per AI provider, drawn from the
// usage the backend sends.
const usageSeg = (id) => page.locator(`#usage-strip .usage-seg[data-provider="${id}"]`);
const usageText = (id) => usageSeg(id).textContent();
// True when the strip is drawn and is the element on top at its middle (nothing covers it).
const stripOnTop = () => page.evaluate(() => {
  const strip = document.querySelector('#usage-strip');
  const r = strip.getBoundingClientRect();
  const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return r.height > 20 && !!(el && el.closest('#usage-strip'));
});

test('usage strip: one segment per AI provider, inside the top bar in its own row, centred on the window, nothing covers it, the app starts below the bar', async () => {
  // The strip sits alone in the top row of the bar, centred on the window. The menu, the wordmark, the pills and the Desktop switch
  // sit in the row below it, so the strip never shares a row with them.
  await clearUnread();
  await page.waitForSelector('#usage-strip .usage-seg');
  const ids = await page.locator('#usage-strip .usage-seg').evaluateAll((els) => els.map((e) => e.dataset.provider));
  // The default providers (ui.usageProviders) that have a segment here. ElevenLabs is in the default list too, but the mock has
  // no ElevenLabs key file, so the backend sends no ElevenLabs segment and the strip skips it.
  // Codex first, then Gemini and the other providers in order, and each local GPU is its own item (data-gpu). Items that do not fit stay in the DOM, hidden.
  assert.deepEqual(ids, ['codex', 'gemini', 'openrouter', 'runpod', 'local', 'local']);
  assert.deepEqual(await page.locator('#usage-strip .usage-seg[data-provider="local"]').evaluateAll((els) => els.map((e) => e.dataset.gpu)), ['0', '1']);
  assert.equal(await page.locator('#topbar #usage-strip').count(), 1, 'the strip is inside the top bar');
  const bar = await page.locator('#topbar').boundingBox();
  const box = await page.locator('#usage-strip').boundingBox();
  assert.ok(bar.y < 1, 'the top bar is at the top: ' + JSON.stringify(bar));
  assert.ok(box.y >= bar.y - 0.5 && box.y + box.height <= bar.y + bar.height + 0.5, 'the strip is inside the bar: ' + JSON.stringify([bar, box]));
  assert.ok(box.height > 20 && box.height <= bar.height, `strip height ${box.height} inside the bar of ${bar.height}`);
  // Centred: the strip's middle is the window's middle (the top row is the chat column's width at most, so the strip is centred on it).
  const windowWidth = await page.evaluate(() => window.innerWidth);
  assert.ok(Math.abs(bar.width - windowWidth) < 2, `the bar spans the window: ${bar.width} vs ${windowWidth}`);
  assert.ok(Math.abs((box.x + box.width / 2) - windowWidth / 2) <= 2, `the strip is centred on the window: strip ${box.x}-${box.x + box.width}, window ${windowWidth}`);
  const brand = await page.locator('#topbar .desk-brand').boundingBox();
  const menu = await page.locator('#btn-menu').boundingBox();
  const left = await page.locator('.top-left').boundingBox();
  // The strip is in the top row: the menu, the wordmark, the pills and the switch all sit below its bottom edge, so nothing overlaps it.
  assert.ok(box.y + box.height <= menu.y + 1, `the strip is above the menu row: strip bottom ${box.y + box.height} vs menu ${menu.y}`);
  assert.ok(box.y + box.height <= left.y + 1, `the strip is above the left group: strip bottom ${box.y + box.height} vs ${left.y}`);
  assert.ok(box.y + box.height <= brand.y + 1, `the strip is above the Desktop switch: strip bottom ${box.y + box.height} vs ${brand.y}`);
  // The switch cell ends on the chat column's right edge.
  const columnRight = (windowWidth + 760) / 2;
  assert.ok(Math.abs(brand.x + brand.width - columnRight) <= 2, `the Desktop switch ends on the column's right edge: ${brand.x + brand.width} vs ${columnRight}`);
  const appBox = await page.locator('#app').boundingBox();
  assert.ok(appBox.y >= bar.y + bar.height - 0.5, 'the app starts below the bar: ' + JSON.stringify(appBox));
  assert.equal(await stripOnTop(), true);
  // Every visible item fits on the strip: nothing scrolls sideways or gets cut off on the right, every visible item lies inside
  // the strip box, and the visible items share one row. The first item (Codex) is always among them.
  const fit = await usageFit();
  assert.ok(fit.sw <= fit.cw, 'strip scrolls sideways: ' + JSON.stringify(fit));
  assert.deepEqual(fit.outside, [], 'a visible item is cut off by the strip: ' + JSON.stringify(fit));
  assert.ok(fit.rowSpread <= 2, 'the visible items share one row: ' + JSON.stringify(fit));
  assert.equal(await usageSeg('codex').evaluate((e) => getComputedStyle(e).display !== 'none'), true, 'the first provider is never hidden');
  await shot('usage-desktop');
});

test('usage strip: the first provider (Codex) shows its 7d window as a percent only, and there is no Claude item', async () => {
  const text = await usageText('codex');
  assert.match(text, /Codex 92%/, 'the 7d window is the weekly percent: ' + text);
  assert.equal(await usageSeg('claude').count(), 0, 'Anvil has no Claude usage');
  // No 5h window, no reset time and no bar on the strip; they stay in the panel and the tooltip.
  assert.doesNotMatch(text, /5h/, 'no 5h segment on the strip: ' + text);
  assert.doesNotMatch(text, /7d/, 'no 7d label on the strip, only the percent: ' + text);
  assert.doesNotMatch(text, /↻/, 'no reset time on the strip: ' + text);
  assert.equal(await usageSeg('codex').locator('.usage-win.sev-critical').count(), 1, 'the 7d window is critical');
});

test('usage strip: RunPod is stale (dimmed, tagged) and keeps its numbers; OpenRouter and Local say their piece', async () => {
  const runpod = usageSeg('runpod');
  assert.ok((await runpod.getAttribute('class')).split(' ').includes('stale'), 'RunPod has the stale class');
  // RunPod is short on the strip ("RP $362"); its stale state is in the dimming and the tooltip.
  const rp = await usageText('runpod');
  assert.match(rp, /RP \$362/, 'RunPod balance on the strip: ' + rp);
  assert.match(await runpod.getAttribute('title'), /stale/, 'the RunPod tooltip says stale');
  assert.doesNotMatch(rp, /\$0\.00\/h/, 'the spend per hour is in the panel, not on the strip: ' + rp);
  assert.ok(Number(await runpod.evaluate((el) => getComputedStyle(el).opacity)) < 1, 'RunPod is dimmed');
  assert.match(await usageText('openrouter'), /OR 401/);
  assert.match(await usageSeg('openrouter').getAttribute('title'), /key rejected \(HTTP 401\)/);
  assert.equal(await usageSeg('openrouter').locator('.usage-err').count(), 1, 'the OpenRouter error is in the error colour');
  // Each GPU is its own item: core and memory percents on the strip, the words in the tooltip.
  const gpu0 = page.locator('#usage-strip .usage-seg[data-gpu="0"]');
  const gpu1 = page.locator('#usage-strip .usage-seg[data-gpu="1"]');
  assert.equal(await gpu0.textContent(), 'G0 99/63%', 'GPU0 core and memory on the strip');
  assert.equal(await gpu1.textContent(), 'G1 33/9%', 'GPU1 core and memory on the strip');
  assert.match(await gpu0.getAttribute('title'), /GPU0 Core 99% \| VRAM 63%/, 'GPU0 words in the tooltip');
  assert.match(await gpu1.getAttribute('title'), /GPU1 Core 33% \| VRAM 9%/, 'GPU1 words in the tooltip');
  assert.doesNotMatch(await gpu0.textContent(), /Local/, 'no Local name on the GPU item');
});

test('usage strip: a provider unticked in Settings > Interface leaves the strip after Save', async () => {
  await openDrawer();
  await page.click('#btn-settings');
  await page.waitForSelector('.modal.wide');
  // The switch rows sit in the Usage strip field; clicking the row unticks its box.
  const row = (name) => page.locator('.modal .field', { hasText: 'Usage strip shows' }).locator('label.switch-row', { hasText: name });
  assert.equal(await row('Codex').locator('input').isChecked(), true, 'Codex is ticked by default');
  assert.equal(await row('Claude').count(), 0, 'no Claude switch');
  assert.equal(await row('ElevenLabs').count(), 0, 'no ElevenLabs switch without its key');
  assert.equal(await row('RunPod').locator('input').isChecked(), true, 'RunPod is ticked by default');
  await row('RunPod').click();
  await page.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
  await page.waitForSelector('.modal', { state: 'detached' });
  const put = await until(() => mock.seen.settingsPuts.at(-1), 'settings PUT');
  // Saved in the Settings order. ElevenLabs is not listed, so it keeps its default (ticked).
  assert.deepEqual(put.ui.usageProviders, ['codex', 'gemini', 'openrouter', 'local', 'elevenlabs']);
  await until(() => usageSeg('runpod').count().then((n) => n === 0), 'RunPod off the strip after Save');
  const ids = await page.locator('#usage-strip .usage-seg').evaluateAll((els) => els.map((e) => e.dataset.provider));
  assert.deepEqual(ids, ['codex', 'gemini', 'openrouter', 'local', 'local'], 'the strip keeps the saved order (each GPU is an item)');
  await shot('usage-strip-unticked');
  // Back to the defaults for the tests after this one.
  mock.setSettings({ ui: { usageProviders: ['codex', 'gemini', 'openrouter', 'runpod', 'local', 'elevenlabs'] } });
  await until(() => usageSeg('runpod').count().then((n) => n === 1), 'RunPod on the strip again');
});

test('usage strip stays visible when Settings opens and when the tabs change', async () => {
  await openDrawer();
  await page.click('#btn-settings');
  await page.waitForSelector('.modal.wide');
  assert.equal(await page.locator('#usage-strip').isVisible(), true, 'strip visible with Settings open');
  assert.equal(await stripOnTop(), true, 'strip above the Settings backdrop');
  await page.locator('.modal .modal-actions button', { hasText: 'Cancel' }).click();
  await page.waitForSelector('.modal', { state: 'detached' });
  await openDrawer();
  await page.locator('#agent-list .agent-card', { hasText: 'anvil-1' }).click();
  await page.waitForSelector('.tab.active .tab-name:text("anvil-1")');
  assert.equal(await stripOnTop(), true, 'strip visible on an agent tab');
  await page.locator('#tab-pm').click();
  await page.waitForSelector('#tab-pm.active');
  assert.equal(await stripOnTop(), true, 'strip visible on the PM tab');
  await page.locator('.tab:not(#tab-pm) .tab-x').first().click();
});

test('usage strip: a click opens the full panel, Refresh now asks the backend, Escape and a click outside close it', async () => {
  const panel = page.locator('#usage-detail');
  assert.equal(await panel.isVisible(), false);
  await page.locator('#usage-strip').click();
  await panel.waitFor({ state: 'visible' });
  const body = await panel.textContent();
  for (const name of ['Codex', 'Gemini', 'OpenRouter', 'RunPod', 'Local']) assert.ok(body.includes(name), name + ' in the panel');
  assert.match(body, /12k tokens · 8 turns/, 'Gemini 5h usage in the panel');
  assert.match(body, /184k tokens · 64 turns/, 'Gemini 7d usage in the panel');
  assert.match(body, /Neon/, 'Gemini Neon family in the panel');
  assert.match(body, /Carbon/, 'Gemini Carbon family in the panel');
  assert.match(body, /resets [^\n]*\d\d:\d\d/, 'windows show their absolute reset time');
  assert.match(body, /Last good data/, 'the stale provider says when its data was good');
  assert.match(body, /Error: key rejected \(HTTP 401\)/);
  assert.match(body, /Servers 0 of 4 up/);
  assert.match(body, /updated /);
  await shot('usage-detail');
  const before = mock.seen.usageRefreshes;
  await panel.locator('button', { hasText: 'Refresh now' }).click();
  await until(() => mock.seen.usageRefreshes === before + 1, 'Refresh now reached the mock', 5000);
  assert.equal(await panel.isVisible(), true, 'the panel stays open after Refresh now');
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden' });
  await page.locator('#usage-strip').click();
  await panel.waitFor({ state: 'visible' });
  await page.mouse.click(1000, 700);
  await panel.waitFor({ state: 'hidden' });
});

test('usage strip: a usage message from the backend redraws the strip', async () => {
  const original = structuredClone(mock.state.usage);
  const next = structuredClone(original);
  const week = next.providers[0].windows.find((w) => w.label === '7d');
  week.percent = 42;
  mock.setUsage(next);
  await until(async () => (await usageText('codex')).includes('Codex 42%'), 'strip redrawn from a usage message');
  // With no provider the strip takes no room: a desktop bar is the menu row and the hairline, 45 px, and no empty band.
  mock.setUsage({ ...structuredClone(original), providers: [] });
  await until(() => page.locator('#usage-strip .usage-seg').count().then((n) => n === 0), 'strip emptied');
  assert.equal(await page.locator('#usage-strip').isVisible(), false, 'an empty strip is not drawn');
  if (await page.evaluate(() => window.innerWidth >= 821)) assert.equal(Math.round((await page.locator('#topbar').boundingBox()).height), 45, 'no empty row above the menu');
  mock.setUsage(original);
  await until(async () => (await usageText('codex')).includes('Codex 92%'), 'strip back to the first numbers');
  if (await page.evaluate(() => window.innerWidth >= 821)) assert.equal(Math.round((await page.locator('#topbar').boundingBox()).height), 71, 'the top row is back with content');
});

test('usage strip: Gemini shows rolling 5h usage, Neon/Carbon tooltip breakdown, and explicit 429 reset countdown', async () => {
  const gem = usageSeg('gemini');
  assert.match(await usageText('gemini'), /Gemini 12k\/5h/, 'Gemini compact 5h usage right next to Codex');
  const tip = await gem.getAttribute('title');
  assert.match(tip, /5h: 12k tokens · 8 turns/, 'tooltip shows 5h tokens and turns');
  assert.match(tip, /7d: 184k tokens · 64 turns/, 'tooltip shows 7d tokens and turns');
  assert.match(tip, /Neon: 5h 8k \(4t\) · 7d 120k \(32t\)/, 'tooltip shows Neon breakdown');
  assert.match(tip, /Carbon: 5h 4\.5k \(4t\) · 7d 64k \(32t\)/, 'tooltip shows Carbon breakdown');

  // Simulate a 429 quota hit on Neon: strip switches to critical countdown, tooltip & panel show the reset time.
  const original = structuredClone(mock.state.usage);
  const limited = structuredClone(original);
  const gProv = limited.providers.find((p) => p.id === 'gemini');
  const resetIso = new Date(Date.now() + (2 * 60 + 15) * 60000).toISOString();
  gProv.agy.resetsAt = resetIso;
  gProv.agy.quotaFamily = 'Neon';
  gProv.agy.quotaReason = 'Quota exceeded (429)';
  gProv.agy.families[0].resetsAt = resetIso;
  mock.setUsage(limited);

  await until(async () => /Gemini 429 2h1[45]m/.test(await usageText('gemini')), 'Gemini shows 429 countdown on strip');
  assert.equal(await gem.locator('.usage-win.sev-critical').count(), 1, '429 countdown uses critical styling');
  assert.match(await gem.getAttribute('title'), /Quota reset \(Neon\): in 2h1[45]m/, 'tooltip shows active quota reset');

  await page.locator('#usage-strip').click();
  const panel = page.locator('#usage-detail');
  await panel.waitFor({ state: 'visible' });
  const gemDetail = await panel.locator('.usage-prov[data-provider="gemini"]').textContent();
  assert.match(gemDetail, /429 limit/, 'detail panel shows 429 limit badge');
  assert.match(gemDetail, /Quota reset \(Neon\): in 2h1[45]m/, 'detail panel shows explicit reset countdown');
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden' });

  mock.setUsage(original);
  await until(async () => (await usageText('gemini')).includes('Gemini 12k/5h'), 'Gemini restored after test');
});

// ---- unread replies --------------------------------------------------------------------------
// The server keeps the unread list. These tests read it, clear it or flag a reply through the same routes the page uses,
// and make the page think the window has focus or not (under xvfb the real focus is not reliable).
const api = (method, p, body) => fetch(mock.url + p, {
  method, headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json() }));
const setFocus = (on) => page.evaluate((on) => { if (on === null) delete document.hasFocus; else document.hasFocus = () => on; }, on);
const scrollChatToEnd = () => page.evaluate(() => { const s = document.getElementById('pm-scroll'); s.scrollTop = s.scrollHeight; });
const pmRow = (id) => page.locator(`#pm-scroll .row[data-id="${id}"]`);
const rowHasClass = (id, cls) => pmRow(id).evaluate((n, c) => n.classList.contains(c), cls).catch(() => false);
// True when the row is wholly inside the chat's visible part.
const rowInView = (id) => page.evaluate((id) => {
  const row = document.querySelector(`#pm-scroll .row[data-id="${id}"]`);
  if (!row) return false;
  const sc = document.getElementById('pm-scroll').getBoundingClientRect();
  const r = row.getBoundingClientRect();
  return r.top >= sc.top && r.bottom <= sc.bottom;
}, id);
const unreadIds = () => mock.state.unread.items.map((i) => i.id);
// The group a routine row is in.
const foldWith = (id) => page.locator('.fold', { has: page.locator(`.row[data-id="${id}"]`) });
// Waits until the PM has finished its reply (a late echo would add an unread one mid-test), then clears the list.
const clearUnread = async () => {
  await until(() => mock.state.pm.status === 'idle', 'the PM is idle');
  await api('POST', '/api/pm/unread/read-all');
};
// Fills the chat with replies, so anything at the top is out of sight once the chat is at the bottom.
const fillChat = (n) => { let last = null; for (let i = 1; i <= n; i++) last = mock.pmEntry(`Reply number ${i}, to fill the chat.`); return last; };

test('unread: a PM reply Morgan has not seen gets an Unread line and a tick; the tick clears it and the top bar count drops', async () => {
  await clearUnread();
  await setFocus(false);
  const a = mock.pmEntry('First plain reply.');
  const b = mock.pmEntry('Second plain reply.');
  await until(() => page.locator('#unread-pill').isVisible(), 'the unread pill shows');
  assert.equal(await page.locator('#unread-count').innerText(), '2');
  assert.equal(await rowHasClass(a.id, 'unread'), true, 'the first reply is unread');
  assert.equal(await pmRow(a.id).locator('.bubble-meta > .unread-mark').isVisible(), true, 'the Unread marker shows in the time line');
  assert.equal(await pmRow(a.id).locator('.unread-label').innerText(), 'Unread');
  assert.equal(await pmRow(a.id).locator('.unread-tick').getAttribute('aria-label'), 'Mark read');
  await pmRow(a.id).locator('.unread-tick').click();
  await until(async () => !(await rowHasClass(a.id, 'unread')), 'the first reply read');
  assert.equal(await pmRow(a.id).locator('.unread-mark').isVisible(), false, 'the marker goes with the read');
  assert.doesNotMatch(await pmRow(a.id).locator('.bubble-meta').innerText(), /Unread/, 'the time line is back to the time');
  assert.equal(await page.locator('#unread-count').innerText(), '1');
  assert.deepEqual(unreadIds(), [b.id], 'the server holds the same list');
  assert.equal(await rowHasClass(b.id, 'unread'), true, 'the second reply is still unread');
  // the owner's own message reads every plain reply. The PM's answer to it is a new plain reply, so that one is unread.
  await page.fill('#pm-input', 'ok, thanks');
  await page.press('#pm-input', 'Enter');
  await until(() => !unreadIds().includes(b.id), 'Morgan replying clears the plain replies');
  await page.locator('.bubble.pm', { hasText: 'echo: ok, thanks' }).waitFor();
  await until(() => page.locator('#pm-status.p-idle').count(), 'PM back to idle');
  assert.equal(unreadIds().length, 1, 'only the answer is unread');
  assert.equal(await page.locator('#unread-count').innerText(), '1');
  await setFocus(null);
});

test('unread: the list\'s first line jumps to the oldest unread reply, brings it to the middle of the chat and flashes it; a jump does not read it', async () => {
  await clearUnread();
  await setFocus(false);
  const first = mock.pmEntry('The oldest unread reply, far up the chat.');
  const last = fillChat(30);
  // The last reply has to be drawn before the chat can be taken to its end.
  await until(() => rowHasClass(last.id, 'unread'), 'the last reply is drawn');
  await scrollChatToEnd();
  await until(() => rowInView(last.id), 'the chat is at its end');
  await until(() => page.locator('#unread-count').innerText().then((t) => t === '31'), 'thirty-one unread');
  assert.equal(await page.locator('#unread-pill').getAttribute('title'), 'Unread messages', 'the pill says what it shows');
  assert.equal(await rowInView(first.id), false, 'the oldest unread reply is out of sight');
  // The pill opens the list (oldest first); its first line is the oldest reply.
  await page.locator('#unread-pill').click();
  await page.locator('#unread-menu').waitFor();
  assert.equal(await page.locator('#unread-menu .unread-row').first().getAttribute('data-id'), first.id, 'the oldest reply is the first line');
  await page.locator('#unread-menu .unread-row').first().click();
  await until(() => rowHasClass(first.id, 'flash'), 'the row flashes');
  await until(() => rowInView(first.id), 'the oldest unread reply is on screen');
  const mid = await page.evaluate((id) => {
    const r = document.querySelector(`#pm-scroll .row[data-id="${id}"]`).getBoundingClientRect();
    const sc = document.getElementById('pm-scroll').getBoundingClientRect();
    return { rowMid: r.top + r.height / 2, chatMid: sc.top + sc.height / 2 };
  }, first.id);
  await until(async () => {
    const m = await page.evaluate((id) => {
      const r = document.querySelector(`#pm-scroll .row[data-id="${id}"]`).getBoundingClientRect();
      const sc = document.getElementById('pm-scroll').getBoundingClientRect();
      return Math.abs(r.top + r.height / 2 - (sc.top + sc.height / 2));
    }, first.id);
    return m < 60;
  }, 'the row is centred in the chat ' + JSON.stringify(mid));
  assert.equal(await rowHasClass(first.id, 'unread'), true, 'looking at it does not read it: a tick does');
  await setFocus(null);
});

test('unread: a reply flagged for Morgan is amber and sticky; the Needs you pill jumps to it; Mark all read clears every marker', async () => {
  await clearUnread();
  await setFocus(false);
  fillChat(12);
  const flag = await api('POST', '/api/pm/attention', { summary: 'Approve the production deploy' });
  assert.equal(flag.status, 200, JSON.stringify(flag.body));
  await until(() => page.locator('#attention-pill').isVisible(), 'the Needs you pill shows');
  assert.equal(await page.locator('#attention-count').innerText(), '1');
  assert.equal(await page.locator('#attention-word').innerText(), 'needs you');
  const item = mock.state.unread.items.find((i) => i.attention);
  assert.equal(item.sticky, true, 'an attention reply is sticky');
  assert.deepEqual(item.reasons, ['attention']);
  await until(() => rowHasClass(item.id, 'attention'), 'the flagged row is marked');
  assert.equal(await pmRow(item.id).locator('.unread-label').innerText(), 'Needs you: Approve the production deploy');
  const rule = await pmRow(item.id).evaluate((n) => getComputedStyle(n, '::before').backgroundColor);
  assert.equal(rule, 'rgb(232, 147, 15)', 'an amber rule runs down the row');
  // Back at the top of the chat the flagged reply is out of sight; the pill brings it back.
  await page.evaluate(() => { document.getElementById('pm-scroll').scrollTop = 0; });
  await until(async () => !(await rowInView(item.id)), 'the flagged reply is out of sight');
  await page.locator('#attention-pill').click();
  await until(() => rowInView(item.id), 'the flagged reply is on screen');
  await shot('unread-desktop');
  // Mark all read clears the flag, the plain replies and both pills.
  await page.locator('#unread-allread').click();
  await until(() => page.locator('#unread-pill').isHidden(), 'the unread pill goes');
  assert.equal(await page.locator('#attention-pill').isVisible(), false, 'the Needs you pill goes');
  assert.equal(await page.locator('#unread-allread').isVisible(), false, 'Mark all read goes');
  assert.equal(await page.locator('#unread-allread').getAttribute('aria-label'), 'Mark all read', 'Mark all read is named, and is only a tick');
  assert.deepEqual(unreadIds(), [], 'the server list is empty');
  assert.equal(await page.locator('.row.unread').count(), 0, 'no row is marked');
  await setFocus(null);
});

test('unread: a reply on screen with the window focused is read after a second, question replies, quiet ones too; one out of view stays unread until scrolled into view', async () => {
  await clearUnread();
  await setFocus(false);
  await scrollChatToEnd();
  const plain = mock.pmEntry('A plain reply Morgan will see.');
  const quiet = mock.pmEntry('A quiet question, kept for later?', { quiet: true });
  const question = mock.pmEntry('Shall I go ahead with the build?');
  await until(() => rowHasClass(plain.id, 'unread'), 'the plain reply is marked');
  await until(() => rowHasClass(quiet.id, 'unread-sticky'), 'the quiet question is marked');
  await until(() => rowHasClass(question.id, 'unread'), 'the question is marked');
  // Everything is on screen, but the window has no focus: nothing is read.
  await sleep(1500);
  assert.equal(await rowHasClass(plain.id, 'unread'), true, 'without focus the plain reply stays unread');
  // Focus: the replies on screen are read after a second, quiet and question ones included.
  await setFocus(true);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await until(async () => !(await rowHasClass(plain.id, 'unread')), 'the plain reply read on screen with focus');
  await until(async () => !(await rowHasClass(quiet.id, 'unread')), 'the quiet question read on screen with focus');
  // The question may be under the end of the screen: it is brought on screen.
  await scrollChatToEnd();
  await until(async () => !(await rowHasClass(question.id, 'unread')), 'the question read on screen with focus');
  assert.deepEqual(unreadIds(), [], 'the server list is empty');

  // Out of view: the chat is scrolled to the top, so a new reply at the bottom is not on screen. It stays unread, even with focus.
  // The chat needs more replies than fit on screen, or scrolling to the top shows the bottom too.
  fillChat(30);
  await until(() => page.locator('#pm-scroll .row').count().then((n) => n > 20), 'the chat is long enough to scroll');
  // The chat is scrolled to the top first, once its own scroll to the newest reply has landed (1.5 s at most), so the reply
  // arrives out of view. (Arriving on screen first, it would be read after a second, and a slow run could not scroll away in time.)
  await sleep(1700);
  await page.evaluate(() => { document.getElementById('pm-scroll').scrollTop = 0; });
  await until(() => page.evaluate(() => document.getElementById('pm-scroll').scrollTop === 0), 'the chat is at the top');
  await sleep(300);
  const far = mock.pmEntry('A reply the chat has scrolled past.');
  await until(() => rowHasClass(far.id, 'unread'), 'the reply out of view is marked');
  assert.equal(await page.evaluate(() => document.getElementById('pm-scroll').scrollTop), 0, 'a new reply does not pull the chat down while it is scrolled up');
  await until(async () => !(await rowInView(far.id)), 'the reply is out of view');
  await sleep(1500);
  assert.equal(await rowHasClass(far.id, 'unread'), true, 'out of view it stays unread, even with the window focused');
  // Scrolling it into view while focused clears it.
  await scrollChatToEnd();
  await until(async () => !(await rowHasClass(far.id, 'unread')), 'scrolled into view, it is read');

  // A reply that needs the owner is not cleared by being seen: only its tick clears it.
  // The needs_attention route adds its own PM reply, so that reply is the one that needs the owner.
  await api('POST', '/api/pm/attention', { summary: 'Approve the release' });
  const item = mock.state.unread.items.find((i) => i.attention);
  assert.ok(item, 'a reply that needs Morgan is on the list');
  await until(() => rowHasClass(item.id, 'attention'), 'the flagged row is marked');
  await sleep(1500);
  assert.equal(await rowHasClass(item.id, 'unread'), true, 'a reply that needs Morgan stays unread on screen');
  await pmRow(item.id).locator('.unread-tick').click();
  await until(async () => !(await rowHasClass(item.id, 'unread')), 'the tick clears the reply that needs Morgan');
  await setFocus(null);
});

test('unread list: the pill opens every unread reply, oldest first, with its time and preview; a line jumps to it; Mark all read is at the foot', async () => {
  await clearUnread();
  await setFocus(false);
  await scrollChatToEnd();
  const first = mock.pmEntry('First unread: the build passed.');
  const quiet = mock.pmEntry('Second unread: a quiet question?', { quiet: true });
  const last = mock.pmEntry('Third unread: shall I deploy?');
  await until(() => page.locator('#unread-count').innerText().then((t) => t === '3'), 'three unread');
  await page.locator('#unread-pill').click();
  await page.locator('#unread-menu').waitFor();
  assert.deepEqual(await page.locator('#unread-menu .unread-row').evaluateAll((els) => els.map((e) => e.dataset.id)), [first.id, quiet.id, last.id], 'oldest first');
  const firstRow = page.locator(`#unread-menu .unread-row[data-id="${first.id}"]`);
  assert.match(await firstRow.locator('.pins-who').innerText(), /\S/, 'each line has a time');
  assert.match(await firstRow.locator('.pins-preview').innerText(), /First unread: the build passed\./, 'each line has a preview');
  assert.equal(await page.locator('#unread-menu .pins-foot button').innerText(), 'Mark all read', 'Mark all read is at the foot');
  assert.equal(await page.evaluate(() => document.querySelector('#unread-menu').lastElementChild.classList.contains('pins-foot')), true);
  // A line jumps to its reply and closes the list. The reply stays unread until it is seen with the window focused.
  await page.locator(`#unread-menu .unread-row[data-id="${quiet.id}"]`).click();
  await until(() => page.locator('#unread-menu').isHidden(), 'the list closes after a jump');
  await until(() => rowInView(quiet.id), 'the chat moved to the reply');
  await sleep(1500);
  assert.equal(await rowHasClass(quiet.id, 'unread'), true, 'out of focus the jumped-to reply stays unread');
  // Mark all read at the foot clears every reply and the pill goes.
  await page.locator('#unread-pill').click();
  await page.locator('#unread-menu').waitFor();
  await page.locator('#unread-menu .pins-foot button').click();
  await until(() => page.locator('#unread-pill').isHidden(), 'Mark all read clears the list');
  assert.equal(await page.locator('#unread-menu').isVisible(), false, 'the list closes with nothing left');
  assert.deepEqual(unreadIds(), [], 'the server list is empty');
  await setFocus(null);
});

test('unread list: on desktop, hovering the unread pill opens the list; moving the mouse away closes it', async () => {
  await clearUnread();
  await setFocus(false);
  mock.pmEntry('A reply to hover over.');
  await until(() => page.locator('#unread-pill').isVisible(), 'the unread pill shows');
  await page.locator('#unread-pill').hover();
  await page.locator('#unread-menu').waitFor();
  assert.equal(await page.locator('#unread-menu .unread-row').count(), 1, 'the hover shows the list');
  await page.mouse.move(4, 600);
  await until(() => page.locator('#unread-menu').isHidden(), 'moving away closes the hover list');
  await clearUnread();
  await setFocus(null);
});

// ---- pins ------------------------------------------------------------------------------------
// A pin is the pin in a message's time line; the Pinned pill counts the pins and its popover lists them. The server keeps the
// list. These tests read it and clear it through the same routes the page uses.
const clearPins = async () => {
  for (const i of mock.state.pins.items) await api('DELETE', '/api/pm/pins/' + i.id);
};
const pinIds = () => mock.state.pins.items.map((i) => i.id);
const pinCount = () => page.locator('#pins-count').innerText();
const popoverRows = () => page.locator('#pins-menu .pins-row').evaluateAll((els) => els.map((e) => e.dataset.id));
const popoverOpen = () => page.locator('#pins-menu').isVisible();
const popoverRow = (id) => page.locator(`#pins-menu .pins-row[data-id="${id}"]`);
const pinBtn = (id) => pmRow(id).locator('.pin-btn');
// Clicks a message's pin once the chat stands still with the row in view. A new message makes the chat glide down to it, and a click
// sent during the glide lands where the pin was a moment before.
async function clickPin(id) {
  await until(() => pmRow(id).evaluate(async (row) => {
    const sc = document.getElementById('pm-scroll');
    const top = row.getBoundingClientRect().top;
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      if (row.getBoundingClientRect().top !== top) return false;
    }
    const at = row.getBoundingClientRect(), box = sc.getBoundingClientRect();
    return at.top >= box.top && at.bottom <= box.bottom;
  }), 'the chat stands still with the message in view');
  await pinBtn(id).click();
}

test('pins: the pin in a time line pins a reply or a picture from Morgan; the Pinned pill counts them; the popover lists the newest pin first', async () => {
  await clearUnread();
  await clearPins();
  assert.equal(await page.locator('#pins-pill').isVisible(), false, 'no Pinned pill with no pins');
  const reply = mock.pmEntry('A reply worth keeping: the install steps are in the next line.');
  await clickPin(reply.id);
  await until(() => pinCount().then((t) => t === '1'), 'one pin counted');
  assert.equal(await page.locator('#pins-pill').isVisible(), true, 'the Pinned pill shows');
  assert.equal(await pinBtn(reply.id).getAttribute('aria-pressed'), 'true');
  assert.equal(await pinBtn(reply.id).getAttribute('aria-label'), 'Unpin', 'a pinned message offers Unpin');
  assert.equal(await pinBtn(reply.id).locator('.ico').count(), 1, 'a pinned message keeps its pin');
  assert.deepEqual(pinIds(), [reply.id], 'the server holds the pin');
  // the owner's own message with a picture is pinned the same way.
  const up = await api('POST', '/api/pm/images', { type: 'image/png', data: await pngBase64(40, 30), name: 'shot.png' });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const owner = mock.ownerEntry('Here is the screenshot I mean.', { images: [{ id: up.body.id, type: 'image/png' }] });
  await pmRow(owner.id).locator('.bubble-pic').waitFor();
  await clickPin(owner.id);
  await until(() => pinCount().then((t) => t === '2'), 'two pins counted');
  assert.deepEqual(pinIds(), [owner.id, reply.id], 'Morgan\'s message is the newest pin');
  // The popover: newest first, with who wrote it and the one-line preview.
  await page.locator('#pins-pill').click();
  await page.locator('#pins-menu').waitFor();
  assert.deepEqual(await popoverRows(), [owner.id, reply.id], 'the newest pin is first');
  assert.equal(await page.locator('#pins-pill').getAttribute('aria-expanded'), 'true');
  assert.match(await popoverRow(owner.id).innerText(), /Morgan ·[\s\S]*Here is the screenshot I mean\./, 'the row says who and shows the preview');
  // Escape closes it and hands the focus back to the pill.
  await page.keyboard.press('Escape');
  await until(() => popoverOpen().then((v) => !v), 'Escape closes the popover');
  assert.equal(await page.locator('#pins-pill').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'pins-pill', 'the focus goes back to the pill');
});

test('pins: a pin the PM makes has its summary in bold in the popover; its reply is a normal PM bubble', async () => {
  await clearUnread();
  const flag = await api('POST', '/api/pm/pin', { summary: 'Install steps: npm install, then npm start' });
  assert.equal(flag.status, 200, JSON.stringify(flag.body));
  await until(() => pinCount().then((t) => t === '3'), 'three pins counted');
  const pmPin = mock.state.pins.items[0];
  assert.equal(pmPin.by, 'pm', 'the PM made this pin');
  assert.equal(await pmRow(pmPin.id).locator('.bubble.pm').count(), 1, 'the PM reply is a normal bubble');
  await page.locator('#pins-pill').click();
  await page.locator('#pins-menu').waitFor();
  const first = popoverRow(pmPin.id);
  assert.equal(await first.locator('.pins-summary').innerText(), 'Install steps: npm install, then npm start');
  assert.equal(await first.locator('.pins-summary').evaluate((e) => getComputedStyle(e).fontWeight), '700', 'the summary is bold');
  assert.match(await first.innerText(), /PM ·/, 'the row says the PM wrote it');
  await page.keyboard.press('Escape');
  await until(() => popoverOpen().then((v) => !v), 'the popover closes');
});

test('pins: Jump closes the popover, moves the chat to the pinned reply and flashes it; Unpin works from the popover and from the bubble', async () => {
  const reply = mock.state.pins.items.find((i) => i.role === 'pm' && !i.summary);
  const owner = mock.state.pins.items.find((i) => i.role === 'owner');
  const pmPin = mock.state.pins.items.find((i) => i.by === 'pm');
  // Far enough up the chat that Jump has to move it.
  const last = fillChat(30);
  await until(() => rowHasClass(last.id, 'unread'), 'the last reply is drawn');
  await scrollChatToEnd();
  await until(() => rowInView(last.id), 'the chat is at its end');
  assert.equal(await rowInView(reply.id), false, 'the pinned reply is out of sight');
  await page.locator('#pins-pill').click();
  await popoverRow(reply.id).locator('.pins-btn', { hasText: 'Jump' }).click();
  await until(() => rowHasClass(reply.id, 'flash'), 'the pinned reply flashes');
  await until(() => rowInView(reply.id), 'the pinned reply is on screen');
  assert.equal(await popoverOpen(), false, 'Jump closes the popover');
  const off = await page.evaluate((id) => {
    const r = document.querySelector(`#pm-scroll .row[data-id="${id}"]`).getBoundingClientRect();
    const sc = document.getElementById('pm-scroll').getBoundingClientRect();
    return Math.abs(r.top + r.height / 2 - (sc.top + sc.height / 2));
  }, reply.id);
  assert.ok(off < 60, 'the pinned reply is in the middle of the chat, ' + off + ' px off');
  // Unpin from the popover: the bubble's pin is empty again and the count drops.
  await page.locator('#pins-pill').click();
  await popoverRow(owner.id).locator('.pins-btn', { hasText: 'Unpin' }).click();
  await until(() => pinCount().then((t) => t === '2'), 'the popover unpin counted');
  assert.deepEqual(pinIds(), [pmPin.id, reply.id], 'the server dropped Morgan\'s pin');
  assert.deepEqual(await popoverRows(), [pmPin.id, reply.id], 'the popover drops the row');
  assert.equal(await pinBtn(owner.id).getAttribute('aria-pressed'), 'false', 'the bubble\'s pin is empty again');
  assert.equal(await pinBtn(owner.id).locator('.ico').count(), 1);
  // Unpin from the bubble: the popover closes with the click outside, and the count drops again.
  await clickPin(reply.id);
  await until(() => pinCount().then((t) => t === '1'), 'the bubble unpin counted');
  await until(() => popoverOpen().then((v) => !v), 'a click outside closes the popover');
  assert.equal(await pinBtn(reply.id).getAttribute('aria-pressed'), 'false');
  // The last pin goes from the popover, and the pill goes with it.
  await page.locator('#pins-pill').click();
  await popoverRow(pmPin.id).locator('.pins-btn', { hasText: 'Unpin' }).click();
  await until(() => page.locator('#pins-pill').isHidden(), 'the Pinned pill goes with the last pin');
  assert.equal(await popoverOpen(), false, 'the popover closes when there is nothing to show');
  assert.deepEqual(pinIds(), [], 'the server list is empty');
  assert.equal(await page.locator('#topbar').evaluate((e) => e.classList.contains('has-pins')), false, 'the bar is back to no pins');
});

// Jump to a message that is not on screen: from a doc tab, from the PM tab with the message not loaded, and a deleted one.
// A doc is made and opened from the drawer, the way the owner opens one; its chat sits beside the doc.
const pmTabSelected = () => page.locator('#tab-pm').getAttribute('aria-selected').then((v) => v === 'true');
async function openDocTab(title) {
  const doc = (await api('POST', '/api/docs', { title })).body;
  await openDrawer();
  await page.locator(`#doc-list .doc-card[data-doc="${doc.id}"]`).click();
  await until(() => page.locator(`.doc-view[data-doc="${doc.id}"] aside.doc-chat`).isVisible(), 'the doc has its chat beside it');
  await closeDrawer();
  return doc;
}
const closeDocTab = (id) => page.locator(`#tabbar .tab[data-id="${id}"] .tab-x`).click();
// Adds replies to the transcript without a broadcast, so the page only has them after a reload (the window is the last 2000).
const addOlderHistory = (n) => {
  const ts = new Date().toISOString();
  for (let i = 1; i <= n; i++) mock.state.transcript.push({ id: 'history-' + crypto.randomBytes(4).toString('hex'), ts, role: 'pm', text: 'Later reply ' + i });
};

test('pins: Jump from a doc tab to a pinned reply that the doc chat hides switches to the PM tab, shows it and flashes it', async () => {
  await clearUnread();
  await clearPins();
  await setFocus(false);
  const reply = mock.pmEntry('A pinned reply that belongs to no doc, so the doc chat hides it.');
  await api('POST', '/api/pm/pins', { id: reply.id });
  const doc = await openDocTab('Pin jump from a doc');
  try {
    await until(() => rowHasClass(reply.id, 'scope-hidden'), 'the reply is hidden in the doc chat');
    await page.locator('#pins-pill').click();
    await popoverRow(reply.id).locator('.pins-btn', { hasText: 'Jump' }).click();
    await until(() => pmTabSelected(), 'the PM tab is selected');
    await until(() => rowHasClass(reply.id, 'flash'), 'the pinned reply flashes');
    await until(() => rowInView(reply.id), 'the pinned reply is on screen');
    assert.equal(await rowHasClass(reply.id, 'scope-hidden'), false, 'the PM tab shows the row');
    assert.equal(await popoverOpen(), false, 'Jump closes the popover');
  } finally {
    await closeDocTab(doc.id);
  }
  await clearPins();
  await setFocus(null);
});

test('pins: Jump to a pin older than the chat the page was sent loads it from the server, then shows and flashes it', async () => {
  await clearUnread();
  await clearPins();
  const old = mock.pmEntry('An old pinned reply, far back in the history.');
  await api('POST', '/api/pm/pins', { id: old.id });
  const keep = mock.state.transcript.length;
  // Two thousand newer entries push the pinned reply out of the window the page is sent.
  addOlderHistory(2100);
  await page.reload();
  await until(() => page.locator('#pm-scroll .row').count().then((n) => n > 0), 'the chat is drawn');
  assert.equal(await pmRow(old.id).count(), 0, 'the page was not sent the old reply');
  await setFocus(false);
  await page.locator('#pins-pill').click();
  await popoverRow(old.id).locator('.pins-btn', { hasText: 'Jump' }).click();
  await until(() => rowHasClass(old.id, 'flash'), 'the old reply loads and flashes');
  await until(() => rowInView(old.id), 'the old reply is on screen');
  assert.equal(await popoverOpen(), false, 'Jump closes the popover');
  assert.equal(await pmTabSelected(), true, 'the PM tab is shown');
  mock.state.transcript.splice(keep);
  await clearPins();
  await page.reload();
  await setFocus(null);
});

test('pins: Jump to a pinned reply that was deleted keeps the popover open with its text, and a toast says it is no longer in the chat history', async () => {
  await clearUnread();
  await clearPins();
  const gone = mock.pmEntry('A reply that gets deleted, but its pin stays.');
  await api('POST', '/api/pm/pins', { id: gone.id });
  const at = mock.state.transcript.findIndex((e) => e.id === gone.id);
  const [removed] = mock.state.transcript.splice(at, 1);
  await page.reload();
  await until(() => page.locator('#pins-pill').isVisible(), 'the Pinned pill is back');
  await page.locator('#pins-pill').click();
  await popoverRow(gone.id).locator('.pins-btn', { hasText: 'Jump' }).click();
  const text = "That message is no longer in the chat history, so it can't be shown here. Its text is kept in this list.";
  await page.locator('.toast', { hasText: text }).waitFor();
  assert.equal(await popoverOpen(), true, 'the popover stays open');
  assert.equal(await popoverRow(gone.id).locator('.pins-full').innerText(), 'A reply that gets deleted, but its pin stays.', 'the row is shown in full');
  await page.keyboard.press('Escape');
  // Put the message back, so the chat the next tests see is the same as before.
  mock.state.transcript.splice(at, 0, removed);
  await clearPins();
});

test('unread list: from a doc tab, a reply the doc chat hides opens in the PM tab and flashes', async () => {
  await clearUnread();
  await setFocus(false);
  const reply = mock.pmEntry('An unread reply that belongs to no doc.');
  const doc = await openDocTab('Unread jump from a doc');
  try {
    await until(() => rowHasClass(reply.id, 'scope-hidden'), 'the reply is hidden in the doc chat');
    await page.locator('#unread-pill').click();
    await page.locator(`#unread-menu .unread-row[data-id="${reply.id}"]`).click();
    await until(() => pmTabSelected(), 'the PM tab is selected');
    await until(() => rowHasClass(reply.id, 'flash'), 'the unread reply flashes');
    await until(() => rowInView(reply.id), 'the unread reply is on screen');
    assert.equal(await page.locator('#unread-menu').isVisible(), false, 'the list closes after the jump');
  } finally {
    await closeDocTab(doc.id);
  }
  await clearUnread();
  await setFocus(null);
});

test('unread list: the Needs you pill goes to the oldest flagged reply, even one the page was not sent, and loads it', async () => {
  await clearUnread();
  await clearPins();
  await setFocus(false);
  const keep = mock.state.transcript.length;
  const old = await api('POST', '/api/pm/attention', { summary: 'Approve the first deploy' });
  assert.equal(old.status, 200, JSON.stringify(old.body));
  const oldItem = mock.state.unread.items.find((i) => i.attention);
  addOlderHistory(2100);
  await page.reload();
  await setFocus(false);
  // A second flagged reply that the page has: the pill must still pick the older one.
  await api('POST', '/api/pm/attention', { summary: 'Approve the second deploy' });
  await until(() => page.locator('#attention-count').innerText().then((t) => t === '2'), 'two flagged replies');
  await until(() => pmRow(oldItem.id).count().then((n) => n === 0), 'the old flagged reply is not drawn');
  await page.locator('#attention-pill').click();
  await until(() => rowHasClass(oldItem.id, 'flash'), 'the oldest flagged reply flashes');
  await until(() => rowInView(oldItem.id), 'the oldest flagged reply is on screen');
  assert.equal(await pmTabSelected(), true, 'the PM tab is shown');
  mock.state.transcript.splice(keep);
  await clearUnread();
  await clearPins();
  await page.reload();
  await setFocus(null);
});

// ---- the Latest button: scrolled up, new replies show it with a count --------------------------------------------------
test('unread dots: a reply in a level-3 sub-page dots its doc tab, the path in the pages row and the PM tab; a sibling has none; Mark all read clears them', async () => {
  await clearUnread();
  await setFocus(false);
  const doc = await openDocTab('Unread dots tree');
  // Doc tree: the doc > Level two > (Level three, Sibling). Level three is the third level, the reply's sub-page.
  const l2 = (await api('POST', '/api/docs', { title: 'Dots level two', parent: doc.id })).body;
  const l3 = (await api('POST', '/api/docs', { title: 'Dots level three', parent: l2.id })).body;
  const sib = (await api('POST', '/api/docs', { title: 'Dots sibling', parent: l2.id })).body;
  const tabDot = page.locator(`#tabbar .tab[data-id="${doc.id}"] > .unread-tab-dot`);
  const pmDot = page.locator('#tab-pm > .unread-tab-dot');
  const pagesRow = page.locator('.doc-view:not(.hidden) .doc-pages');
  const chipDot = (id) => pagesRow.locator(`.doc-page-chip[data-page="${id}"] > .unread-page-dot`);
  const crumbDot = (id) => pagesRow.locator(`.doc-crumb[data-page="${id}"] > .unread-page-dot`);
  try {
    await until(() => pagesRow.locator(`.doc-page-chip[data-page="${l2.id}"]`).isVisible(), 'the pages row lists Level two');
    assert.equal(await pmDot.isVisible(), false, 'no PM dot with nothing unread');
    assert.equal(await tabDot.isVisible(), false, 'no doc tab dot with nothing unread');
    // The reply is from Level three. The mock's unread items have no docId, so it is set here the way server/unread.js sets it,
    // and one more reply is sent so the page gets the list with it.
    const reply = mock.pmEntry('A reply from the third level.');
    mock.state.unread.items.find((i) => i.id === reply.id).docId = l3.id;
    mock.pmEntry('A plain reply after it.');
    await until(() => tabDot.isVisible(), 'the doc tab has a dot');
    assert.equal(await pmDot.isVisible(), true, 'the PM tab has a dot');
    assert.equal(await crumbDot(doc.id).isVisible(), true, 'Main has a dot, the doc above the reply');
    assert.equal(await chipDot(l2.id).isVisible(), true, 'Level two has a dot, on the path');
    // Show Level two: its chips are Level three (dotted) and Sibling (not).
    await pagesRow.locator(`.doc-page-chip[data-page="${l2.id}"] .doc-page-name`).click();
    await until(() => chipDot(l3.id).isVisible(), 'Level three has a dot');
    assert.equal(await crumbDot(l2.id).isVisible(), true, 'the Level two step has a dot');
    assert.equal(await pagesRow.locator(`.doc-page-chip[data-page="${sib.id}"]`).count(), 1, 'the sibling chip is there');
    assert.equal(await chipDot(sib.id).count(), 0, 'the sibling has no dot');
    await shot('unread-dots-tree');
    await page.locator('#unread-allread').click();
    await until(() => tabDot.isHidden(), 'the doc tab dot goes');
    await until(() => chipDot(l3.id).count().then((n) => n === 0), 'the sub-page dot goes');
    assert.equal(await pmDot.isHidden(), true, 'the PM tab dot goes');
    assert.deepEqual(unreadIds(), [], 'the server list is empty');
  } finally {
    await closeDocTab(doc.id);
  }
  await clearUnread();
  await setFocus(null);
});

test('chat: scrolled up, a new reply shows the round Latest button with a count; the button goes to the newest reply and clears it', async () => {
  await clearUnread();
  fillChat(30);
  await until(() => page.locator('#pm-scroll .row').count().then((n) => n >= 30), 'the chat is filled');
  await scrollChatToEnd();
  const latest = page.locator('.jump-latest');
  const count = page.locator('.jump-count');
  const atBottom = () => page.evaluate(() => { const s = document.getElementById('pm-scroll'); return s.scrollHeight - s.scrollTop - s.clientHeight < 2; });
  const scrollTop = () => page.evaluate(() => document.getElementById('pm-scroll').scrollTop);
  const scrollToTop = () => page.evaluate(() => { document.getElementById('pm-scroll').scrollTop = 0; });
  await until(() => atBottom(), 'the chat is at the bottom');
  // The scroll event that updates the state comes a frame later, so the button is checked after it has had the chance to hide.
  await until(() => latest.isHidden(), 'no Latest button at the bottom');
  // Scrolled up to the top: the button shows, with no count yet.
  await scrollToTop();
  await until(() => latest.isVisible(), 'the Latest button shows when the chat is scrolled up');
  assert.equal(await count.isVisible(), false, 'no count before anything new');
  // Three new replies arrive while the chat is up: the chat stays where it is, and the badge says 3.
  const top = await scrollTop();
  mock.pmEntry('New reply one, while scrolled up.');
  mock.pmEntry('New reply two, while scrolled up.');
  mock.pmEntry('New reply three, while scrolled up.');
  await until(() => count.textContent().then((t) => t === '3'), 'the badge says 3');
  assert.equal(await count.isVisible(), true, 'the badge shows');
  assert.equal(await latest.getAttribute('aria-label'), 'Latest message, 3 new');
  assert.equal(await scrollTop(), top, 'the chat did not jump');
  await shot('latest-button-count');
  // The button scrolls to the newest reply, and the count goes with it.
  await latest.click();
  await until(() => atBottom(), 'the click brings the chat to the newest reply');
  await until(() => latest.isHidden(), 'the Latest button goes at the bottom');
  assert.equal(await count.isHidden(), true, 'the count is cleared');
  assert.equal(await latest.getAttribute('aria-label'), 'Latest message');
  // Past 99 the badge says 99+. The button is a real button, so the keyboard works it too.
  await scrollToTop();
  await until(() => latest.isVisible(), 'the button shows again');
  for (let i = 1; i <= 100; i++) mock.pmEntry('Bulk reply ' + i + '.');
  await until(() => count.textContent().then((t) => t === '99+'), 'the badge says 99+');
  await latest.focus();
  await page.keyboard.press('Enter');
  await until(() => atBottom(), 'Enter brings the chat to the newest reply');
  await until(() => latest.isHidden(), 'the Latest button goes after Enter');
  await clearUnread();
});

// A headed agent made on the mock backend, as the + Agent dialog would make it (a new one, so no other test's agent changes).
async function makeAgent(name) {
  const r = await fetch(`${mock.url}/api/agents`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${mock.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'anvil', name, mode: 'headed' }),
  });
  assert.equal(r.status, 200);
  return r.json();
}
// The names on the tab strip, the Project Manager tab included.
const tabNames = () => page.locator('#tabbar .tab .tab-name').allInnerTexts();
// Removes an agent on the mock backend (DELETE, as the Remove button does).
async function removeMockAgent(id) {
  await fetch(`${mock.url}/api/agents/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${mock.token}` } });
  await until(() => !mock.state.agents.some((a) => a.id === id), 'agent removed on the backend');
}

test('a stopped agent closes its tab: Stop in the terminal closes it here and drops it from the saved tabs', async () => {
  const made = await makeAgent('stopme-1');
  await openDrawer();
  await page.locator('#agent-list .agent-card', { hasText: 'stopme-1' }).click();
  await page.waitForSelector('.tab.active .tab-name:text("stopme-1")');
  await until(() => (mock.state.tabs || []).some((t) => t.kind === 'agent' && t.id === made.id), 'the open tab is saved');
  const others = (await tabNames()).filter((n) => n !== 'stopme-1');
  await page.locator('.term-view:not(.hidden) button', { hasText: 'Stop' }).click();
  await until(() => mock.state.agents.find((a) => a.id === made.id).status === 'stopped', 'agent stopped on the backend');
  await page.locator('.tab', { hasText: 'stopme-1' }).waitFor({ state: 'detached' });
  await until(() => !(mock.state.tabs || []).some((t) => t.id === made.id), 'the saved tabs lost the agent tab');
  assert.deepEqual((await tabNames()).filter((n) => n !== 'stopme-1'), others, 'the other tabs stay');
  await shot('stopped-agent-tab-closed');
  await removeMockAgent(made.id);
});

test('a tabs list without an agent closes its tab on this device; the other tabs stay', async () => {
  const made = await makeAgent('stopme-2');
  await openDrawer();
  await page.locator('#agent-list .agent-card', { hasText: 'stopme-2' }).click();
  await page.waitForSelector('.tab.active .tab-name:text("stopme-2")');
  await until(() => (mock.state.tabs || []).some((t) => t.id === made.id), 'the open tab is saved');
  const before = await tabNames();
  mock.setTabs((mock.state.tabs || []).filter((t) => t.id !== made.id));
  await page.locator('.tab', { hasText: 'stopme-2' }).waitFor({ state: 'detached' });
  assert.deepEqual(await tabNames(), before.filter((n) => n !== 'stopme-2'), 'the other tabs stay');
  await removeMockAgent(made.id);
});

// A reply taller than the chat is read once it fills the chat, and only a sliver of it at the bottom of the chat does not
// count. The window is set to its smallest (the app's minimum is 1000 x 650, so a phone width is not possible here; the
// chat is then about 430 px tall), and the reply is taller than 60% of that, so 60% of it is never on screen at once.
test('unread: a reply taller than the chat is read once it fills the chat; a sliver of it at the bottom is not', async () => {
  await clearUnread();
  // Replies above it, so the chat can scroll far enough to show only a sliver of the tall one.
  fillChat(12);
  await clearUnread();
  await setFocus(false);
  const [w0, h0] = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
  // Puts the reply's top at a share of the chat's height (0 is the top edge, 0.8 is 80% of the way down).
  const moveRowTo = (id, share) => page.evaluate(({ id, share }) => {
    const sc = document.getElementById('pm-scroll');
    const row = sc.querySelector(`.row[data-id="${id}"]`);
    const s = sc.getBoundingClientRect();
    sc.scrollTop += row.getBoundingClientRect().top - (s.top + share * s.height);
  }, { id, share });
  try {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1000, 650));
    await until(() => page.evaluate(() => window.innerWidth).then((n) => n === 1000), 'the window is at its smallest');
    const long = mock.pmEntry(Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} of a long reply, with enough words to wrap over several lines in the chat.`).join('\n\n'));
    await until(() => rowHasClass(long.id, 'unread'), 'the tall reply is marked unread');
    // The chat follows a new reply with a smooth scroll of up to 1.5 s. A jump made while it runs can be undone when it lands,
    // so the test moves the chat only after it has ended.
    await sleep(1700);
    await scrollChatToEnd();
    const sizes = await page.evaluate((id) => {
      const sc = document.getElementById('pm-scroll');
      return { rowH: sc.querySelector(`.row[data-id="${id}"]`).getBoundingClientRect().height, rootH: sc.getBoundingClientRect().height };
    }, long.id);
    // The ratio rule alone can never pass for this row: 60% of it is more than the whole chat.
    assert.ok(sizes.rowH > sizes.rootH / 0.6, `the reply is taller than the chat can show at 60%: ${JSON.stringify(sizes)}`);

    // Only the bottom fifth of the reply is on screen (a sliver, the top of the reply at 80% of the chat). With the window
    // focused it still stays unread.
    await moveRowTo(long.id, 0.8);
    await setFocus(true);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await sleep(2000);
    assert.equal(await rowHasClass(long.id, 'unread'), true, 'a sliver of the tall reply does not count');
    assert.ok(unreadIds().includes(long.id), 'the server still holds it');

    // Now the reply fills the chat from top to bottom. It is read within about 3 s, and the page tells the server with auto.
    // The page's requests go through the desktop bridge, so the test records the page's own calls to A.post (the auto-marks).
    await page.evaluate(() => {
      window.__autoMarks = [];
      const post = window.A.post;
      window.__restorePost = () => { window.A.post = post; };
      window.A.post = (p, b) => { if (p === '/api/pm/unread/read') window.__autoMarks.push(b); return post(p, b); };
    });
    await moveRowTo(long.id, 0);
    await until(async () => !(await rowHasClass(long.id, 'unread')), 'the tall reply read once it fills the chat', 3000);
    const marks = await page.evaluate(() => window.__autoMarks);
    assert.ok(marks.some((b) => b.auto === true && b.ids.includes(long.id)), 'the page sent the tall reply as an auto-mark: ' + JSON.stringify(marks));
    assert.equal(await pmRow(long.id).locator('.unread-mark').isVisible(), false, 'the Unread marker goes with the read');
    await until(() => !unreadIds().includes(long.id), 'the server dropped the tall reply', 3000);
    await shot('unread-tall-reply');
  } finally {
    await page.evaluate(() => { if (window.__restorePost) window.__restorePost(); });
    await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), [w0, h0]);
    await setFocus(null);
    await clearUnread();
  }
});

test('a menu in an agent tab: the bar lists its options with the highlighted one primary; a tap sends that option; Esc cancels the menu', async () => {
  const made = await makeAgent('choice-1');
  try {
    mock.setChoice('choice-1', {
      question: 'Do you want to proceed?',
      options: [
        { n: 1, label: 'Yes' },
        { n: 2, label: "Yes, and don't ask again for rm commands in /opt/x" },
        { n: 3, label: 'No, and tell Claude what to do differently (esc)' },
      ],
      selected: 1,
    });
    await openDrawer();
    await page.locator('#agent-list .agent-card', { hasText: 'choice-1' }).click();
    await page.waitForSelector('.tab.active .tab-name:text("choice-1")');
    const bar = page.locator('.term-view:not(.hidden) .choice-bar');
    await bar.waitFor({ state: 'visible', timeout: 6000 });
    assert.equal(await bar.locator('.choice-q').innerText(), 'Do you want to proceed?');
    assert.deepEqual(await bar.locator('.choice-opt').allInnerTexts(), ['Yes', "Yes, and don't ask again for rm commands in /opt/x", 'No, and tell Claude what to do differently (esc)']);
    assert.equal(await bar.locator('.choice-opt.primary').innerText(), 'Yes');
    await shot('choice-bar');
    // The third option goes to the backend with its label, and the menu is gone from the bar.
    await bar.locator('.choice-opt', { hasText: 'No, and tell Claude' }).click();
    await until(() => mock.seen.choicePicks.some((p) => p.id === made.id && p.n === 3 && p.label === 'No, and tell Claude what to do differently (esc)'), 'the pick reached the backend');
    await bar.waitFor({ state: 'hidden' });
    // Esc on a menu that is up again: cancelled on the backend, and the bar goes away.
    mock.setChoice('choice-1', { question: 'Do you want to proceed?', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }], selected: 2 });
    await bar.waitFor({ state: 'visible', timeout: 6000 });
    assert.equal(await bar.locator('.choice-opt.primary').innerText(), 'No');
    await bar.locator('.choice-esc').click();
    await until(() => mock.seen.choiceCancels.some((c) => c.id === made.id), 'Esc reached the backend');
    await bar.waitFor({ state: 'hidden' });
  } finally {
    mock.setChoice('choice-1', null);
    await removeMockAgent(made.id);
  }
});

// Day dividers: a red line with the day's name wherever a new day starts in the chat. The replies are stamped with the time
// they are given (the mock keeps it as their ts), so one from two days back, one from yesterday and one from today each
// show their own line. The lines are checked in the light and dark themes, and the page must not scroll sideways.
test('day dividers: a new day gets a red line with its name (Today, Yesterday, then the date); Today is the stronger line', async () => {
  await clearUnread();
  const now = new Date();
  const dayAt = (n) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - n, 12).toISOString();
  const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MO = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const dateName = (n) => { const t = new Date(now.getFullYear(), now.getMonth(), now.getDate() - n, 12); return `${WD[t.getDay()]}, ${MO[t.getMonth()]} ${t.getDate()}`; };
  // The line just above the chat row with this text: its label and whether it is today's.
  const above = (text) => page.evaluate((text) => {
    const row = [...document.querySelectorAll('#pm-scroll .row')].find((r) => r.textContent.includes(text));
    const div = row && row.previousElementSibling;
    if (!div || !div.classList.contains('day-divider')) return null;
    return { label: div.querySelector('.day-label').textContent, today: div.classList.contains('today') };
  }, text);
  mock.pmEntry('Divider check: two days back.', { ts: dayAt(2) });
  mock.pmEntry('Divider check: yesterday.', { ts: dayAt(1) });
  mock.pmEntry('Divider check: today.');
  await until(async () => (await above('Divider check: today.'))?.label === 'Today', 'today has its line');
  assert.deepEqual(await above('Divider check: two days back.'), { label: dateName(2), today: false }, 'two days back is named by its date');
  assert.deepEqual(await above('Divider check: yesterday.'), { label: 'Yesterday', today: false }, 'yesterday is named');
  assert.deepEqual(await above('Divider check: today.'), { label: 'Today', today: true }, 'today is named and marked');
  await shot('day-dividers-light');

  // The look, read from the page: Today's line is 2 px and its name bold; the others are 1 px. The line and the name are the
  // same red; the name's background is the page's own, so the line breaks behind it; the name is centred on the line; the
  // line is as wide as the column's content; the chat does not scroll sideways.
  const look = () => page.evaluate(() => {
    const cs = (el) => getComputedStyle(el);
    const todayLine = document.querySelector('#pm-scroll .day-divider.today');
    const line = document.querySelector('#pm-scroll .day-divider:not(.today)');
    const label = todayLine.querySelector('.day-label');
    const plain = line.querySelector('.day-label');
    const box = todayLine.getBoundingClientRect();
    const lb = label.getBoundingClientRect();
    const col = document.querySelector('#pm-scroll .transcript');
    const colBox = col.getBoundingClientRect();
    const pad = parseFloat(cs(col).paddingLeft) + parseFloat(cs(col).paddingRight);
    const scroll = document.getElementById('pm-scroll');
    return {
      todayHeight: cs(todayLine).height, lineHeight: cs(line).height,
      lineColor: cs(todayLine).backgroundColor, labelColor: cs(label).color,
      labelBg: cs(label).backgroundColor, pageBg: cs(document.documentElement).backgroundColor,
      todayWeight: cs(label).fontWeight, plainWeight: cs(plain).fontWeight,
      centreOff: Math.abs((lb.top + lb.height / 2) - (box.top + box.height / 2)),
      widthOff: Math.abs(box.width - (colBox.width - pad)),
      sideways: scroll.scrollWidth - scroll.clientWidth,
    };
  });
  const theme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  try {
    for (const t of ['light', 'dark']) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), t);
      const v = await look();
      assert.equal(v.todayHeight, '2px', t + ': the stronger line is 2 px');
      assert.equal(v.lineHeight, '1px', t + ': the other lines are 1 px');
      assert.equal(v.lineColor, v.labelColor, t + ': the line and its name are the same red');
      assert.notEqual(v.lineColor, 'rgba(0, 0, 0, 0)', t + ': the line is drawn');
      assert.equal(v.labelBg, v.pageBg, t + ': the name breaks the line with the page colour');
      assert.equal(v.todayWeight, '700', t + ': Today is bold');
      assert.equal(v.plainWeight, '500', t + ': the other names are medium');
      assert.ok(v.centreOff < 1.5, t + ': the name is centred on the line');
      assert.ok(v.widthOff < 1, t + ': the line is as wide as the column');
      assert.ok(v.sideways <= 0, t + ': the chat does not scroll sideways');
      await shot('day-dividers-' + t);
    }
  } finally {
    await page.evaluate((t) => { if (t) document.documentElement.setAttribute('data-theme', t); else document.documentElement.removeAttribute('data-theme'); }, theme);
  }
  await clearUnread();
});

test('Studio Web mode in the desktop app: the preview (served by the backend, framed by the app\'s file: page) shows the starter page, a click selects the h1, and an upload placed on the page loads inside the sandboxed frame', async () => {
  await clickMode(page, 'web');
  const frameEl = page.locator('#studio-frame');
  assert.equal(await frameEl.getAttribute('sandbox'), 'allow-scripts');
  assert.ok((await frameEl.getAttribute('src')).startsWith(mock.url + '/api/studio/view/'), 'the preview comes straight from the backend');
  const frame = page.frameLocator('#studio-frame');
  await until(async () => (await frame.locator('h1').first().textContent().catch(() => '')) === 'Build something people love', 'the starter page in the frame', 15000);
  // The preview's script may still be starting when the text shows, so the click is made again until it selects.
  await until(async () => { await frame.locator('h1').first().click(); return page.locator('#web-selbar').isVisible(); }, 'the selection bar', 15000);
  assert.match(await page.locator('#web-sel-text').textContent(), /^h1 · e\d+/);
  // An upload, placed on the page, loads in the frame from the keyed asset address ('self' of the preview's own address).
  const studio = await mock.studio();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await studio.upload('desk-dot.png', png, 'you');
  const st = studio.publicState();
  const body = /\[(e\d+)\] <body>/.exec(st.outline)[1];
  await mock.studioAction('asset_place', { asset_id: st.assets.at(-1).id, target_id: body }, 'you');
  const img = frame.locator('img[src^="asset/"]').last();
  await until(() => img.evaluate((el) => el.complete && el.naturalWidth === 1).catch(() => false), 'the placed picture loads in the frame', 10000);
  await shot('studio-web-desktop-app');
  await mock.studioAction('undo', {}, 'you');
  await clickMode(page, 'home');
  await until(() => page.locator('#main').isVisible(), 'Home again');
});

test('Studio Image mode in the desktop app: the editor loads from the file: page, a new picture takes a stroke, the PM\'s edit and an opened upload come through the bridge as data: pictures', async () => {
  await clickMode(page, 'image');
  await page.locator('#im-menus').waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('#im-empty [data-e="new-sq"]').click();
  await until(() => page.locator('#im-layers .im-layer').count().then((n) => n === 1), 'one layer after New image', 15000);
  await until(async () => (await page.evaluate(() => [...document.getElementById('im-canvas').getContext('2d').getImageData(500, 500, 1, 1).data].join())) === '255,255,255,255', 'a white canvas');
  // A stroke on the canvas: drawn at once, then saved through the bridge as a named step.
  await page.locator('#im-tools [data-tool="brush"]').click();
  await page.locator('#im-c1').evaluate((el) => { el.value = '#cc0000'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  const box = await page.locator('#im-canvas').boundingBox();
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.5, { steps: 8 });
  await page.mouse.up();
  await until(async () => (await page.evaluate(() => document.getElementById('im-canvas').getContext('2d').getImageData(512, 512, 1, 1).data[0])) > 150, 'red along the stroke');
  const studio = await mock.studio();
  await until(() => /Brush stroke/.test(studio.publicState().history.at(-1)?.label || ''), 'the stroke saved on the server', 15000);
  // The PM draws on it: the page is asked over the websocket and answers through the bridge.
  await mock.studioAction('image_draw', { shapes: [{ kind: 'rect', x: 80, y: 80, w: 160, h: 160, fill: '#0033ff' }], new_layer: 'Blue box' }, 'PM');
  await until(async () => (await page.evaluate(() => [...document.getElementById('im-canvas').getContext('2d').getImageData(150, 150, 1, 1).data])).join() === '0,51,255,255', 'blue from the PM on the canvas');
  // An upload opened with image_open: its pixels come as a data: URL through the bridge (the page may only show data: pictures).
  const w = 40, hgt = 30;
  const row = Buffer.alloc(1 + w * 4);
  for (let x = 0; x < w; x++) row.set([20, 160, 40, 255], 1 + x * 4);
  const crc = (b) => require('zlib').crc32(b);
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type, 'latin1'), data]); const o = Buffer.alloc(12 + data.length); o.writeUInt32BE(data.length, 0); body.copy(o, 4); o.writeUInt32BE(crc(body), 8 + data.length); return o; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(hgt, 4); ihdr[8] = 8; ihdr[9] = 6;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', require('zlib').deflateSync(Buffer.concat(Array.from({ length: hgt }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
  await studio.upload('green-desk.png', png, 'you');
  const asset = studio.publicState().assets.at(-1);
  await mock.studioAction('image_open', { source: asset.id }, 'PM');
  await until(async () => { const im = studio.publicState().image; return im && im.width === 40 && im.height === 30; }, 'the upload opened as a 40x30 picture');
  await until(async () => (await page.evaluate(() => [...document.getElementById('im-canvas').getContext('2d').getImageData(5, 5, 1, 1).data])).join() === '20,160,40,255', 'the uploaded pixels on the canvas');
  await shot('studio-image-desktop-app');
  await clickMode(page, 'home');
  await until(() => page.locator('#main').isVisible(), 'Home again');
});

test('no page errors, window bounds are remembered on close', async () => {
  const real = consoleErrors.filter((t) => !/WebSocket connection|ERR_CONNECTION|Failed to load resource/.test(t));
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(real, []);
  await app.close();
  app = null;
  const saved = JSON.parse(fs.readFileSync(path.join(userData, 'window.json'), 'utf8'));
  assert.ok(saved.width >= 1000 && saved.height >= 650, JSON.stringify(saved));
});
