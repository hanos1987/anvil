'use strict';
// Who gets the microphone, notifications and pointer lock in the desktop window (setupPermissions in app/main.js), and who
// gets the bridge: no window goes to another file, and another file gets no answers from the bridge. The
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

// Pointer lock is refused (WrongDocumentError) to a window that is not on screen and in front. The app shows a new window
// only once it is ready to show, which can be after its page has loaded, and there is no window manager here. Playwright
// makes document.hasFocus() say yes whatever the truth is, so the window itself is asked.
async function front(target) {
  const win = await app.browserWindow(target);
  await until(() => win.evaluate((w) => w.isVisible()), 'the window on screen');
  await win.evaluate((w) => w.focus());
  await until(() => win.evaluate((w) => w.isFocused()), 'the window in front');
}

// Runs in a page or a frame: what it gets when it asks.
const inPage = async () => ({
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
});

// A page or a frame asks, with its window in front.
async function ask(target) {
  await front(target.page ? target.page() : target);
  return target.evaluate(inPage);
}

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
  // SecurityError is the sandbox or the permission saying no. A window that is only out of front says WrongDocumentError.
  assert.equal(got.pointerLock, 'SecurityError', who + ': pointer lock');
}

// What the bridge gives the page now in a window: the token, and an answer from the backend.
const bridge = (target) => target.evaluate(async () => {
  const r = await window.anvil.http('GET', '/api/settings');
  return { token: window.anvil.token, answer: r.error || r.status };
});
const OURS = { token: TOKEN, answer: 200 };
const REFUSED = { token: '', answer: 'not allowed from a web page' };

// A local file that is not one of Anvil's pages.
function otherFile() {
  const file = path.join(tmp, 'other.html');
  fs.writeFileSync(file, '<!doctype html><html><body><h1>Some file</h1></body></html>');
  return 'file://' + file;
}

// Tries to leave the page a window shows, and expects it to stay. Puts the page back if it left, so later tests still run.
async function staysPut(target, leave, who) {
  const home = target.url();
  await leave(otherFile());
  await sleep(700);
  const now = target.url();
  if (now !== home) await target.goto(home);
  assert.equal(now, home, who);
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

test('turning voice off closes the audio connection until the service and permission are both back', async () => {
  await page.evaluate(() => {
    const { state, emit } = window.A;
    state.voice = { ready: false, error: 'off' };
    emit('snapshot');
  });
  await until(() => mock.audioOpen() === 0, 'audio socket closed');
  assert.equal(await page.evaluate(() => {
    const { state, emit, voice } = window.A;
    state.settings.permissions = { ...state.settings.permissions, voice: false };
    state.voice = { ready: true, error: null };
    emit('snapshot');
    return voice.socket === null && !voice.enabled();
  }), true);
  await page.evaluate(() => {
    window.A.state.settings.permissions.voice = true;
    window.A.emit('settings', window.A.state.settings);
  });
  await until(() => mock.audioOpen() === 1, 'audio socket reconnected');
});

test('a reload keeps the page and its bridge', async () => {
  await page.evaluate(() => { window.__before = true; location.reload(); });
  await until(() => page.evaluate(() => !window.__before).catch(() => false), 'the reload');
  await page.waitForSelector('#project-list .proj', { state: 'attached' });
  assert.deepEqual(await bridge(page), OURS);
});

test('the Iteration Viewer\'s own window gets them too', async () => {
  const opened = app.waitForEvent('window');
  assert.equal(await page.evaluate(() => window.anvil.iterationPopout('permissions-test')), true);
  const viewer = await opened;
  await viewer.waitForLoadState();
  assert.match(viewer.url(), /\/app\/renderer\/iterations\.html\?view=permissions-test$/);
  assertAll(await ask(viewer), 'the pop-out');
  assert.deepEqual(await bridge(viewer), OURS);
  // This window has no link handler of its own (links.js is the main window's), so a clicked link is a real navigation.
  await staysPut(viewer, async (url) => {
    await viewer.evaluate((u) => {
      const a = document.body.appendChild(document.createElement('a'));
      a.href = u;
      a.textContent = 'another file';
      a.id = 'probe-link';
      a.style.cssText = 'position:fixed;left:10px;top:10px;z-index:99999;background:#fff';
    }, url);
    // A bare mouse click: Playwright's own click would wait for the navigation that must not happen.
    const at = await viewer.locator('#probe-link').boundingBox();
    await viewer.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
  }, 'a link to a file in the pop-out');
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

// After the tests that use locators on the window: Playwright goes on waiting for a navigation that was refused.
test('the window cannot be sent to another file', async () => {
  await staysPut(page, (url) => page.evaluate((u) => { location.href = u; }, url), 'a script setting the address');
  assert.deepEqual(await bridge(page), OURS);
  // And the page still works: a press on the menu button opens the drawer.
  const at = await page.evaluate(() => { const r = document.getElementById('btn-menu').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await page.mouse.click(at.x, at.y);
  await until(() => page.evaluate(() => document.getElementById('app').classList.contains('drawer-open')), 'the drawer');
});

// Last: it takes the window away from the app. goto loads the file from outside the page, which will-navigate does not see,
// so this is what a file would get if one reached the window some other way.
test('another local file shown in the window gets none of them, and nothing from the bridge', async () => {
  await page.goto(otherFile());
  assertNothing(await ask(page), 'another local file');
  assert.deepEqual(await bridge(page), REFUSED);
  assert.deepEqual(await page.evaluate(async () => [await window.anvil.openExternal('https://example.test/'), await window.anvil.openPath('/tmp'), await window.anvil.setToggleShortcut(''), await window.anvil.iterationPopout('x')]),
    [false, 'Not allowed from a web page.', false, false]);
});
