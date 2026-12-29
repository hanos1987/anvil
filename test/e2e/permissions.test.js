'use strict';
// Who gets the microphone, notifications and pointer lock in the desktop window (setupPermissions in app/main.js). The
// other desktop tests answer Chromium's microphone question with --use-fake-ui-for-media-stream, which goes round the
// app's permission handlers. This one leaves that flag out, so the real handlers decide; only the microphone is fake.
// Run: xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/permissions.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { _electron } = require('playwright');
const { create } = require('./mock-backend');

const ROOT = path.resolve(__dirname, '..', '..');
const TOKEN = 'e2e-token-' + Math.random().toString(16).slice(2);

let mock, app, page, site, siteBase, tmp;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(60);
  }
  assert.fail('timed out waiting for: ' + what);
}

// What a page or a frame gets when it asks.
const ask = (target) => target.evaluate(async () => ({
  notifications: Notification.permission,
  askNotifications: await Notification.requestPermission(),
  microphone: await navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => { s.getTracks().forEach((t) => t.stop()); return 'stream'; }, (e) => e.name),
  namedDevices: (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.label).length,
  pointerLock: await (async () => {
    const c = document.body.appendChild(document.createElement('canvas'));
    try { await c.requestPointerLock(); } catch (e) { c.remove(); return e.name; }
    await new Promise((r) => setTimeout(r, 200));
    const locked = document.pointerLockElement === c;
    document.exitPointerLock();
    c.remove();
    return locked ? 'locked' : 'not locked';
  })(),
}));

function assertAll(got, who) {
  assert.equal(got.notifications, 'granted', who + ': notifications');
  assert.equal(got.askNotifications, 'granted', who + ': asking for notifications');
  assert.equal(got.microphone, 'stream', who + ': microphone');
  assert.ok(got.namedDevices > 0, who + ': device names');
  assert.equal(got.pointerLock, 'locked', who + ': pointer lock');
}

function assertNothing(got, who) {
  assert.equal(got.notifications, 'denied', who + ': notifications');
  assert.equal(got.askNotifications, 'denied', who + ': asking for notifications');
  assert.notEqual(got.microphone, 'stream', who + ': microphone');
  assert.equal(got.namedDevices, 0, who + ': device names');
  assert.notEqual(got.pointerLock, 'locked', who + ': pointer lock');
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-e2e-perm-'));
  mock = await create({ token: TOKEN }).listen();
  site = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><h1>A web page</h1></body></html>');
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  siteBase = 'http://127.0.0.1:' + site.address().port;
  app = await _electron.launch({
    executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'),
    // The test runs as root, so the sandbox is off; GPU is off so the busy graphics cards are never touched.
    args: ['--disable-gpu', '--no-sandbox', '--use-fake-device-for-media-stream', path.join(ROOT, 'app/main.js')],
    env: {
      ...process.env, ANVIL_URL: mock.url, ANVIL_TOKEN: TOKEN, ANVIL_USER_DATA: path.join(tmp, 'ud'), ANVIL_DISABLE_GPU: '1', ANVIL_TMUX_SOCKET: path.join(tmp, 'tmux.sock'),
      CUDA_VISIBLE_DEVICES: '', __GLX_VENDOR_LIBRARY_NAME: 'mesa', LIBGL_ALWAYS_SOFTWARE: '1',
    },
  });
  page = await app.firstWindow();
  await page.waitForSelector('#project-list .proj', { state: 'attached' });
});

after(async () => {
  if (app) { try { await app.close(); } catch { /* already closed */ } }
  if (mock) await mock.close();
  if (site) site.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

test('the app\'s own page gets the microphone, notifications and pointer lock', async () => {
  assertAll(await ask(page), 'the window');
});

test('push to talk still sends the microphone to the backend', async () => {
  await until(() => mock.audioOpen() === 1, 'audio socket connected');
  const frames = mock.seen.audioFrames;
  const box = await page.locator('#mic-btn').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForSelector('#mic-btn.listening', { timeout: 6000 });
  await until(() => mock.seen.audioFrames > frames + 10, 'microphone frames at the backend');
  await page.mouse.up();
});

test('the Iteration Viewer\'s own window gets them too', async () => {
  const opened = app.waitForEvent('window');
  assert.equal(await page.evaluate(() => window.anvil.iterationPopout('permissions-test')), true);
  const viewer = await opened;
  await viewer.waitForLoadState();
  assertAll(await ask(viewer), 'the pop-out');
  await viewer.close();
});

test('a web page in a website tab gets none of them', async () => {
  await page.click('#btn-new-tab');
  await page.click('#nt-web');
  await page.fill('#web-url', siteBase + '/tab.html');
  await page.click('.modal button[type=submit]');
  await page.frameLocator('.web-view:not(.hidden) .web-frame').locator('h1').waitFor({ timeout: 10000 });
  assertNothing(await ask(page.frames().find((f) => f.url() === siteBase + '/tab.html')), 'the website tab');
});

test('a page in the Studio preview frame gets none of them', async () => {
  // The preview's own frame and sandbox, pointed at the test page and put on screen.
  await page.evaluate((url) => {
    const f = document.querySelector('#studio-frame');
    f.src = url;
    for (let e = f; e && e !== document.body; e = e.parentElement) e.classList.remove('hidden');
  }, siteBase + '/studio.html');
  await until(() => page.frames().some((f) => f.url() === siteBase + '/studio.html'), 'the preview frame');
  const frame = page.frames().find((f) => f.url() === siteBase + '/studio.html');
  await frame.locator('h1').waitFor();
  assertNothing(await ask(frame), 'the Studio preview');
});

// Last: it takes the window away from the app.
test('another local file shown in the window gets none of them', async () => {
  const file = path.join(tmp, 'other.html');
  fs.writeFileSync(file, '<!doctype html><html><body><h1>Some file</h1></body></html>');
  await page.goto('file://' + file);
  assertNothing(await ask(page), 'another local file');
});
