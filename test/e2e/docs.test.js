'use strict';
// Anvil shared docs end-to-end test (part of npm run e2e). The browser chain is the one web.test.js uses:
//   Chromium -> nginx stand-in (https, /anvil/ only, Basic auth, proxy secret) -> the real gateway, server/web.js
//            -> the mock backend, which mounts the real server/docs.js and its routes.
// The browser runs at desktop 1280x900, and the phone checks at 390x800. One Electron window (the desktop app) gets a
// smoke check: a doc tab opens from the drawer, typing works, and the right-click menu shows (Electron has no native one).
// Run: cd /opt/anvil && xvfb-run -a -s '-screen 0 1600x1000x24' node --test --test-concurrency=1 test/e2e/docs.test.js
// Screenshots go to /tmp/anvil-e2e/docs-*.png.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { ownerName } = require('../../server/local.js');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { chromium, _electron } = require('playwright');
const { create, gradientPng } = require('./mock-backend');
const { start: startGateway } = require('../../server/web.js');

const ROOT = path.resolve(__dirname, '..', '..');
const SHOTS = '/tmp/anvil-e2e';
const DESK = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 800 };
const SEED_TITLE = 'Getting started';
const SECTIONS = ['Writing', 'Checklists', 'Pictures', 'Sub-pages'];
const USER = 'owner';
const PASSWORD = crypto.randomBytes(12).toString('hex');
const BASIC = 'Basic ' + Buffer.from(`${USER}:${PASSWORD}`).toString('base64');
const TOKEN = 'docs-e2e-' + crypto.randomBytes(16).toString('hex');
const WEB_TOKEN = crypto.randomBytes(32).toString('hex');
const PROXY_SECRET = crypto.randomBytes(32).toString('hex');
const OWNER = 'owner@example.test';
// Pictures for the tests: one pasted (by the owner), one given to the PM from a file on disk.
const PNG_B64 = gradientPng(320, 200, 90);
const PM_PNG_B64 = gradientPng(240, 160, 200);
// An animated GIF and a short WebM clip from the fixtures (the animated picture and the video block).
const GIF_B64 = fs.readFileSync(path.join(ROOT, 'test/fixtures/anim.gif')).toString('base64');
const WEBM_B64 = fs.readFileSync(path.join(ROOT, 'test/fixtures/clip.webm')).toString('base64');

let mock, gw, gwPort = 0, standin, tlsDir, caPem, userData, scratch, browser, electronApp, pmArt;
const gwLog = [];
// Every JavaScript error and every CSP complaint in any page, labelled with the page it came from.
const pageErrors = [];
const cspErrors = [];
const openContexts = new Set();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Poll until fn() is truthy; fail with a message after the timeout. A throw counts as not yet.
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
// Two animation frames: enough for the layout (and the container queries) to settle after a resize.
const frames = (pg) => pg.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const shot = (pg, name) => pg.screenshot({ path: path.join(SHOTS, name), animations: 'disabled' });
const pageUrl = () => `${standin.origin}/anvil/app/renderer/`;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ---- the backend, over HTTP as the owner's page would call it (the PM's helper routes use the same token) ----
async function api(method, p, body) {
  const res = await fetch(mock.url + p, {
    method,
    headers: { Authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const err = new Error((data && data.error) || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}
const getDoc = (id) => api('GET', `/api/docs/${id}`);
const newDoc = (title) => api('POST', '/api/docs', { title });
// The PM acting on a doc: the helper routes, which the server applies as by: 'pm'.
const pm = (id, route, body) => api('POST', `/api/docs/${id}/pm/${route}`, body);
// The doc as it is saved on disk, read straight from the file.
const diskDoc = (id) => JSON.parse(fs.readFileSync(path.join(mock.home, 'docs', id, 'doc.json'), 'utf8'));
// The starter doc, found in the list by its title.
async function seededDoc() {
  const list = await api('GET', '/api/docs');
  const d = list.docs.find((x) => x.title === SEED_TITLE);
  assert.ok(d, 'the starter doc is in the list');
  return d;
}
// The words of a block, joined: every text node under it.
const textOf = (node) => (node.text || '') + (node.content || []).map(textOf).join('');
// The digest events about one doc title, as the PM was sent them.
const digestsFor = (title) => mock.seen.docEvents.filter((t) => t.includes(`"${title}"`));

// ---- the browser: the page on the page, the drawer and the doc tab -------------------------------
// The page of one doc's tab, and what is inside it.
const viewOf = (pg, id) => pg.locator(`.doc-view[data-doc="${id}"]`);
const editorOf = (pg, id) => viewOf(pg, id).locator('.ProseMirror');
// The top-level block at position n (the paragraphs and headings of the sheet).
const blockOf = (pg, id, n, tag = 'p') => editorOf(pg, id).locator(`:scope > ${tag}`).nth(n);
// The paragraph right under a section heading.
const paraAfter = (pg, id, heading) => editorOf(pg, id).locator(`:scope > h2:text-is("${heading}") + p`).first();
// Waits until the toolbar says Saved for this doc (the server has every change of this page).
async function saved(pg, id) {
  await until(async () => (await viewOf(pg, id).locator('.doc-status').textContent()).trim() === 'Saved', 'doc saved: ' + id, 12000);
}
const drawerShown = (pg) => pg.evaluate(() => document.getElementById('app').classList.contains('drawer-open'));
async function openDrawer(pg) {
  if (await drawerShown(pg)) return;
  await pg.locator('#btn-menu').click();
  await pg.locator('#drawer').waitFor({ state: 'visible' });
}
async function closeDrawer(pg) {
  if (!(await drawerShown(pg))) return;
  await pg.locator('#btn-menu').click();
  await pg.locator('#drawer').waitFor({ state: 'hidden' });
}
// Opens a doc from the drawer list: the drawer opens, the row is clicked, and the doc's sheet has its blocks.
async function openFromDrawer(pg, id) {
  await openDrawer(pg);
  await pg.locator(`#doc-list .doc-card[data-doc="${id}"]`).click();
  await until(async () => (await editorOf(pg, id).locator(':scope > *').count()) > 0, 'doc sheet loaded: ' + id, 12000);
  await until(async () => (await viewOf(pg, id).locator('.doc-status').textContent()).trim() !== 'Loading…', 'doc status shown');
}
// Puts the caret at the end of a block and selects its words back to the start. The editor library sets the selection again 20 ms
// after a click has focused it. Keys typed with no pause hold that timer back, and it would then drop a selection made just before
// it (the words are typed faster here than by hand), so the wait lets it run first. The second wait lets the editor read the selection.
async function selectBlock(pg) {
  await pg.evaluate(() => new Promise((r) => setTimeout(r, 40)));
  await pg.keyboard.press('End');
  await pg.keyboard.press('Shift+Home');
  await frames(pg);
}
// A file pasted into the doc at the caret, the way a screenshot, a copied GIF or a video is (a ClipboardEvent with a File).
async function pasteFile(pg, id, b64, name, mime) {
  await editorOf(pg, id).evaluate((el, a) => {
    const bytes = Uint8Array.from(atob(a.data), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], a.name, { type: a.mime }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, { data: b64, name, mime });
}
// A picture pasted into the doc at the caret, the way a screenshot is pasted.
async function pasteImage(pg, id, b64 = PNG_B64) {
  await pasteFile(pg, id, b64, 'screenshot.png', 'image/png');
}
// Waits until a picture in the doc has loaded (its natural size is known).
async function pictureLoaded(pg, id) {
  await until(() => viewOf(pg, id).locator('figure.doc-img img').first().evaluate((img) => img.complete && img.naturalWidth > 0), 'picture loaded');
}
// Opens the menu with a right-click on a locator. The caller waits for the menu to show.
const rightClick = (locator) => locator.click({ button: 'right' });
const menuLoc = (pg) => pg.locator('.doc-menu');

// ---- the stand-in for nginx, as web.test.js has it ----------------------------------------------
function makeCert() {
  tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-docs-e2e-tls-'));
  const key = path.join(tlsDir, 'key.pem');
  const cert = path.join(tlsDir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert,
  ], { stdio: 'ignore' });
  caPem = fs.readFileSync(cert);
  return { key: fs.readFileSync(key), cert: caPem };
}

// The Chromium this repo's Playwright was asked to use (see web.test.js). Falls back to the system Chrome, then to
// Playwright's own build.
function chromePath() {
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');
  const old = path.join(cache, 'chromium-1234', 'chrome-linux64', 'chrome');
  if (fs.existsSync(old)) return old;
  if (fs.existsSync('/usr/bin/google-chrome')) return '/usr/bin/google-chrome';
  return undefined;
}

// Stands in for nginx on example.com: /anvil/ only, Basic auth on every request and upgrade, the /anvil prefix stripped,
// and the proxy secret set (overwriting anything the client sent). Websocket upgrades are piped through as raw sockets.
function startStandIn(tls, getGatewayPort) {
  const realm = { 'WWW-Authenticate': 'Basic realm="Lars"' };
  const sockets = new Set();
  const inner = (raw) => (raw.split('?')[0].startsWith('/anvil/') ? raw.slice('/anvil'.length) : null);

  const server = https.createServer(tls, (req, res) => {
    if (req.headers.authorization !== BASIC) {
      res.writeHead(401, { ...realm, 'Content-Type': 'text/plain' });
      return res.end('authorization required');
    }
    if (req.url.split('?')[0] === '/anvil') {
      res.writeHead(301, { Location: '/anvil/' });
      return res.end();
    }
    const target = inner(req.url);
    if (target === null) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('not found');
    }
    const headers = { ...req.headers, host: `127.0.0.1:${getGatewayPort()}`, 'x-anvil-proxy-secret': PROXY_SECRET };
    const up = http.request({ host: '127.0.0.1', port: getGatewayPort(), method: req.method, path: target, headers }, (ures) => {
      res.writeHead(ures.statusCode, ures.headers);
      ures.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end();
    });
    req.pipe(up);
  });

  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const deny = (line, extra = '') => socket.end(`HTTP/1.1 ${line}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);
    if (req.headers.authorization !== BASIC) return deny('401 Unauthorized', 'WWW-Authenticate: Basic realm="Lars"\r\n');
    const target = inner(req.url);
    if (target === null) return deny('404 Not Found');
    const up = net.connect(getGatewayPort(), '127.0.0.1', () => {
      let out = `${req.method} ${target} HTTP/1.1\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (/^(host|x-anvil-proxy-secret)$/i.test(req.rawHeaders[i])) continue;
        out += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      }
      out += `Host: 127.0.0.1:${getGatewayPort()}\r\nX-Anvil-Proxy-Secret: ${PROXY_SECRET}\r\n\r\n`;
      up.write(out);
      if (head && head.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    up.on('error', () => socket.destroy());
    up.on('close', () => socket.destroy());
    socket.on('close', () => up.destroy());
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port,
        origin: `https://127.0.0.1:${port}`,
        close: () => {
          for (const s of sockets) s.destroy();
          server.close();
        },
      });
    });
  });
}

// One page of the web client in its own browser context (Basic auth for the stand-in, the test CA trusted). It waits
// until the snapshot has arrived, so the project list is drawn.
async function openPage(label, ctxOpts = {}) {
  const ctx = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: DESK,
    httpCredentials: { username: USER, password: PASSWORD, origin: standin.origin },
    ...ctxOpts,
  });
  openContexts.add(ctx);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(`${label}: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && /Content Security Policy|Refused to/.test(m.text())) cspErrors.push(`${label}: ${m.text()}`);
  });
  await page.goto(pageUrl(), { waitUntil: 'load' });
  await page.locator('#project-list .proj[data-project="anvil"]').waitFor({ state: 'attached' });
  return { ctx, page };
}
async function closeContext(c) {
  if (!c) return;
  openContexts.delete(c.ctx);
  await c.ctx.close().catch(() => {});
}

// Starts the Electron app against the mock backend, with the same arguments and environment as web.test.js.
async function launchElectron() {
  // The wrappit stub first on the PATH, so nothing the app starts reaches the real wrappit.
  const stubBin = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-docs-e2e-bin-'));
  fs.symlinkSync(path.join(ROOT, 'test', 'fake', 'wrappit-stub.js'), path.join(stubBin, 'wrappit'));
  electronApp = await _electron.launch({
    executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'),
    // The test runs as root, so the sandbox is off; GPU is off so the busy graphics cards are never touched.
    args: ['--disable-gpu', '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', path.join(ROOT, 'app/main.js')],
    env: {
      ...process.env, ANVIL_URL: mock.url, ANVIL_TOKEN: TOKEN, ANVIL_USER_DATA: userData, ANVIL_DISABLE_GPU: '1', ANVIL_TMUX_SOCKET: '/tmp/anvil-docs-e2e.sock',
      PATH: `${stubBin}:${process.env.PATH}`,
      CUDA_VISIBLE_DEVICES: '', __GLX_VENDOR_LIBRARY_NAME: 'mesa', LIBGL_ALWAYS_SOFTWARE: '1',
    },
  });
  const page = await electronApp.firstWindow();
  page.on('pageerror', (e) => pageErrors.push(`electron: ${e.message}`));
  await page.waitForSelector('#project-list .proj', { state: 'attached' });
  return page;
}

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-docs-e2e-'));
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-docs-e2e-ud-'));
  pmArt = path.join(scratch, 'pm-sketch.png');
  fs.writeFileSync(pmArt, Buffer.from(PM_PNG_B64, 'base64'));
  mock = await create({ token: TOKEN }).listen();
  const tls = makeCert();
  standin = await startStandIn(tls, () => gwPort);
  // The gateway's proxy origin is the stand-in's own origin, so the browser's Origin header passes the gate.
  gw = await startGateway({
    webToken: WEB_TOKEN,
    proxySecret: PROXY_SECRET,
    ownerLogin: OWNER,
    backendUrl: mock.url,
    masterToken: TOKEN,
    whois: async (ip) => (ip === '127.0.0.1' ? OWNER : null),
    log: (line) => gwLog.push(line),
    proxy: { host: '127.0.0.1', port: 0, allowFrom: ['127.0.0.1'], origin: standin.origin },
  });
  gwPort = gw.proxyAddress.port;
  browser = await chromium.launch({
    executablePath: chromePath(),
    headless: true,
    // Software rendering only: no GPU process, and no CUDA or GL device is picked up.
    env: { ...process.env, CUDA_VISIBLE_DEVICES: '', __GLX_VENDOR_LIBRARY_NAME: 'mesa', LIBGL_ALWAYS_SOFTWARE: '1' },
    args: ['--disable-gpu', '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
});

after(async () => {
  for (const c of openContexts) await c.close().catch(() => {});
  if (electronApp) await electronApp.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (gw) await gw.close();
  if (standin) standin.close();
  if (mock) await mock.close();
  fs.rmSync(userData, { recursive: true, force: true });
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.rmSync(tlsDir, { recursive: true, force: true });
});

// ---- the tests ------------------------------------------------------------------------------------

test('the starter doc is in the drawer, with four sections and a short paragraph under each', async () => {
  const c = await openPage('web');
  try {
    const pg = c.page;
    const seed = await seededDoc();
    await openDrawer(pg);
    const row = pg.locator(`#doc-list .doc-card[data-doc="${seed.id}"]`);
    assert.equal((await row.locator('.doc-card-title').textContent()).trim(), SEED_TITLE);
    assert.equal(await row.locator('.doc-chip.pm').count(), 0, 'no PM chip on a doc Morgan made');
    await shot(pg, 'docs-01-drawer.png');
    await closeDrawer(pg);

    // On the server: five level-2 headings, each followed by one empty paragraph, and nothing else.
    const doc = await getDoc(seed.id);
    assert.deepEqual(doc.blocks.map((b) => b.node.type), SECTIONS.flatMap(() => ['heading', 'paragraph']));
    assert.deepEqual(doc.blocks.filter((b) => b.node.type === 'heading').map((b) => textOf(b.node)), SECTIONS);
    assert.ok(doc.blocks.every((b) => b.node.type === 'heading' ? b.node.attrs.level === 2 : textOf(b.node) !== ''));

    // On the sheet: the same four headings, one paragraph under each.
    await openFromDrawer(pg, seed.id);
    assert.deepEqual(await editorOf(pg, seed.id).locator(':scope > h2').allTextContents(), SECTIONS);
    assert.equal(await editorOf(pg, seed.id).locator(':scope > p').count(), SECTIONS.length);
    assert.ok((await editorOf(pg, seed.id).locator(':scope > p').allTextContents()).every((t) => t.trim() !== ''), 'each section has its paragraph');
    await shot(pg, 'docs-02-starter-doc.png');
  } finally {
    await closeContext(c);
  }
});

test('an open doc is a tab beside the chat, and the tab survives a reload', async () => {
  const c = await openPage('web');
  try {
    const pg = c.page;
    const seed = await seededDoc();
    await openFromDrawer(pg, seed.id);
    const tabs = pg.locator('#tabbar .tab');
    await until(async () => (await pg.locator(`#tabbar .tab[data-id="${seed.id}"]`).count()) === 1, 'doc tab');
    assert.deepEqual(await tabs.evaluateAll((els) => els.map((e) => e.dataset.id)), ['pm', seed.id], 'the doc tab sits after the chat');
    assert.equal((await pg.locator(`#tabbar .tab[data-id="${seed.id}"] .tab-name`).textContent()).trim(), SEED_TITLE);
    assert.equal(await pg.locator(`#tabbar .tab[data-id="${seed.id}"]`).getAttribute('aria-selected'), 'true');

    await pg.reload({ waitUntil: 'load' });
    await pg.locator('#project-list .proj[data-project="anvil"]').waitFor({ state: 'attached' });
    await until(async () => (await pg.locator(`#tabbar .tab[data-id="${seed.id}"]`).count()) === 1, 'doc tab after reload');
    await until(async () => (await editorOf(pg, seed.id).locator(':scope > h2').count()) === SECTIONS.length, 'doc sheet after reload');
    assert.equal(await viewOf(pg, seed.id).isVisible(), true, 'the doc is the shown tab after a reload');
  } finally {
    await closeContext(c);
  }
});

test('two pages on one doc: typing shows on the other page, both ways', async () => {
  const seed = await seededDoc();
  const a = await openPage('A');
  const b = await openPage('B');
  try {
    await openFromDrawer(a.page, seed.id);
    await openFromDrawer(b.page, seed.id);

    await paraAfter(a.page, seed.id, 'Writing').click();
    await a.page.keyboard.type('Low-poly gravity-flip platformer');
    await until(async () => (await paraAfter(b.page, seed.id, 'Writing').textContent()).includes('Low-poly gravity-flip'), 'B sees A typing in Writing', 10000);
    await saved(a.page, seed.id);

    await paraAfter(b.page, seed.id, 'Sub-pages').click();
    await b.page.keyboard.type('Ropes that stretch');
    await until(async () => (await paraAfter(a.page, seed.id, 'Sub-pages').textContent()).includes('Ropes that stretch'), 'A sees B typing in Mechanics', 10000);
    await saved(b.page, seed.id);
    await saved(a.page, seed.id);

    // The server has both, from the owner.
    const doc = await getDoc(seed.id);
    // The text goes into the paragraph that already has the starter text, so the test looks for it inside.
    const ideas = doc.blocks.find((x) => textOf(x.node).includes('Low-poly gravity-flip platformer'));
    const mech = doc.blocks.find((x) => textOf(x.node).includes('Ropes that stretch'));
    assert.ok(ideas && ideas.by === 'owner', 'Writing text is on the server, by Morgan');
    assert.ok(mech && mech.by === 'owner', 'Sub-pages text is on the server, by Morgan');
    await shot(a.page, 'docs-03-two-pages.png');
  } finally {
    await closeContext(a);
    await closeContext(b);
  }
});

test('the PM edits show live with the PM mark, and Morgan keeps his caret', async () => {
  const seed = await seededDoc();
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, seed.id);
    // the owner types in Sub-pages and leaves the caret at the end of his words.
    await paraAfter(pg, seed.id, 'Sub-pages').click();
    await pg.keyboard.type('Caret stays here');
    await saved(pg, seed.id);
    await pg.evaluate(() => {
      const s = window.getSelection();
      window.__caretNode = s.anchorNode;
      window.__caretAt = s.anchorOffset;
    });

    // The PM writes through the helper routes: a line in Writing, a checklist item, and a picture in Pictures.
    await pm(seed.id, 'add_block', { section: 'Writing', kind: 'paragraph', text: 'PM idea: co-op ghosts racing you' });
    const check = await pm(seed.id, 'add_block', { section: 'Checklists', kind: 'task', text: 'Pick an engine' });
    await pm(seed.id, 'tick', { ref: check.ref });
    const art = await pm(seed.id, 'add_image', { path: pmArt, section: 'Pictures', caption: 'PM concept sketch' });
    assert.ok(art.asset && art.ref, 'add_image answers with the picture');

    await until(async () => (await editorOf(pg, seed.id).locator(':scope > [data-by="pm"]').count()) >= 4, 'PM blocks on the page', 10000);
    await until(() => editorOf(pg, seed.id).locator('[data-by="pm"]', { hasText: 'PM idea: co-op ghosts' }).count().then((n) => n === 1), 'PM idea line');
    const task = editorOf(pg, seed.id).locator('ul[data-type="taskList"] li', { hasText: 'Pick an engine' });
    await until(() => task.locator('input[type="checkbox"]').isChecked(), 'the PM ticked the checklist item');
    await until(() => viewOf(pg, seed.id).locator('figure.doc-img[data-by="pm"] img').evaluate((img) => img.complete && img.naturalWidth > 0), 'PM picture loaded');
    assert.equal(await viewOf(pg, seed.id).locator('figure.doc-img').count(), 1);
    // The PM mark is drawn by CSS (the PM pill is a pseudo-element on the block).
    const pill = await editorOf(pg, seed.id).locator('[data-by="pm"]', { hasText: 'PM idea' }).evaluate((el) => getComputedStyle(el, '::before').content);
    assert.equal(pill, '"PM"');
    // the owner's own block has no PM mark.
    assert.equal(await editorOf(pg, seed.id).locator(':scope > p[data-by="pm"]', { hasText: 'Caret stays here' }).count(), 0);
    await until(async () => /PM edited/.test(await viewOf(pg, seed.id).locator('.doc-status').textContent()), 'the status says the PM edited', 4000);

    // the owner's caret did not move: the same text node, at the same offset, and the editor still has the focus.
    const caret = await pg.evaluate(() => {
      const s = window.getSelection();
      return {
        same: s.anchorNode === window.__caretNode,
        offset: s.anchorOffset === window.__caretAt,
        focused: !!document.activeElement && document.activeElement.classList.contains('ProseMirror'),
      };
    });
    assert.deepEqual(caret, { same: true, offset: true, focused: true }, 'Morgan kept his caret through the PM edits');
    await shot(pg, 'docs-04-pm-edits.png');
  } finally {
    await closeContext(c);
  }
});

test('the PM digest: Morgan typing makes one event; PM edits make none', async () => {
  const seed = await seededDoc();
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, seed.id);
    await saved(pg, seed.id);
    // Let any digest from the earlier tests go out before counting.
    await sleep(450);
    const before = digestsFor(SEED_TITLE).length;

    await paraAfter(pg, seed.id, 'Writing').click();
    await pg.keyboard.type('Unity');
    await pg.keyboard.press('Enter');
    await pg.keyboard.type('Three.js');
    await pg.keyboard.press('Enter');
    await pg.keyboard.type('Howler audio');
    await saved(pg, seed.id);
    await until(() => digestsFor(SEED_TITLE).length === before + 1, 'one digest for Morgan', 6000);
    await sleep(450);
    assert.equal(digestsFor(SEED_TITLE).length, before + 1, 'Morgan\'s several edits made exactly one digest');
    const ev = digestsFor(SEED_TITLE)[before];
    assert.match(ev, new RegExp(`^\\[Anvil doc\\] ${ownerName()} edited "${SEED_TITLE}"`));
    // One line for the section, with its three changes.
    // The digest cuts a long line short, so only the start of the last item is checked.
    assert.match(ev, /- Writing: edited .*; added "Three\.js"; added "Howler aud/);

    // The PM's own edits make no digest, however many there are.
    const pmBefore = digestsFor(SEED_TITLE).length;
    await pm(seed.id, 'add_block', { section: 'Writing', kind: 'bullet', text: 'PM note: one engine only' });
    await pm(seed.id, 'add_block', { section: 'Sub-pages', kind: 'quote', text: 'PM quote' });
    await sleep(600);
    assert.equal(digestsFor(SEED_TITLE).length, pmBefore, 'the PM\'s edits made no digest');
    await shot(pg, 'docs-05-digest.png');
  } finally {
    await closeContext(c);
  }
});

// A doc that ends in a checklist. The editor keeps an empty paragraph under the last block so the caret has room there. That
// paragraph is not a change the owner made: when he types above it, nothing is sent for it, and the digest does not say `added ""`.
test('a doc that ends in a checklist: Morgan typing above it sends no empty paragraph', async () => {
  const title = 'Ends in checklist';
  const doc = await newDoc(title);
  await pm(doc.id, 'add_block', { section: 'Tech', kind: 'paragraph', text: 'Tech notes', create_section: true });
  await pm(doc.id, 'add_block', { section: 'Checklist', kind: 'task', text: 'Pick an engine', create_section: true });
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await until(async () => (await editorOf(pg, doc.id).locator('ul[data-type="taskList"] li').count()) === 1, 'the checklist is on the sheet');
    await sleep(450);
    const before = digestsFor(title).length;

    // The doc was loaded with the checklist last: The owner types in Tech.
    await paraAfter(pg, doc.id, 'Tech').click();
    await pg.keyboard.press('End');
    await pg.keyboard.type(' and Unity');
    await saved(pg, doc.id);
    await until(() => digestsFor(title).length === before + 1, 'one digest for Morgan', 6000);
    assert.doesNotMatch(digestsFor(title)[before], /added ""/, 'the digest has no empty paragraph');

    // The PM adds a checklist item while the page is open, then the owner types in Tech again.
    await pm(doc.id, 'add_block', { section: 'Checklist', kind: 'task', text: 'Second item' });
    await until(async () => (await editorOf(pg, doc.id).locator('ul[data-type="taskList"] li').count()) === 2, 'the PM item is on the sheet');
    await paraAfter(pg, doc.id, 'Tech').click();
    await pg.keyboard.press('End');
    await pg.keyboard.type('!');
    await saved(pg, doc.id);
    await until(() => digestsFor(title).length === before + 2, 'a second digest for Morgan', 6000);
    await sleep(450);
    assert.equal(digestsFor(title).length, before + 2, 'one digest for each round of Morgan\'s typing');
    for (const ev of digestsFor(title)) assert.doesNotMatch(ev, /added ""/, 'no digest has an empty paragraph');

    // On the server the doc still ends with the checklist: the empty paragraph was never sent.
    const onServer = await getDoc(doc.id);
    assert.equal(onServer.blocks[onServer.blocks.length - 1].node.type, 'taskList', 'the doc ends with the checklist on the server');
    await shot(pg, 'docs-14-trailing.png');
  } finally {
    await closeContext(c);
  }
});

test('toolbar heading, bullet list and checklist are saved, and come back after a reload', async () => {
  const doc = await newDoc('Formatting check');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('Heading words');
    await view.locator('[data-cmd="h2"]').click();
    await pg.keyboard.press('Enter');
    await pg.keyboard.type('Item one');
    await view.locator('[data-cmd="bullet"]').click();
    await pg.keyboard.press('Enter');
    await pg.keyboard.press('Enter');
    await pg.keyboard.type('Check me');
    await view.locator('[data-cmd="task"]').click();
    await saved(pg, doc.id);

    // The tick: a click on the checkbox of the task item.
    await editorOf(pg, doc.id).locator('ul[data-type="taskList"] li input[type="checkbox"]').first().click();
    await saved(pg, doc.id);

    // On disk: the level-2 heading, the bullet list and the ticked item.
    const saves = diskDoc(doc.id).blocks.map((b) => b.node);
    assert.ok(saves.some((n) => n.type === 'heading' && n.attrs.level === 2 && textOf(n) === 'Heading words'), 'the heading is saved');
    assert.ok(saves.some((n) => n.type === 'bulletList' && textOf(n) === 'Item one'), 'the bullet list is saved');
    assert.ok(saves.some((n) => n.type === 'taskList' && n.content[0].attrs.checked === true && textOf(n) === 'Check me'), 'the ticked checklist item is saved');

    await pg.reload({ waitUntil: 'load' });
    await pg.locator('#project-list .proj[data-project="anvil"]').waitFor({ state: 'attached' });
    await openFromDrawer(pg, doc.id);
    await until(async () => (await editorOf(pg, doc.id).locator(':scope > h2').count()) === 1, 'the formatted doc is back after reload');
    assert.equal(await editorOf(pg, doc.id).locator(':scope > h2').textContent(), 'Heading words');
    assert.equal(await editorOf(pg, doc.id).locator('ul:not([data-type="taskList"]) li').textContent(), 'Item one');
    assert.equal(await editorOf(pg, doc.id).locator('ul[data-type="taskList"] li input[type="checkbox"]').isChecked(), true);
    await shot(pg, 'docs-06-formatting.png');
  } finally {
    await closeContext(c);
  }
});

test('toolbar bold is saved, and comes back after a reload', async () => {
  const doc = await newDoc('Bold check');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('Plain words');
    await selectBlock(pg);
    await view.locator('[data-cmd="bold"]').click();
    await until(() => view.locator('[data-cmd="bold"]').getAttribute('aria-pressed').then((v) => v === 'true'), 'bold shows as on');
    await saved(pg, doc.id);
    const node = diskDoc(doc.id).blocks[0].node;
    assert.deepEqual(node.content, [{ type: 'text', text: 'Plain words', marks: [{ type: 'bold' }] }], 'bold is saved on the words');

    await pg.reload({ waitUntil: 'load' });
    await pg.locator('#project-list .proj[data-project="anvil"]').waitFor({ state: 'attached' });
    await openFromDrawer(pg, doc.id);
    await until(async () => (await editorOf(pg, doc.id).locator('strong').count()) === 1, 'bold is back after reload');
    assert.equal(await editorOf(pg, doc.id).locator('strong').textContent(), 'Plain words');
  } finally {
    await closeContext(c);
  }
});

// A regression test for a data-loss bug, kept failing until it is fixed (see the report): with the words selected, a
// click on the Bold button, then End and Enter, empties the paragraph. The same keys after Ctrl+B are fine.
test('REGRESSION: Enter after a toolbar Bold, with the words still selected, keeps the words', async () => {
  const doc = await newDoc('Bold then Enter');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('Plain words');
    await selectBlock(pg);
    await view.locator('[data-cmd="bold"]').click();
    await pg.keyboard.press('End');
    await pg.keyboard.press('Enter');
    await saved(pg, doc.id);
    const first = await blockOf(pg, doc.id, 0).textContent();
    assert.equal(first, 'Plain words', 'the first paragraph lost its words after bold, End and Enter (product bug: see the report)');
    assert.equal(textOf(diskDoc(doc.id).blocks[0].node), 'Plain words', 'and the server has the words');
  } finally {
    await closeContext(c);
  }
});

test('comments: a dot on the selected words, its box on click or hover, a reply, resolve, reopen, and delete', async () => {
  const doc = await newDoc('Comment check');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    const dots = editorOf(pg, doc.id).locator('span.doc-dot');
    const box = view.locator('.doc-thread');
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('The gravity flip is the hook');
    await selectBlock(pg);
    await view.locator('[data-cmd="comment"]').click();
    const input = view.locator('.doc-thread .doc-composer-input');
    // On a miss the error names the toasts, which say which check of the toolbar Comment button refused it.
    await input.waitFor({ state: 'visible' }).catch(async (err) => {
      const toasts = await pg.locator('.toast').allTextContents();
      throw new Error(`${String(err.message).split('\n')[0]} Toasts: ${JSON.stringify(toasts)}`);
    });
    await input.fill('too close to VVVVVV?');
    await pg.keyboard.press('Enter');

    // The words are marked, a dot is in front of them, and the box stays open with the comment and its quote.
    await until(async () => (await view.locator('.doc-thread .doc-comment-text').count()) === 1, 'the box shows the comment');
    assert.equal(await view.locator('.doc-thread .doc-comment-text').textContent(), 'too close to VVVVVV?');
    assert.equal(await view.locator('.doc-thread .doc-quote').textContent(), 'The gravity flip is the hook', 'the box quotes the words');
    assert.equal(await editorOf(pg, doc.id).locator('span.doc-comment').count(), 1, 'the words are marked');
    assert.equal(await dots.count(), 1, 'one dot');
    await saved(pg, doc.id);
    const cid = Object.keys(diskDoc(doc.id).comments)[0];
    assert.deepEqual(diskDoc(doc.id).comments[cid].replies, [], 'a new comment has no replies');
    await shot(pg, 'docs-07-comment-box.png');

    // A click outside closes the box. A click on the dot opens it pinned, and Escape closes it.
    await view.locator('.doc-title').click();
    await until(() => box.isHidden(), 'a click outside closes the box');
    await dots.first().click();
    await box.waitFor({ state: 'visible' });
    await pg.keyboard.press('Escape');
    await until(() => box.isHidden(), 'Escape closes the box');

    // A hover opens the box, and moving the pointer away closes it again.
    await view.locator('.doc-title').hover();
    await dots.first().hover();
    await box.waitFor({ state: 'visible' });
    await view.locator('.doc-title').hover();
    await until(() => box.isHidden(), 'moving away closes a hovered box');

    // A reply from the box, saved with its author and time.
    await dots.first().click();
    const replyBox = view.locator('.doc-thread .doc-reply-form textarea');
    await replyBox.fill('Keep the hook, it is fine');
    await replyBox.press('Enter');
    await until(async () => (await view.locator('.doc-thread .doc-reply').count()) === 1, 'the reply shows in the box');
    assert.equal(await view.locator('.doc-thread .doc-reply .doc-comment-text').textContent(), 'Keep the hook, it is fine');
    await saved(pg, doc.id);
    const saidOnDisk = diskDoc(doc.id).comments[cid].replies;
    assert.equal(saidOnDisk.length, 1, 'the reply is saved');
    assert.equal(saidOnDisk[0].by, 'owner');
    assert.equal(saidOnDisk[0].text, 'Keep the hook, it is fine');

    // Resolve: the box says Reopen and the dot goes grey. Reopen brings it back.
    await view.locator('.doc-thread button', { hasText: 'Resolve' }).click();
    await until(() => view.locator('.doc-thread button', { hasText: 'Reopen' }).isVisible(), 'the box says Reopen');
    await until(async () => ((await dots.first().getAttribute('class')) || '').includes('resolved'), 'the dot is grey');
    await saved(pg, doc.id);
    assert.equal(diskDoc(doc.id).comments[cid].resolved, true, 'resolved is saved');
    await view.locator('.doc-thread button', { hasText: 'Reopen' }).click();
    await until(() => view.locator('.doc-thread button', { hasText: 'Resolve' }).isVisible(), 'the box says Resolve again');
    await saved(pg, doc.id);
    assert.equal(diskDoc(doc.id).comments[cid].resolved, false, 'reopen is saved');

    // Delete: the box, the dot and the mark go, and the comment is gone on disk.
    await view.locator('.doc-thread button', { hasText: 'Delete' }).click();
    await until(async () => (await dots.count()) === 0, 'the dot goes with the comment');
    await until(() => box.isHidden(), 'the box closes');
    await until(async () => (await editorOf(pg, doc.id).locator('span.doc-comment').count()) === 0, 'mark removed with the comment');
    await saved(pg, doc.id);
    assert.deepEqual(diskDoc(doc.id).comments, {}, 'the comment is gone on disk');
  } finally {
    await closeContext(c);
  }
});

test('comments: a comment on no words gets a dot at the top of the doc, marked as unanchored; typing still goes into the text', async () => {
  const doc = await newDoc('Orphan check');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('First line of the doc');
    await saved(pg, doc.id);
    await api('POST', `/api/docs/${doc.id}/ops`, { by: 'pm', ops: [{ op: 'comment', id: 'cm-loose01', text: 'where did this go?' }] });
    const orphan = view.locator('span.doc-dot.orphan');
    await until(async () => (await orphan.count()) === 1, 'the orphan gets a dot');
    assert.match(await orphan.getAttribute('aria-label'), /not on any words/);
    assert.equal(await blockOf(pg, doc.id, 0).locator('span.doc-dot.orphan').count(), 1, 'the dot is at the top of the doc');

    // A click on it opens the box, which says it is on no words. The caret stays in the text: typing goes on the end.
    await orphan.click();
    await view.locator('.doc-thread').waitFor({ state: 'visible' });
    assert.equal(await view.locator('.doc-thread .doc-quote-none').textContent(), 'Not on any words');
    assert.equal(await view.locator('.doc-thread .doc-comment-text').textContent(), 'where did this go?');
    await pg.keyboard.type('!');
    await until(async () => (await blockOf(pg, doc.id, 0).textContent()).endsWith('!'), 'the typing went into the text');
    await pg.keyboard.press('Escape');
    await until(() => view.locator('.doc-thread').isHidden(), 'Escape closes the box');
    await saved(pg, doc.id);
  } finally {
    await closeContext(c);
  }
});

test('comments: right-click a word, Add comment, and the dot sits on that word', async () => {
  const doc = await newDoc('Right click comment');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('Hello there friend');
    // Nothing selected: the menu offers Add comment for the word under the click.
    await blockOf(pg, doc.id, 0).click({ button: 'right', position: { x: 10, y: 8 } });
    await until(() => menuLoc(pg).isVisible(), 'menu opens');
    await pg.locator('.doc-menu [data-act="add-comment"]').click();
    await view.locator('.doc-thread .doc-composer-input').waitFor({ state: 'visible' });
    assert.equal(await view.locator('.doc-thread .doc-quote').textContent(), 'Hello', 'the composer quotes the word under the click');
    await view.locator('.doc-thread .doc-composer-input').fill('a greeting');
    await pg.keyboard.press('Enter');
    await until(async () => (await editorOf(pg, doc.id).locator('span.doc-dot').count()) === 1, 'the dot shows');
    await saved(pg, doc.id);
    const first = diskDoc(doc.id).blocks[0].node.content[0];
    assert.equal(first.text, 'Hello', 'the mark is on the word');
    assert.equal(first.marks[0].type, 'comment');
    assert.equal(Object.values(diskDoc(doc.id).comments)[0].text, 'a greeting');
  } finally {
    await closeContext(c);
  }
});

test('comments: a comment from the PM, and the PM reply, show as dots and in the box; Morgan\'s text is not marked as the PM\'s', async () => {
  const doc = await newDoc('PM comment check');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('Low-poly gravity flip');
    await saved(pg, doc.id);
    const made = await pm(doc.id, 'comment', { text: 'Too close to VVVVVV?', ref: 'b1', quote: 'gravity flip' });
    const pmDot = editorOf(pg, doc.id).locator('span.doc-dot.pm');
    await until(async () => (await pmDot.count()) === 1, 'the PM dot shows');
    await pmDot.click();
    await view.locator('.doc-thread .doc-chip.pm').first().waitFor({ state: 'visible' });
    assert.equal(await view.locator('.doc-thread .doc-quote').textContent(), 'gravity flip');
    await pm(doc.id, 'comment', { text: 'Agreed, keep it', reply_to: made.ref });
    await until(async () => (await view.locator('.doc-thread .doc-reply').count()) === 1, 'the PM reply shows in the box');
    assert.equal(await view.locator('.doc-thread .doc-reply .doc-chip.pm').textContent(), 'PM');
    assert.notEqual(await blockOf(pg, doc.id, 0).getAttribute('data-by'), 'pm', 'the block keeps Morgan as its author');
    await pg.keyboard.press('Escape');
    await until(() => view.locator('.doc-thread').isHidden(), 'Escape closes the box');
  } finally {
    await closeContext(c);
  }
});

test('highlight: a colour on selected words, then removed', async () => {
  const doc = await newDoc('Highlight check');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('Mark these words');
    await selectBlock(pg);
    await view.locator('[data-cmd="highlight"]').click();
    await view.locator('.doc-swatch').first().click();
    await until(async () => (await editorOf(pg, doc.id).locator('mark[data-color]').count()) === 1, 'highlight shows');
    const colour = await editorOf(pg, doc.id).locator('mark[data-color]').getAttribute('data-color');
    assert.match(colour, /^#[0-9a-f]{6}$/i);
    await saved(pg, doc.id);
    const marks = diskDoc(doc.id).blocks[0].node.content[0].marks;
    assert.deepEqual(marks, [{ type: 'highlight', attrs: { color: colour } }], 'the highlight is saved with its colour');

    // Remove it again: select the words, open the colours and press No highlight.
    await selectBlock(pg);
    await view.locator('[data-cmd="highlight"]').click();
    await view.locator('.doc-colours button', { hasText: 'No highlight' }).click();
    await until(async () => (await editorOf(pg, doc.id).locator('mark[data-color]').count()) === 0, 'highlight removed');
    await saved(pg, doc.id);
    assert.equal(diskDoc(doc.id).blocks[0].node.content[0].marks, undefined, 'no highlight on disk');
  } finally {
    await closeContext(c);
  }
});

test('a pasted picture is drawn on (box and pen), saved as data, and survives a reload with Undo', async () => {
  const doc = await newDoc('Picture check');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pasteImage(pg, doc.id);
    await until(async () => (await view.locator('figure.doc-img').count()) === 1, 'picture in the flow');
    await pictureLoaded(pg, doc.id);
    await saved(pg, doc.id);

    const before = diskDoc(doc.id);
    const pic = before.blocks.map((b) => b.node).find((n) => n.type === 'docImage');
    assert.ok(pic && pic.attrs.asset && pic.attrs.strokes.length === 0, 'the picture block is saved with no strokes');
    const assetFile = path.join(mock.home, 'docs', doc.id, 'assets', `${pic.attrs.asset}.png`);
    const assetHash = sha(fs.readFileSync(assetFile));

    // Draw mode starts with a double-click on the picture. The draw bar shows, and the svg takes the pointer.
    const img = view.locator('figure.doc-img img');
    await img.dblclick();
    const bar = view.locator('figure.doc-img .doc-draw-bar');
    await until(() => bar.isVisible(), 'draw bar shows');
    const svg = view.locator('figure.doc-img svg.doc-strokes');
    const box = await svg.boundingBox();
    const at = (fx, fy) => ({ x: box.x + box.width * fx, y: box.y + box.height * fy });

    // A box: drag from one corner to the other.
    await bar.locator('[data-tool="box"]').click();
    const p1 = at(0.15, 0.15);
    const p2 = at(0.55, 0.5);
    await pg.mouse.move(p1.x, p1.y);
    await pg.mouse.down();
    await pg.mouse.move(p2.x, p2.y, { steps: 8 });
    await pg.mouse.up();

    // A pen stroke along the bottom, in the second colour.
    await bar.locator('[data-tool="pen"]').click();
    await bar.locator('[data-color]').nth(1).click();
    const pen = [[0.1, 0.85], [0.3, 0.75], [0.5, 0.9], [0.7, 0.78], [0.9, 0.86]].map(([fx, fy]) => at(fx, fy));
    await pg.mouse.move(pen[0].x, pen[0].y);
    await pg.mouse.down();
    for (const q of pen.slice(1)) await pg.mouse.move(q.x, q.y, { steps: 6 });
    await pg.mouse.up();
    await bar.locator('[data-act="done"]').click();
    await until(() => bar.isHidden(), 'draw bar closes');
    await saved(pg, doc.id);

    // On disk: two strokes, a box then a pen, and the picture file itself did not change.
    const drawn = diskDoc(doc.id).blocks.map((b) => b.node).find((n) => n.type === 'docImage');
    assert.deepEqual(drawn.attrs.strokes.map((s) => s.k), ['box', 'pen']);
    assert.equal(drawn.attrs.asset, pic.attrs.asset, 'the picture is the same asset');
    assert.equal(sha(fs.readFileSync(assetFile)), assetHash, 'the picture file is unchanged');
    assert.ok(drawn.attrs.strokes[0].r.every((n) => n >= 0 && n <= 1), 'the box is stored as 0..1 coordinates');

    // After a reload both strokes are drawn, and Undo takes the last one off, saved.
    await pg.reload({ waitUntil: 'load' });
    await pg.locator('#project-list .proj[data-project="anvil"]').waitFor({ state: 'attached' });
    await openFromDrawer(pg, doc.id);
    await until(async () => (await view.locator('figure.doc-img svg.doc-strokes > *').count()) === 2, 'both strokes drawn after reload');
    await view.locator('figure.doc-img img').dblclick();
    await until(() => bar.isVisible(), 'draw bar after reload');
    await bar.locator('[data-act="undo"]').click();
    await until(async () => (await view.locator('figure.doc-img svg.doc-strokes > *').count()) === 1, 'Undo removes the pen stroke on screen');
    await bar.locator('[data-act="done"]').click();
    await saved(pg, doc.id);
    const left = diskDoc(doc.id).blocks.map((b) => b.node).find((n) => n.type === 'docImage').attrs.strokes;
    assert.deepEqual(left.map((s) => s.k), ['box'], 'Undo is saved: the box is left');
    await shot(pg, 'docs-08-picture-marks.png');
  } finally {
    await closeContext(c);
  }
});

// What a comment entry point did on a picture: the composer opened, or the toasts said why not (no composer).
async function commentOutcome(pg, view) {
  const box = view.locator('.doc-thread .doc-composer-input');
  try {
    await box.waitFor({ state: 'visible', timeout: 1500 });
    return 'composer opened';
  } catch (e) {
    const toasts = await pg.locator('#toasts .toast-text').allTextContents();
    return `no composer, toast: ${toasts.join(' | ') || 'none'}`;
  }
}
// Writes a comment in the open composer and sends it, then waits for the server to have it.
// Sends the text in the open comment box: Enter on a desktop, and the Comment button on a phone, where Enter makes a new line
// (A.enterSends in util.js).
async function sendFromBox(pg, view) {
  if (await pg.evaluate(() => window.A.touchInput())) {
    // A tap soon after a long press is taken as the end of the press, and gets no click (docview.js, suppress), so the box waits a moment.
    await sleep(500);
    return view.locator('.doc-thread .doc-composer-actions .btn.primary', { hasText: 'Comment' }).tap();
  }
  return pg.keyboard.press('Enter');
}
async function sendComposer(pg, doc, view, text) {
  await view.locator('.doc-thread .doc-composer-input').fill(text);
  await sendFromBox(pg, view);
  await until(async () => (await view.locator('.doc-thread .doc-comment-text').count()) === 1, 'the comment box shows ' + text);
  await saved(pg, doc.id);
}

test('comments on a picture: the toolbar Comment, the right-click menu and the picture\'s own button each make a picture comment', async () => {
  const doc = await newDoc('Picture comment check');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pasteImage(pg, doc.id);
    await until(async () => (await view.locator('figure.doc-img').count()) === 1, 'picture in the flow');
    await pictureLoaded(pg, doc.id);
    await saved(pg, doc.id);
    const picBid = diskDoc(doc.id).blocks.find((b) => b.node.type === 'docImage').id;
    const outcome = {};

    // 1. The top toolbar's Comment, with the picture selected by a click on it.
    await view.locator('figure.doc-img img').click();
    await view.locator('[data-cmd="comment"]').click();
    outcome.toolbar = await commentOutcome(pg, view);
    if (outcome.toolbar === 'composer opened') {
      await sendComposer(pg, doc, view, 'toolbar note');
      await pg.keyboard.press('Escape');
    }
    await until(() => view.locator('.doc-thread').isHidden(), 'the box closes');

    // 2. The right-click menu on the picture: Add comment.
    await rightClick(view.locator('figure.doc-img img'));
    await until(() => menuLoc(pg).isVisible(), 'picture menu');
    const menu = await pg.locator('.doc-menu [data-act]').evaluateAll((els) => els.map((e) => e.dataset.act));
    if (menu.includes('add-comment')) {
      await pg.locator('.doc-menu [data-act="add-comment"]').click();
      outcome.menu = await commentOutcome(pg, view);
      if (outcome.menu === 'composer opened') await sendComposer(pg, doc, view, 'menu note');
    } else {
      outcome.menu = `no Add comment in the picture menu (items: ${menu.join(' ')})`;
      await pg.keyboard.press('Escape');
    }
    await until(() => view.locator('.doc-thread').isHidden(), 'the box closes after the menu', 5000).catch(async () => {
      await pg.keyboard.press('Escape');
    });

    // 3. The picture's own Comment button (its tools, shown on hover).
    await view.locator('figure.doc-img .doc-img-frame').first().hover();
    const own = view.locator('figure.doc-img .doc-pic-tool', { hasText: 'Comment' });
    if (await own.count()) {
      await own.first().click();
      outcome.button = await commentOutcome(pg, view);
      if (outcome.button === 'composer opened') await sendComposer(pg, doc, view, 'button note');
    } else {
      outcome.button = 'no Comment button on the picture';
    }

    const saidOk = { toolbar: 'composer opened', menu: 'composer opened', button: 'composer opened' };
    assert.deepEqual(outcome, saidOk, 'each entry point opens the composer for the picture');
    // On the server: three comments, each on the picture as a whole (no pin), by the owner.
    const onPic = Object.values(diskDoc(doc.id).comments).filter((r) => r.anchor && r.anchor.block === picBid);
    assert.equal(onPic.length, 3, 'three comments are on the picture');
    assert.ok(onPic.every((r) => r.anchor.x === undefined), 'whole-picture comments have no pin');
    await shot(pg, 'docs-picture-comment-entry.png');
  } finally {
    await closeContext(c);
  }
});

test('pins on a picture: Pin a comment puts a numbered pin where you click, a click on a pin opens its box, and reply, resolve and reload keep them', async () => {
  const doc = await newDoc('Pin check');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pasteImage(pg, doc.id);
    await until(async () => (await view.locator('figure.doc-img').count()) === 1, 'picture in the flow');
    await pictureLoaded(pg, doc.id);
    // A comment straight after the picture is put in: it goes out in the same batch, after the picture.
    const frame = view.locator('figure.doc-img .doc-img-frame');
    const box = await view.locator('figure.doc-img img').boundingBox();
    const at = (fx, fy) => ({ x: box.x + box.width * fx, y: box.y + box.height * fy });
    const pinTool = view.locator('figure.doc-img .doc-pic-tool', { hasText: 'Pin' });
    const pinAt = async (fx, fy, text) => {
      await frame.hover();
      await pinTool.click();
      await until(async () => (await view.locator('figure.doc-img.pinning').count()) === 1, 'pin mode is on');
      const p = at(fx, fy);
      await pg.mouse.click(p.x, p.y);
      await view.locator('.doc-thread .doc-composer-input').waitFor({ state: 'visible' });
      await sendComposer(pg, doc, view, text);
      await pg.keyboard.press('Escape');
      await until(() => view.locator('.doc-thread').isHidden(), 'the box closes');
      return p;
    };

    const first = await pinAt(0.3, 0.4, 'first pin');
    assert.equal(await view.locator('figure.doc-img.pinning').count(), 0, 'pin mode ends after the pin');
    await until(async () => (await view.locator('.doc-pic-pins .doc-pin').count()) === 1, 'the first pin shows');
    const m1 = view.locator('.doc-pic-pins .doc-pin').first();
    assert.equal(await m1.textContent(), '1');
    assert.equal(await m1.getAttribute('aria-label'), 'Comment pin 1, Morgan');
    const c1 = await m1.boundingBox();
    assert.ok(Math.abs(c1.x + c1.width / 2 - first.x) < 4 && Math.abs(c1.y + c1.height / 2 - first.y) < 4, 'the marker is where the click was');
    await pinAt(0.7, 0.6, 'second pin');
    await until(async () => (await view.locator('.doc-pic-pins .doc-pin').count()) === 2, 'the second pin shows');
    assert.deepEqual(await view.locator('.doc-pic-pins .doc-pin').allTextContents(), ['1', '2']);

    // The saved pins: where they are, and no marker in the doc's content.
    await saved(pg, doc.id);
    const saved1 = diskDoc(doc.id).comments;
    const pinsOnDisk = Object.values(saved1).filter((r) => r.anchor && r.anchor.x !== undefined);
    assert.equal(pinsOnDisk.length, 2, 'two pins are saved');
    assert.ok(Math.abs(pinsOnDisk[0].anchor.x - 0.3) < 0.01 && Math.abs(pinsOnDisk[0].anchor.y - 0.4) < 0.01, 'the first pin is saved where it was put');
    assert.ok(!JSON.stringify(diskDoc(doc.id).blocks).includes('doc-pin'), 'no marker is saved in the doc');

    // A right-click on the picture at a spot: Add comment here pins there, as the third.
    await view.locator('figure.doc-img img').click({ button: 'right', position: { x: box.width * 0.5, y: box.height * 0.2 } });
    await until(() => menuLoc(pg).isVisible(), 'picture menu');
    await pg.locator('.doc-menu [data-act="add-comment-here"]').click();
    await view.locator('.doc-thread .doc-quote').waitFor({ state: 'visible' });
    assert.equal(await view.locator('.doc-thread .doc-quote').textContent(), 'On pin 3 of the picture');
    await sendComposer(pg, doc, view, 'third pin');
    await pg.keyboard.press('Escape');
    await until(async () => (await view.locator('.doc-pic-pins .doc-pin').count()) === 3, 'the third pin shows');
    const third = await view.locator('.doc-pic-pins .doc-pin').nth(2).boundingBox();
    assert.ok(Math.abs(third.x + third.width / 2 - (box.x + box.width * 0.5)) < 4, 'Add comment here puts the pin at the spot');

    // A click on the second pin opens its box, which says where it is. Reply, then resolve: the pin dims.
    await view.locator('.doc-pic-pins .doc-pin').nth(1).click();
    await view.locator('.doc-thread').waitFor({ state: 'visible' });
    assert.equal(await view.locator('.doc-thread .doc-quote').textContent(), 'On pin 2 of the picture');
    assert.equal(await view.locator('.doc-thread .doc-comment-text').textContent(), 'second pin');
    const replyBox = view.locator('.doc-thread .doc-reply-form textarea');
    await replyBox.fill('Good spot');
    await replyBox.press('Enter');
    await until(async () => (await view.locator('.doc-thread .doc-reply').count()) === 1, 'the reply shows in the pin box');
    await view.locator('.doc-thread button', { hasText: 'Resolve' }).click();
    await until(async () => ((await view.locator('.doc-pic-pins .doc-pin').nth(1).getAttribute('class')) || '').includes('resolved'), 'the pin dims when resolved');
    await saved(pg, doc.id);
    await pg.keyboard.press('Escape');
    await until(() => view.locator('.doc-thread').isHidden(), 'the box closes');

    // Delete the third pin: its marker goes with it.
    await view.locator('.doc-pic-pins .doc-pin').nth(2).click();
    await view.locator('.doc-thread button', { hasText: 'Delete' }).click();
    await until(async () => (await view.locator('.doc-pic-pins .doc-pin').count()) === 2, 'the deleted pin goes');
    await saved(pg, doc.id);

    // After a reload the pins are back, numbered the same, and the resolved one is still dimmed.
    await pg.reload({ waitUntil: 'load' });
    await pg.locator('#project-list .proj[data-project="anvil"]').waitFor({ state: 'attached' });
    await openFromDrawer(pg, doc.id);
    await until(async () => (await view.locator('.doc-pic-pins .doc-pin').count()) === 2, 'the pins are back after a reload');
    assert.deepEqual(await view.locator('.doc-pic-pins .doc-pin').allTextContents(), ['1', '2']);
    assert.match(await view.locator('.doc-pic-pins .doc-pin').nth(1).getAttribute('class'), /resolved/);
    await shot(pg, 'docs-picture-pins.png');
  } finally {
    await closeContext(c);
  }
});

test('comments on a GIF and on a video: the same tools, dots and pins; a pin never covers the video\'s controls strip', async () => {
  const doc = await newDoc('Moving picture check');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();

    // The GIF (animated): a whole-picture comment from its tool, then a pin from the Pin tool.
    await pasteFile(pg, doc.id, GIF_B64, 'anim.gif', 'image/gif');
    await until(async () => (await view.locator('figure.doc-img').count()) === 1, 'the GIF is in the flow');
    await pictureLoaded(pg, doc.id);
    assert.equal(await view.locator('figure.doc-img.doc-img-animated').count(), 1, 'the GIF is animated');
    await view.locator('figure.doc-img .doc-img-frame').hover();
    await view.locator('figure.doc-img .doc-pic-tool', { hasText: 'Comment' }).click();
    assert.equal(await commentOutcome(pg, view), 'composer opened');
    assert.equal(await view.locator('.doc-thread .doc-quote').textContent(), 'On the picture');
    await sendComposer(pg, doc, view, 'a GIF note');
    await pg.keyboard.press('Escape');
    await until(() => view.locator('.doc-thread').isHidden(), 'the box closes');
    await until(async () => (await view.locator('figure.doc-img .doc-pic-dots .doc-dot').count()) === 1, 'the GIF has its dot');

    await view.locator('figure.doc-img .doc-img-frame').hover();
    await view.locator('figure.doc-img .doc-pic-tool', { hasText: 'Pin' }).click();
    const gifBox = await view.locator('figure.doc-img img').boundingBox();
    await pg.mouse.click(gifBox.x + gifBox.width * 0.5, gifBox.y + gifBox.height * 0.5);
    await sendComposer(pg, doc, view, 'a GIF pin');
    await pg.keyboard.press('Escape');
    await until(async () => (await view.locator('figure.doc-img .doc-pic-pins .doc-pin').count()) === 1, 'the GIF pin shows');
    assert.equal(await view.locator('figure.doc-img .doc-pic-pins .doc-pin').textContent(), '1');

    // The video: the Comment and Pin buttons are in its bar. A whole-video comment, then a pin high on the picture.
    await pasteFile(pg, doc.id, WEBM_B64, 'clip.webm', 'video/webm');
    await until(async () => (await view.locator('figure.doc-video').count()) === 1, 'the video is in the flow');
    await until(() => view.locator('figure.doc-video video').evaluate((v) => v.readyState >= 1), 'the video has its size');
    const bar = view.locator('figure.doc-video .doc-video-bar');
    await bar.locator('.doc-pic-tool', { hasText: 'Comment' }).click();
    assert.equal(await commentOutcome(pg, view), 'composer opened');
    assert.equal(await view.locator('.doc-thread .doc-quote').textContent(), 'On the video');
    await sendComposer(pg, doc, view, 'a video note');
    await pg.keyboard.press('Escape');
    await until(() => view.locator('.doc-thread').isHidden(), 'the box closes');
    await until(async () => (await view.locator('figure.doc-video .doc-pic-dots .doc-dot').count()) === 1, 'the video has its dot');

    await bar.locator('.doc-pic-tool', { hasText: 'Pin' }).click();
    const vbox = await view.locator('figure.doc-video video').boundingBox();
    // The strip under the controls: a click there is for the player, not a pin.
    await pg.mouse.click(vbox.x + vbox.width * 0.5, vbox.y + vbox.height - 10);
    assert.equal(await view.locator('.doc-thread').isHidden(), true, 'a click on the controls strip places no pin');
    assert.equal(await view.locator('figure.doc-video.pinning').count(), 1, 'pin mode waits for a click above the strip');
    await pg.mouse.click(vbox.x + vbox.width * 0.4, vbox.y + vbox.height * 0.3);
    await sendComposer(pg, doc, view, 'a video pin');
    await pg.keyboard.press('Escape');
    await until(async () => (await view.locator('figure.doc-video .doc-pic-pins .doc-pin').count()) === 1, 'the video pin shows');
    // Above the strip, the marker is on the video; in the strip, the video's own control gets the press.
    const hit = await pg.evaluate(({ x, y }) => {
      const e = document.elementFromPoint(x, y);
      return e ? e.className || e.tagName : null;
    }, { x: vbox.x + vbox.width * 0.5, y: vbox.y + vbox.height - 8 });
    assert.ok(!String(hit).includes('doc-pin'), 'no marker in the controls strip: ' + hit);
    const paused = await view.locator('figure.doc-video video').evaluate((v) => v.paused);
    assert.equal(paused, true, 'the pin press did not start the video');
    await saved(pg, doc.id);
    const vid = diskDoc(doc.id).blocks.map((b) => b.node).find((n) => n.type === 'video');
    assert.ok(vid && vid.attrs.asset, 'the video block is saved');
    const pinOnVideo = Object.values(diskDoc(doc.id).comments).find((r) => r.anchor && r.anchor.block && r.anchor.x !== undefined && r.anchor.block === diskDoc(doc.id).blocks.find((b) => b.node.type === 'video').id);
    assert.ok(pinOnVideo && Math.abs(pinOnVideo.anchor.y - 0.3) < 0.01, 'the video pin is saved at its spot');
  } finally {
    await closeContext(c);
  }
});

test('a comment from the PM on a picture: its dot shows, and its pin is numbered on the picture where the PM put it', async () => {
  const doc = await newDoc('PM picture comment');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pasteImage(pg, doc.id);
    await until(async () => (await view.locator('figure.doc-img').count()) === 1, 'picture in the flow');
    await pictureLoaded(pg, doc.id);
    await saved(pg, doc.id);
    const picBid = diskDoc(doc.id).blocks.find((b) => b.node.type === 'docImage').id;

    // The PM comments on the whole picture, then pins a point of it.
    await pm(doc.id, 'comment', { text: 'Whole picture: lovely light', ref: picBid });
    await until(async () => (await view.locator('figure.doc-img .doc-pic-dots .doc-dot.pm').count()) === 1, 'the PM dot shows on the picture');
    const made = await pm(doc.id, 'comment', { text: 'PM: this corner is dark', ref: picBid, x: 0.25, y: 0.75 });
    assert.ok(made.ref, 'the PM pinned a comment');
    await until(async () => (await view.locator('figure.doc-img .doc-pic-pins .doc-pin.pm').count()) === 1, 'the PM pin shows');
    const marker = view.locator('figure.doc-img .doc-pic-pins .doc-pin.pm');
    assert.equal(await marker.textContent(), '1');
    assert.equal(await marker.getAttribute('aria-label'), 'Comment pin 1, PM');
    const style = await marker.evaluate((el) => ({ left: el.style.left, top: el.style.top }));
    assert.deepEqual(style, { left: '25%', top: '75%' });
    // Its box says where it is, and the PM chip is on it.
    await marker.click();
    await view.locator('.doc-thread .doc-chip.pm').first().waitFor({ state: 'visible' });
    assert.equal(await view.locator('.doc-thread .doc-quote').textContent(), 'On pin 1 of the picture');
    await pg.keyboard.press('Escape');
    await until(() => view.locator('.doc-thread').isHidden(), 'Escape closes the box');
  } finally {
    await closeContext(c);
  }
});

test('phone (390x800): Pin a comment on a picture by a tap places the pin, with no sideways scroll', async () => {
  const doc = await newDoc('Phone pin');
  const c = await openPage('phone', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).tap();
    await pasteImage(pg, doc.id);
    await until(async () => (await view.locator('figure.doc-img').count()) === 1, 'picture in the flow');
    await pictureLoaded(pg, doc.id);
    await saved(pg, doc.id);
    const box = await view.locator('figure.doc-img img').boundingBox();
    // The picture's tools show on a touch screen; the buttons are 44 px or more.
    const pinTool = view.locator('figure.doc-img .doc-pic-tool', { hasText: 'Pin' });
    const tb = await pinTool.boundingBox();
    assert.ok(tb.width >= 44 && tb.height >= 44, `the Pin tool is a 44 px target: ${JSON.stringify(tb)}`);
    await pinTool.tap();
    await until(async () => (await view.locator('figure.doc-img.pinning').count()) === 1, 'pin mode on the phone');
    await pg.touchscreen.tap(box.x + box.width * 0.6, box.y + box.height * 0.35);
    await view.locator('.doc-thread .doc-composer-input').waitFor({ state: 'visible' });
    await sendComposer(pg, doc, view, 'phone pin');
    await view.locator('.doc-title').tap();
    await until(() => view.locator('.doc-thread').isHidden(), 'a tap outside closes the box');
    await until(async () => (await view.locator('figure.doc-img .doc-pic-pins .doc-pin').count()) === 1, 'the phone pin shows');
    assert.equal(await view.locator('figure.doc-img .doc-pic-pins .doc-pin').textContent(), '1');
    const sw = await pg.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(sw <= PHONE.width, `no sideways scroll: ${sw} px`);
    await shot(pg, 'docs-phone-pin.png');
  } finally {
    await closeContext(c);
  }
});

test('right-click menu: text items, selection items, picture items, Escape, and Insert > Checklist', async () => {
  const doc = await newDoc('Menu check');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('Some words to right click');
    const menuItems = () => pg.locator('.doc-menu [data-act]').evaluateAll((els) => els.map((e) => e.dataset.act));

    // On text with nothing selected: the clipboard and insert groups; Cut and Copy are off.
    await rightClick(blockOf(pg, doc.id, 0));
    await until(() => menuLoc(pg).isVisible(), 'menu visible');
    const names = await menuItems();
    for (const act of ['cut', 'copy', 'paste', 'paste-plain', 'select-all', 'insert-image', 'insert-task', 'insert-h1', 'insert-h2', 'insert-h3', 'insert-table']) {
      assert.ok(names.includes(act), `menu has ${act}: ${names.join(' ')}`);
    }
    assert.equal(await pg.locator('.doc-menu [data-act="cut"]').isDisabled(), true, 'Cut is off with no selection');
    assert.equal(await pg.locator('.doc-menu [data-act="copy"]').isDisabled(), true, 'Copy is off with no selection');
    assert.equal(await pg.locator('.doc-menu [data-act="highlight"]').count(), 0, 'no highlight row without a selection');
    await pg.keyboard.press('Escape');
    await until(async () => (await pg.locator('.doc-menu').count()) === 0, 'Escape closes the menu');
    assert.equal(await pg.evaluate(() => document.activeElement.classList.contains('ProseMirror')), true, 'the editor has the focus back');

    // A word selected: highlight colours and Add comment appear, and they work.
    // A double-click on the first word selects it.
    await blockOf(pg, doc.id, 0).dblclick({ position: { x: 10, y: 8 } });
    await rightClick(blockOf(pg, doc.id, 0));
    await until(() => menuLoc(pg).isVisible(), 'menu with a selection');
    const selNames = await menuItems();
    assert.ok(selNames.includes('highlight') && selNames.includes('add-comment'), 'selection items: ' + selNames.join(' '));
    assert.equal(await pg.locator('.doc-menu [data-act="highlight"]').count(), 4, 'four colour dots');
    assert.equal(await pg.locator('.doc-menu [data-act="cut"]').isDisabled(), false, 'Cut is on with a selection');
    await pg.locator('.doc-menu [data-act="add-comment"]').click();
    await view.locator('.doc-thread .doc-composer-input').waitFor({ state: 'visible' });
    await pg.keyboard.press('Escape');
    await until(() => view.locator('.doc-thread').isHidden(), 'Escape closes the comment box');
    assert.equal(await editorOf(pg, doc.id).locator('span.doc-comment').count(), 0, 'Escape on a new comment takes its mark away');

    await rightClick(blockOf(pg, doc.id, 0));
    await pg.locator('.doc-menu [data-act="highlight"]').first().click();
    await until(async () => (await editorOf(pg, doc.id).locator('mark[data-color]').count()) === 1, 'highlight from the menu');

    // A new empty line, then Insert > Checklist from its menu.
    await blockOf(pg, doc.id, 0).click();
    await pg.keyboard.press('End');
    await pg.keyboard.press('Enter');
    await rightClick(blockOf(pg, doc.id, 1));
    await pg.locator('.doc-menu [data-act="insert-task"]').click();
    await until(async () => (await editorOf(pg, doc.id).locator('ul[data-type="taskList"]').count()) === 1, 'checklist inserted');

    // On a picture: the picture items. Escape closes.
    await pasteImage(pg, doc.id);
    await until(async () => (await view.locator('figure.doc-img').count()) === 1, 'picture pasted');
    await pictureLoaded(pg, doc.id);
    await rightClick(view.locator('figure.doc-img img'));
    await until(() => menuLoc(pg).isVisible(), 'picture menu');
    const picNames = await menuItems();
    for (const act of ['img-draw', 'img-copy', 'img-replace', 'img-delete']) assert.ok(picNames.includes(act), `picture menu has ${act}`);
    await pg.keyboard.press('Escape');
    await until(async () => (await pg.locator('.doc-menu').count()) === 0, 'Escape closes the picture menu');
    await saved(pg, doc.id);
    assert.equal(diskDoc(doc.id).blocks.map((b) => b.node).filter((n) => n.type === 'taskList').length, 1, 'the checklist is saved');
  } finally {
    await closeContext(c);
  }
});

test('phone (390x800): a long press opens the menu, its rows are 44 px tall or more, and a moving finger cancels it', async () => {
  const doc = await newDoc('Phone check');
  const c = await openPage('phone', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).tap();
    await pg.keyboard.type('Hold this line');
    await saved(pg, doc.id);
    const target = blockOf(pg, doc.id, 0);
    const b = await target.boundingBox();
    const cdp = await c.ctx.newCDPSession(pg);
    const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });

    // A finger that moves away first: no menu.
    await touch('touchStart', [{ x: b.x + 20, y: b.y + b.height / 2 }]);
    await touch('touchMove', [{ x: b.x + 90, y: b.y + b.height / 2 }]);
    await sleep(700);
    await touch('touchEnd', []);
    assert.equal(await pg.locator('.doc-menu').count(), 0, 'a moving finger does not open the menu');

    // A finger held still: the menu opens.
    await touch('touchStart', [{ x: b.x + 20, y: b.y + b.height / 2 }]);
    await until(() => pg.locator('.doc-menu').isVisible(), 'the long press opens the menu', 3000).catch(async (e) => {
      await touch('touchEnd', []);
      throw e;
    });
    await touch('touchEnd', []);
    await pg.locator('.doc-menu [role="menuitem"]').first().waitFor({ state: 'visible' });

    // The rows: the buttons and the colour rows (the colour dots inside a row are smaller, the row is the touch target).
    const rows = await pg.locator('.doc-menu .doc-menu-item, .doc-menu .doc-menu-row').evaluateAll((els) => els.map((e) => ({ name: e.dataset.act || e.textContent.trim(), h: e.getBoundingClientRect().height })));
    assert.ok(rows.length >= 8, 'the menu has its items: ' + rows.length);
    for (const r of rows) assert.ok(r.h >= 44, `${r.name} is ${r.h} px tall; rows must be 44 or more`);
    const menuBox = await pg.locator('.doc-menu').boundingBox();
    assert.ok(menuBox.x >= 0 && menuBox.x + menuBox.width <= PHONE.width + 0.5, 'the menu fits the width');
    assert.ok(menuBox.y >= 0 && menuBox.y + menuBox.height <= PHONE.height + 0.5, 'the menu fits the height');
    await shot(pg, 'docs-09-phone-menu.png');
    await pg.keyboard.press('Escape');
    await until(async () => (await pg.locator('.doc-menu').count()) === 0, 'Escape closes the phone menu');
    assert.equal(await view.isVisible(), true);
  } finally {
    await closeContext(c);
  }
});

test('phone (390x800): a long press on a word offers Add comment; the dot opens its box on a tap, and the box fits the phone', async () => {
  const doc = await newDoc('Phone comment');
  const c = await openPage('phone', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).tap();
    await pg.keyboard.type('Hold this line');
    await saved(pg, doc.id);
    const b = await blockOf(pg, doc.id, 0).boundingBox();
    const cdp = await c.ctx.newCDPSession(pg);
    const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });

    // A finger held still on the words: the same menu as on the desktop, with Add comment for the word under the finger.
    await touch('touchStart', [{ x: b.x + 20, y: b.y + b.height / 2 }]);
    await until(() => pg.locator('.doc-menu').isVisible(), 'the long press opens the menu', 3000).catch(async (e) => {
      await touch('touchEnd', []);
      throw e;
    });
    await touch('touchEnd', []);
    await pg.locator('.doc-menu [data-act="add-comment"]').click();
    const input = view.locator('.doc-thread .doc-composer-input');
    await input.waitFor({ state: 'visible' });
    assert.equal(await view.locator('.doc-thread .doc-quote').textContent(), 'Hold', 'the word under the finger');
    await input.fill('phone note');
    await sendFromBox(pg, view);
    await until(async () => (await editorOf(pg, doc.id).locator('span.doc-dot').count()) === 1, 'the dot shows on the phone');
    await saved(pg, doc.id);

    // The box is on the sheet and inside the phone's width.
    const sheet = await view.locator('.doc-page').boundingBox();
    const box = await view.locator('.doc-thread').boundingBox();
    assert.ok(box.x >= sheet.x - 0.5 && box.x + box.width <= sheet.x + sheet.width + 0.5, `the box fits the sheet: ${JSON.stringify(box)}`);
    assert.ok(box.x >= 0 && box.x + box.width <= PHONE.width + 0.5, 'the box fits the phone width');
    const sw = await pg.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(sw <= PHONE.width, `no sideways scroll: ${sw} px`);
    await shot(pg, 'docs-08-phone-box.png');

    // A tap outside closes the box; a tap on the dot opens it again.
    await view.locator('.doc-title').tap();
    await until(() => view.locator('.doc-thread').isHidden(), 'a tap outside closes the box');
    // A second tap straight after the first can read as a double tap, which makes no click: a short pause between them.
    await sleep(700);
    await editorOf(pg, doc.id).locator('span.doc-dot').tap();
    await view.locator('.doc-thread').waitFor({ state: 'visible' });
    await view.locator('.doc-title').tap();
    await until(() => view.locator('.doc-thread').isHidden(), 'the box closes again');
  } finally {
    await closeContext(c);
  }
});

test('no clipping at 320, 390, 700, 920 and 1280 px, with a long word, a table, a picture and a comment', async () => {
  const doc = await newDoc('Narrow check');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    const LONG = 'A'.repeat(70) + 'supercalifragilisticexpialidocious'.repeat(2);
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type(LONG);
    // Select by characters, not by line: the word wraps over several lines, and Home stops at each wrap.
    for (let i = 0; i < LONG.length; i += 1) await pg.keyboard.press('Shift+ArrowLeft');
    await view.locator('[data-cmd="comment"]').click();
    await view.locator('.doc-thread .doc-composer-input').fill('x'.repeat(120) + ' and then some');
    await pg.keyboard.press('Enter');
    await pg.keyboard.press('End');
    await pg.keyboard.press('Enter');
    await view.locator('[data-cmd="table"]').click();
    await pg.keyboard.type('cell words');
    await pasteImage(pg, doc.id);
    await until(async () => (await view.locator('figure.doc-img').count()) === 1, 'picture in the doc');
    await pictureLoaded(pg, doc.id);
    await until(async () => (await editorOf(pg, doc.id).locator('table').count()) === 1, 'table in the doc');
    await saved(pg, doc.id);

    for (const width of [320, 390, 700, 920, 1280]) {
      await pg.setViewportSize({ width, height: 800 });
      await frames(pg);
      await frames(pg);

      const layout = await pg.evaluate((sel) => {
        const vw = window.innerWidth;
        const out = { vw, sw: document.documentElement.scrollWidth, bad: [], menuOpen: false };
        const shown = (el) => el.getClientRects().length > 0;
        const check = (label, el) => {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && (r.left < -0.5 || r.right > vw + 0.5)) out.bad.push(`${label} ${Math.round(r.left)}..${Math.round(r.right)}`);
        };
        const root = document.querySelector(sel);
        if (!root) return out;
        check('page', root.querySelector('.doc-page'));
        check('title', root.querySelector('.doc-title'));
        root.querySelectorAll('.doc-toolbar button').forEach((b, i) => { if (shown(b)) check('toolbar button ' + i, b); });
        root.querySelectorAll('.doc-dot').forEach((d, i) => { if (shown(d)) check('dot ' + i, d); });
        // The box of an open comment stays on the sheet: inside its left and right edges, at every width.
        const th = root.querySelector('.doc-thread');
        const sheet = root.querySelector('.doc-page');
        if (shown(th)) {
          check('comment box', th);
          const sb = sheet.getBoundingClientRect();
          const tb = th.getBoundingClientRect();
          if (tb.left < sb.left - 0.5 || tb.right > sb.right + 0.5) out.bad.push(`comment box ${Math.round(tb.left)}..${Math.round(tb.right)} runs off the sheet ${Math.round(sb.left)}..${Math.round(sb.right)}`);
        }
        root.querySelectorAll('.ProseMirror figure.doc-img').forEach((f, i) => check('picture ' + i, f));
        root.querySelectorAll('.ProseMirror .tableWrapper').forEach((t, i) => check('table ' + i, t));
        root.querySelectorAll('.ProseMirror > p, .ProseMirror > h2').forEach((p, i) => check('block ' + i, p));
        return out;
      }, `.doc-view[data-doc="${doc.id}"]`);
      assert.ok(layout.sw <= layout.vw, `the page is ${layout.sw} px wide in a ${layout.vw} px window`);
      assert.deepEqual(layout.bad, [], `at ${width} px, these run off the window`);

      // The menu, opened on the long word, stays in the window too.
      await rightClick(blockOf(pg, doc.id, 0));
      await until(() => menuLoc(pg).isVisible(), 'menu at ' + width);
      const m = await menuLoc(pg).boundingBox();
      assert.ok(m.x >= 0 && m.x + m.width <= width + 0.5, `the menu fits ${width} px: ${JSON.stringify(m)}`);
      await pg.keyboard.press('Escape');
      await until(async () => (await pg.locator('.doc-menu').count()) === 0, 'menu closed at ' + width);
      if (width === 390) await shot(pg, 'docs-10-phone-layout.png');
    }
    await shot(pg, 'docs-11-desktop-layout.png');
  } finally {
    await closeContext(c);
  }
});

test('export: the doc becomes a Wrappit page, with a toast, and the stub saw the publish', async () => {
  const doc = await newDoc('Export check');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('Export this page');
    await saved(pg, doc.id);
    await view.locator('[data-cmd="export"]').click();
    await pg.locator('.doc-menu [data-act="export"]').click();
    await until(async () => (await pg.locator('#toasts').textContent()).includes('Page published'), 'the export toast', 15000);
    const pagesFile = path.join(mock.home, 'docs', doc.id, '.wrappit', 'test-pages.json');
    const pages = await until(() => fs.existsSync(pagesFile) && JSON.parse(fs.readFileSync(pagesFile, 'utf8')), 'the stub saw a publish');
    assert.ok(pages.some((p) => p.folder === path.join(mock.home, 'docs', doc.id, 'export')), 'the publish was of the export folder');
    const html = fs.readFileSync(path.join(mock.home, 'docs', doc.id, 'export', 'index.html'), 'utf8');
    assert.ok(html.includes('Export this page') && !/<script/i.test(html), 'the page holds the text and no script');
    await shot(pg, 'docs-12-export.png');
  } finally {
    await closeContext(c);
  }
});

test('Electron: the doc opens from the drawer, typing saves, and right-click shows the doc menu', async () => {
  const doc = await newDoc('Electron check');
  const pg = await launchElectron();
  try {
    await openFromDrawer(pg, doc.id);
    await until(async () => (await pg.locator(`#tabbar .tab[data-id="${doc.id}"]`).count()) === 1, 'Electron doc tab');
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('Typed in Electron');
    await until(async () => (await getDoc(doc.id)).blocks.some((b) => textOf(b.node) === 'Typed in Electron'), 'the typing reached the server', 10000);
    await saved(pg, doc.id);
    await rightClick(blockOf(pg, doc.id, 0));
    await until(() => menuLoc(pg).isVisible(), 'Electron doc menu');
    assert.ok(await pg.locator('.doc-menu [data-act="paste"]').count() === 1, 'the menu has Paste');
    await pg.keyboard.press('Escape');
    await until(async () => (await pg.locator('.doc-menu').count()) === 0, 'Escape closes the Electron menu');
    await shot(pg, 'docs-13-electron.png');
  } finally {
    await electronApp.close().catch(() => {});
    electronApp = null;
  }
});

test('Electron: a linked folder has Open in Files, and the app refuses a path that is not a full one', async () => {
  const doc = await newDoc('Open in Files check');
  await api('POST', `/api/docs/${doc.id}/folders`, { path: '/home/user/Pictures/trip', label: 'Trip photos' });
  const pg = await launchElectron();
  try {
    await openFromDrawer(pg, doc.id);
    await until(() => pg.locator('.dl-folder-files').isVisible(), 'Open in Files shows on the desktop', 8000);
    // Only the path check is run here; the file manager itself is not opened by the test.
    assert.equal(await pg.evaluate(() => window.anvil.openPath('relative/photos')), 'That is not a full folder path.', 'a relative path is refused');
  } finally {
    await electronApp.close().catch(() => {});
    electronApp = null;
  }
});

// ---- the chat beside a doc: the PM view moves into the doc's tab --------------------------------
// The window for the chat tests: the usual width, a shorter window.
const DOC_VIEWPORT = { width: 1280, height: 800 };
// The chat's aside: the one on the page (it sits in the doc's view while a doc tab is shown).
const chatOf = (pg) => pg.locator('aside.doc-chat');
// The chat's width, as the divider reports it (aria-valuenow).
const dividerWidth = async (pg) => Number(await pg.locator('.doc-chat-divider').getAttribute('aria-valuenow'));
// The id of the doc whose tab holds the PM view, or null when the PM view sits in its own tab.
const chatHostDoc = (pg) => pg.evaluate(() => {
  const slot = document.getElementById('view-pm') ? document.getElementById('view-pm').closest('.doc-chat .doc-chat-slot') : null;
  const view = slot ? slot.closest('.doc-view') : null;
  return view ? view.dataset.doc : null;
});
// Whether the PM view is in #views, where the PM tab keeps it.
const pmViewInViews = (pg) => pg.evaluate(() => document.getElementById('views').contains(document.getElementById('view-pm')));
// Two boxes (from boundingBox) share some area.
const boxRight = (b) => b.x + b.width;
const boxBottom = (b) => b.y + b.height;
const boxesOverlap = (a, b) => a.x < boxRight(b) - 0.5 && b.x < boxRight(a) - 0.5 && a.y < boxBottom(b) - 0.5 && b.y < boxBottom(a) - 0.5;
// The PM tab is the one shown, and the PM view is back in #views (no doc holds the chat).
async function pmTabShown(pg) {
  assert.equal(await pg.locator('#tab-pm').getAttribute('aria-selected'), 'true', 'the PM tab is selected');
  assert.equal(await pg.evaluate(() => document.querySelectorAll('#view-pm').length), 1, 'one PM view on the page');
  assert.equal(await pmViewInViews(pg), true, 'the PM view is back in #views');
  assert.equal(await chatHostDoc(pg), null, 'no doc holds the chat');
}
// Sends a line from the message box (the same box in the chat and in the PM tab), and waits until the PM was sent it.
async function sendPm(pg, text) {
  const sendsBefore = mock.seen.pmSends.length;
  await pg.locator('#pm-input').fill(text);
  await pg.locator('#pm-send').click();
  await until(() => mock.seen.pmSends.length === sendsBefore + 1 && mock.seen.pmSends.at(-1).text === text, 'the PM was sent: ' + text, 5000);
}
// The bubbles in the PM view's transcript with this text: the owner's (owner) or the PM's (pm).
const bubbleWith = (pg, text, who = 'owner') => pg.locator(`#view-pm .transcript .bubble.${who}`, { hasText: text });
// A short random line, so each test can find its own message in the transcript.
const uniqueLine = (words) => `${words} ${crypto.randomBytes(3).toString('hex')}`;

test('a doc tab shows the chat beside the doc, with the one PM view inside the chat', async () => {
  const seed = await seededDoc();
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, seed.id);
    const view = viewOf(pg, seed.id);
    assert.equal(await view.locator('.doc-body > .doc-main').count(), 1, 'the doc column is in the doc body');
    assert.equal(await view.locator('.doc-body > aside.doc-chat').count(), 1, 'the chat is beside the doc column in the doc body');
    const chat = chatOf(pg);
    assert.equal(await chat.isVisible(), true, 'the chat is shown beside the doc');
    assert.equal(await chat.getAttribute('data-collapsed'), 'false', 'the chat is not hidden');

    assert.equal(await pg.evaluate(() => document.querySelectorAll('#view-pm').length), 1, 'exactly one PM view on the page');
    assert.equal(await chatHostDoc(pg), seed.id, 'the PM view sits in the chat of this doc');
    assert.equal(await chat.locator('.doc-chat-slot #view-pm').count(), 1, 'the PM view is in the chat slot');
    assert.equal(await chat.locator('#view-pm .transcript').count(), 1, 'the chat has the PM transcript');
    assert.equal(await chat.locator('#pm-input').isVisible(), true, 'the chat has the message box');
    assert.equal(await chat.locator('#pm-send').isVisible(), true, 'the chat has the Send button');

    // The doc column and the chat do not overlap: one is entirely to one side of the other.
    const main = await view.locator('.doc-main').boundingBox();
    const side = await chat.boundingBox();
    assert.ok(main.width > 0 && side.width > 0, 'both have a width');
    assert.ok(!boxesOverlap(main, side), `the doc and the chat overlap: doc ${JSON.stringify(main)}, chat ${JSON.stringify(side)}`);
    assert.ok(boxRight(side) <= DOC_VIEWPORT.width + 0.5, 'the chat is inside the window');
    await shot(pg, 'docs-15-chat-beside-doc.png');
  } finally {
    await closeContext(c);
  }
});

test('the chat and the PM tab are one conversation: a message sent from the doc shows in the PM tab', async () => {
  const seed = await seededDoc();
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, seed.id);
    const msg = uniqueLine('Chat from the doc');
    await sendPm(pg, msg);
    assert.equal(mock.seen.pmSends.at(-1).text, msg, 'the mock backend got the message from the chat');

    await until(async () => (await bubbleWith(pg, msg).count()) === 1, 'the message shows in the chat');
    await until(async () => (await bubbleWith(pg, 'echo: ' + msg, 'pm').count()) === 1, 'the PM reply shows in the chat', 5000);

    // The PM tab: its view moves back out of the chat, and the same transcript shows the same messages.
    await pg.locator('#tab-pm').click();
    await until(() => pmViewInViews(pg), 'the PM view is back in #views');
    assert.equal(await chatHostDoc(pg), null, 'the chat is not in the doc any more');
    assert.equal(await pg.locator('#view-pm').isVisible(), true, 'the PM tab shows its view');
    assert.equal(await bubbleWith(pg, msg).count(), 1, 'the message bubble is in the PM tab transcript');
    assert.equal(await bubbleWith(pg, 'echo: ' + msg, 'pm').count(), 1, 'the PM reply is in the PM tab transcript');
  } finally {
    await closeContext(c);
  }
});

test('the chat divider: a drag widens it, the arrow keys step it by 16 px, and the width survives a reload', async () => {
  const seed = await seededDoc();
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, seed.id);
    const divider = pg.locator('.doc-chat-divider');
    await divider.waitFor({ state: 'visible' });
    assert.equal(await divider.getAttribute('role'), 'separator', 'the divider is a separator');
    assert.equal(await divider.getAttribute('tabindex'), '0', 'the divider takes the keyboard');
    assert.equal(await dividerWidth(pg), 380, 'the chat starts at 380 px');

    // Drag the divider 80 px to the left: the chat grows by about that much.
    const b = await divider.boundingBox();
    const x = b.x + b.width / 2;
    const y = b.y + b.height / 2;
    await pg.mouse.move(x, y);
    await pg.mouse.down();
    await pg.mouse.move(x - 80, y, { steps: 10 });
    await pg.mouse.up();
    await until(async () => Math.abs((await dividerWidth(pg)) - 460) <= 4, 'the chat is about 460 px after the drag', 5000);
    const dragged = await dividerWidth(pg);
    const cssW = await chatOf(pg).evaluate((el) => parseFloat(getComputedStyle(el).getPropertyValue('--chat-w')));
    assert.equal(Math.round(cssW), dragged, 'the --chat-w variable on the chat holds the same width');
    // The renderer keeps its settings under the anvil. prefix, as JSON.
    await until(async () => (await pg.evaluate(() => JSON.parse(localStorage.getItem('anvil.docChat.width')))) === dragged, 'the width is saved in localStorage', 5000);

    // A reload keeps the width.
    await pg.reload({ waitUntil: 'load' });
    await pg.locator('#project-list .proj[data-project="anvil"]').waitFor({ state: 'attached' });
    await until(async () => (await editorOf(pg, seed.id).locator(':scope > h2').count()) === SECTIONS.length, 'doc sheet after reload');
    await until(async () => (await dividerWidth(pg)) === dragged, 'the width is kept after a reload', 5000);

    // The keyboard: ArrowRight takes 16 px off, ArrowLeft puts them back.
    const before = await dividerWidth(pg);
    await pg.locator('.doc-chat-divider').focus();
    await pg.keyboard.press('ArrowRight');
    await until(async () => (await dividerWidth(pg)) === before - 16, 'ArrowRight makes the chat 16 px narrower', 3000);
    assert.equal(await pg.locator('.doc-chat-divider').getAttribute('aria-valuenow'), String(before - 16));
    await pg.keyboard.press('ArrowLeft');
    await until(async () => (await dividerWidth(pg)) === before, 'ArrowLeft makes the chat 16 px wider again', 3000);
  } finally {
    await closeContext(c);
  }
});

test('hide and reopen the chat: the rail shows, the hidden state survives a reload, and the rail brings it back', async () => {
  const seed = await seededDoc();
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, seed.id);
    const chat = chatOf(pg);
    const rail = pg.locator('button.doc-chat-rail[aria-label="Show the Project Manager chat"]');
    await pg.locator('button.doc-chat-hide[aria-label="Hide chat"]').click();
    await until(async () => (await chat.getAttribute('data-collapsed')) === 'true', 'the chat is collapsed');
    // A hidden chat is not drawn at all (no box), or it is drawn with no width.
    const hiddenBox = await chat.boundingBox();
    assert.ok(hiddenBox === null || hiddenBox.width < 1, 'a hidden chat takes no width');
    assert.equal(await rail.isVisible(), true, 'the rail shows when the chat is hidden');

    // Reload: the chat is still hidden, and the rail is still there.
    await pg.reload({ waitUntil: 'load' });
    await pg.locator('#project-list .proj[data-project="anvil"]').waitFor({ state: 'attached' });
    await until(async () => (await chat.getAttribute('data-collapsed')) === 'true', 'the chat stays hidden after a reload', 5000);
    assert.equal(await rail.isVisible(), true, 'the rail shows after a reload');

    // The rail brings the chat back, with its message box.
    await rail.click();
    await until(async () => (await chat.getAttribute('data-collapsed')) === 'false', 'the rail reopens the chat', 5000);
    assert.equal(await chat.locator('#pm-input').isVisible(), true, 'the message box is back');
    assert.equal(await chatHostDoc(pg), seed.id, 'the PM view is still in the chat of the doc');
  } finally {
    await closeContext(c);
  }
});

test('the chat, the doc and a comment box fit at 920, 1280 and 1920 px, with no sideways scroll', async () => {
  const doc = await newDoc('Chat width check');
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    // Some words are started as a comment, so the comment box is open as well.
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('Words to comment on');
    await selectBlock(pg);
    await view.locator('[data-cmd="comment"]').click();
    await view.locator('.doc-thread .doc-composer-input').waitFor({ state: 'visible' });

    for (const width of [920, 1280, 1920]) {
      await pg.setViewportSize({ width, height: 800 });
      await frames(pg);
      if ((await chatOf(pg).getAttribute('data-collapsed')) === 'true') await pg.locator('button.doc-chat-rail').click();
      await view.locator('.doc-thread').waitFor({ state: 'visible' });
      await frames(pg);

      const chat = chatOf(pg);
      assert.equal(await chat.isVisible(), true, `the chat is shown at ${width} px`);
      const metrics = await pg.evaluate(() => ({ vw: window.innerWidth, sw: document.documentElement.scrollWidth }));
      assert.ok(metrics.sw <= metrics.vw, `the page is ${metrics.sw} px wide in a ${metrics.vw} px window at ${width} px`);

      // Each part is inside the window, and the comment box does not run under the chat.
      const parts = {
        'the doc body': view.locator('.doc-body'),
        'the doc column': view.locator('.doc-main'),
        'the chat': chat,
        'the chat composer': chat.locator('.composer'),
        'the comment box': view.locator('.doc-thread'),
      };
      const boxes = {};
      for (const [label, loc] of Object.entries(parts)) {
        if (!(await loc.isVisible())) continue;
        const bx = await loc.boundingBox();
        boxes[label] = bx;
        assert.ok(bx.width > 0, `${label} has a width at ${width} px`);
        assert.ok(bx.x >= -0.5 && boxRight(bx) <= metrics.vw + 0.5, `${label} runs off the window at ${width} px: ${Math.round(bx.x)}..${Math.round(boxRight(bx))}`);
      }
      assert.ok(boxes['the chat composer'], 'the chat composer is shown');
      const cmBox = boxes['the comment box'];
      const chatBox = boxes['the chat'];
      assert.equal(boxesOverlap(cmBox, chatBox), false, `the comment box runs under the chat at ${width} px: box ${JSON.stringify(cmBox)}, chat ${JSON.stringify(chatBox)}`);
    }
  } finally {
    await closeContext(c);
  }
});

test('phone (390x800): the chat is a sheet from a floating button, its input is on screen, and nothing scrolls sideways', async () => {
  const doc = await newDoc('Phone chat check');
  const c = await openPage('phone', { viewport: PHONE, isMobile: true, hasTouch: true });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const chat = chatOf(pg);
    assert.equal(await chat.isVisible(), false, 'the chat is not shown beside the doc on a phone');
    const rail = pg.locator('button.doc-chat-rail');
    assert.equal(await rail.isVisible(), true, 'a floating button opens the chat');
    await rail.click();
    await until(async () => (await chat.getAttribute('data-sheet')) === 'open', 'the chat sheet opens', 5000);
    await frames(pg);

    const sheet = await chat.boundingBox();
    assert.ok(sheet.x >= -0.5 && boxRight(sheet) <= PHONE.width + 0.5, `the sheet fits the width: ${JSON.stringify(sheet)}`);
    assert.ok(sheet.y >= -0.5 && boxBottom(sheet) <= PHONE.height + 0.5, `the sheet is inside the window: ${JSON.stringify(sheet)}`);
    assert.ok(Math.abs(boxBottom(sheet) - PHONE.height) <= 2, `the sheet is at the bottom: bottom ${boxBottom(sheet)}`);

    const input = pg.locator('#pm-input');
    assert.equal(await input.isVisible(), true, 'the message box is visible in the sheet');
    const ib = await input.boundingBox();
    assert.ok(ib.y >= -0.5 && boxBottom(ib) <= PHONE.height + 0.5, 'the message box is on screen');
    assert.equal(await pg.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'the page does not scroll sideways');
    await shot(pg, 'docs-16-chat-sketch.png');
  } finally {
    await closeContext(c);
  }
});

test('closing the active doc tab leaves the PM view in its tab, and the PM still works', async () => {
  // The server keeps the open tabs across pages; this test starts with none, as a fresh device would.
  mock.state.tabs = null;
  const a = await newDoc('Close check A');
  const b = await newDoc('Close check B');
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    // Ctrl+W closes the doc tab that is shown.
    await openFromDrawer(pg, a.id);
    await editorOf(pg, a.id).click();
    await pg.keyboard.press('Control+w');
    await until(async () => (await pg.locator(`#tabbar .tab[data-id="${a.id}"]`).count()) === 0, 'Ctrl+W closes the doc tab');
    await pmTabShown(pg);
    assert.equal(await pg.locator('#view-pm .transcript').count(), 1, 'the PM transcript is there');
    assert.equal(await pg.locator('#pm-input').isVisible(), true, 'the PM message box is there');
    const msg = uniqueLine('After closing the doc');
    await sendPm(pg, msg);
    await until(async () => (await bubbleWith(pg, msg).count()) === 1, 'the PM still takes a message after the doc closed', 5000);

    // The tab's own close button does the same for the next doc.
    await openFromDrawer(pg, b.id);
    await pg.locator(`#tabbar .tab[data-id="${b.id}"] .tab-x`).click();
    await until(async () => (await pg.locator(`#tabbar .tab[data-id="${b.id}"]`).count()) === 0, 'the close button closes the doc tab');
    await pmTabShown(pg);
    assert.equal(await pg.locator('#pm-input').isVisible(), true, 'the PM message box is there after the second close');
  } finally {
    await closeContext(c);
  }
});

test('two doc tabs share one chat: it moves with whichever doc is shown', async () => {
  const a = await newDoc('Two tabs A');
  const b = await newDoc('Two tabs B');
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, a.id);
    await openFromDrawer(pg, b.id);
    assert.equal(await chatHostDoc(pg), b.id, 'the chat is in the doc shown last');
    assert.equal(await pg.evaluate(() => document.querySelectorAll('#view-pm').length), 1, 'one PM view on the page');
    assert.equal(await chatOf(pg).count(), 1, 'one chat on the page');

    await pg.locator(`#tabbar .tab[data-id="${a.id}"]`).click();
    await until(async () => (await chatHostDoc(pg)) === a.id, 'the chat moves to doc A');
    assert.equal(await chatOf(pg).isVisible(), true, 'the chat is shown in doc A');
    assert.equal(await viewOf(pg, b.id).locator('aside.doc-chat').count(), 0, 'doc B no longer has the chat');
    assert.equal(await pg.evaluate(() => document.querySelectorAll('#view-pm').length), 1, 'still one PM view on the page');

    await pg.locator(`#tabbar .tab[data-id="${b.id}"]`).click();
    await until(async () => (await chatHostDoc(pg)) === b.id, 'the chat moves back to doc B');
    assert.equal(await chatOf(pg).isVisible(), true, 'the chat is shown in doc B');
    assert.equal(await viewOf(pg, a.id).locator('aside.doc-chat').count(), 0, 'doc A no longer has the chat');
  } finally {
    await closeContext(c);
  }
});

// ---- the chat's scope, the Links and images area, and the gallery of a linked folder ----------
// A doc's chat shows only the rows tagged to that doc. Show all chat (kept per viewer) shows every row, and the PM tab
// shows every row once the chat lets go of the PM view.
test('a doc\'s chat shows only its own rows; Show all chat shows every row; the PM tab shows every row', async () => {
  const doc = await seededDoc();
  const other = await newDoc('Scope check other doc');
  const mine = uniqueLine('Scoped from this doc');
  const theirs = uniqueLine('Scoped from the other doc');
  const loose = uniqueLine('Scope check, no doc');
  mock.pmEntry(loose);
  mock.ownerEntry(mine, { docId: doc.id });
  mock.pmEntry('echo: ' + mine, { docId: doc.id });
  mock.ownerEntry(theirs, { docId: other.id });
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await until(() => bubbleWith(pg, mine).first().isVisible(), "this doc's message shows in its chat", 8000);
    assert.equal(await bubbleWith(pg, 'echo: ' + mine, 'pm').first().isVisible(), true, 'the PM reply to it shows');
    assert.equal(await bubbleWith(pg, theirs).first().isVisible(), false, "another doc's message is hidden");
    assert.equal(await bubbleWith(pg, loose, 'pm').first().isVisible(), false, 'a message with no doc is hidden');
    assert.equal(await pg.locator('.scope-hint').isVisible(), false, 'the hint is not shown while rows show');

    // Show all chat: every row shows, and the choice is kept for this viewer.
    await pg.locator('button.doc-chat-all').click();
    await until(async () => (await pg.locator('button.doc-chat-all').getAttribute('aria-pressed')) === 'true', 'the toggle is pressed');
    await until(() => bubbleWith(pg, theirs).first().isVisible(), "Show all chat shows another doc's message", 5000);
    assert.equal(await bubbleWith(pg, loose, 'pm').first().isVisible(), true, 'and a message with no doc');
    assert.equal(await pg.evaluate(() => localStorage.getItem('anvil.docChat.showAll')), 'true', 'the choice is kept');
    await pg.locator('button.doc-chat-all').click();
    await until(async () => !(await bubbleWith(pg, theirs).first().isVisible()), 'the chat goes back to this doc only', 5000);

    // The PM tab: the PM view goes back to its tab, and every row shows there.
    await pg.locator('#tab-pm').click();
    await pmTabShown(pg);
    assert.equal(await bubbleWith(pg, theirs).first().isVisible(), true, "the PM tab shows the other doc's message");
    assert.equal(await bubbleWith(pg, loose, 'pm').first().isVisible(), true, 'and the message with no doc');
  } finally {
    await closeContext(c);
  }
});

// A reply still streaming in, while a doc's chat is open: a reply for another chat keeps the dots and says where the PM works,
// and a reply for this doc streams its text into the bubble. The final entry replaces the bubble.
test('a doc\'s chat: a reply for another chat shows the dots and says where the PM works, a reply for this doc streams its text, and the final entry shows', async () => {
  const doc = await seededDoc();
  const other = await newDoc('Partial check other doc');
  const typingBubble = (pg) => pg.locator('#view-pm .bubble.typing');
  const typingCap = (pg) => pg.locator('#view-pm .bubble.typing .typing-cap');
  mock.pmStatus({ status: 'thinking' });
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    // Another chat's reply: its text is held back, the dots stay, and the caption names the other doc.
    mock.pmPartial('Held text for the other chat. ', other.id);
    await until(() => typingCap(pg).filter({ hasText: 'Working in Partial check other doc…' }).isVisible(), 'the caption says where the PM works');
    const bubble = typingBubble(pg);
    assert.equal(await bubble.count(), 1, 'the typing bubble shows in this doc\'s chat');
    assert.equal(await bubble.locator('.dots').count(), 1, 'the dots show for the reply in another chat');
    assert.equal((await bubble.textContent()).includes('Held text for the other chat'), false, "another chat's reply text is held back");
    assert.equal(await typingCap(pg).isVisible(), true, 'the caption is visible');
    await shot(pg, 'working-in.png');

    // This doc's reply: its text streams into the bubble, and the caption goes.
    mock.pmPartial('This doc streams its text. ', doc.id);
    await until(() => typingBubble(pg).filter({ hasText: 'This doc streams its text.' }).isVisible(), "this doc's reply streams its text");
    assert.equal(await typingCap(pg).isVisible(), false, 'the caption is hidden while this doc\'s text streams');

    // The final entry for this doc shows as a PM bubble, and the typing bubble goes.
    mock.pmEntry('Final answer for this doc.', { docId: doc.id });
    mock.pmStatus({ status: 'idle' });
    await until(() => bubbleWith(pg, 'Final answer for this doc.', 'pm').first().isVisible(), 'the final entry shows in this doc\'s chat');
    assert.equal(await typingBubble(pg).count(), 0, 'the typing bubble is gone');
  } finally {
    await closeContext(c);
  }
});

test('a doc with nothing tagged to it says so in its chat, and its first message from the chat shows', async () => {
  const fresh = await newDoc('Scope hint check');
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, fresh.id);
    const hint = pg.locator('.scope-hint');
    await until(() => hint.isVisible(), 'the hint shows for a doc with nothing tagged yet', 5000);
    assert.equal(await hint.textContent(), 'Messages you send from this doc show here.');
    const msg = uniqueLine('First from the new doc');
    await sendPm(pg, msg);
    assert.equal(mock.seen.pmViews.at(-1).docId, fresh.id, 'the message went with the doc in view');
    await until(() => bubbleWith(pg, msg).first().isVisible(), 'the message shows in the doc chat', 5000);
    assert.equal(await hint.isVisible(), false, 'the hint goes once a row shows');
  } finally {
    await closeContext(c);
  }
});

// What the owner has open is reported to the server (POST /api/view): a doc tab posts its doc, the PM tab posts pm. A picture the PM
// shows while he is on a doc tab goes into that doc's chat; one shown on the PM tab does not.
test('the view on show is reported: a doc tab posts its doc, the PM tab posts pm; a picture shown on the doc tab is in its chat', async () => {
  const doc = await newDoc('View report check');
  const lastView = () => JSON.stringify(mock.seen.views.at(-1));
  const docView = JSON.stringify({ kind: 'doc', docId: doc.id });
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await until(() => lastView() === docView, 'opening a doc tab posts its doc', 5000);
    const onDoc = uniqueLine('Picture shown on the doc tab');
    mock.pmShowImage(onDoc);
    await until(() => bubbleWith(pg, onDoc, 'pm').first().isVisible(), 'the picture shows in the doc chat', 5000);

    // A focus sends the same view again. Clicking the tab that is already shown sends nothing new.
    const sent = mock.seen.views.length;
    await pg.evaluate(() => window.dispatchEvent(new Event('focus')));
    await until(() => mock.seen.views.length === sent + 1 && lastView() === docView, 'a focus sends the view again', 5000);
    const again = mock.seen.views.length;
    await pg.locator(`.tab[data-id="${doc.id}"]`).click();
    await sleep(600);
    assert.equal(mock.seen.views.length, again, 'the same view is not sent twice');

    // The PM tab posts pm. A picture shown there has no doc, so the doc chat leaves it out.
    await pg.locator('#tab-pm').click();
    await pmTabShown(pg);
    await until(() => lastView() === JSON.stringify({ kind: 'pm' }), 'the PM tab posts pm', 5000);
    const onPm = uniqueLine('Picture shown on the PM tab');
    mock.pmShowImage(onPm);
    await until(() => bubbleWith(pg, onPm, 'pm').first().isVisible(), 'the picture shows on the PM tab', 5000);
    await pg.locator(`.tab[data-id="${doc.id}"]`).click();
    await until(() => bubbleWith(pg, onDoc, 'pm').first().isVisible(), 'the doc chat is back', 5000);
    assert.equal(await bubbleWith(pg, onPm, 'pm').first().isVisible(), false, 'a picture shown on the PM tab is not in the doc chat');
  } finally {
    await closeContext(c);
  }
});

// The Links and images area: a picture, a link and a linked folder show; the area collapses, and stays collapsed on a reload.
test('the Links and images area lists the picture, the link and the folder, and collapses and remembers it', async () => {
  const doc = await newDoc('Links check');
  const pic = await api('POST', '/api/pm/images', { type: 'image/png', data: PNG_B64, name: 'chat.png' });
  mock.ownerEntry('Pinned to the plan: https://example.test/plan', { docId: doc.id, images: [{ id: pic.id, type: 'image/png' }] });
  await api('POST', `/api/docs/${doc.id}/folders`, { path: '/home/user/Pictures/trip', label: 'Trip photos' });
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const area = pg.locator('.doclinks');
    await until(() => area.isVisible(), 'the Links and images area shows');
    await until(async () => (await pg.locator('.dl-thumb img').count()) === 1, 'the picture thumbnail loads', 8000);
    const link = pg.locator('a.dl-link');
    assert.equal(await link.first().getAttribute('href'), 'https://example.test/plan', 'the link goes to its address');
    assert.equal(await link.first().getAttribute('target'), '_blank', 'the link opens in its own tab or the browser');
    assert.equal(await pg.locator('.dl-folder-name').first().textContent(), 'Trip photos', 'the folder shows by its label');
    assert.equal(await pg.locator('.doclinks-count').textContent(), '1 picture · 1 link · 1 folder', 'the counts');
    assert.equal(await pg.locator('.dl-folder-files').count(), 0, 'no Open in Files on the web');
    await shot(pg, 'docs-20-links-desktop.png');

    await pg.locator('.doclinks-head').click();
    await until(async () => (await pg.locator('.doclinks-head').getAttribute('aria-expanded')) === 'false', 'the area collapses');
    assert.equal(await pg.locator('.doclinks-body').isVisible(), false, 'its body is hidden');
    await pg.reload({ waitUntil: 'load' });
    await pg.locator('#project-list .proj[data-project="anvil"]').waitFor({ state: 'attached' });
    await until(() => area.isVisible(), 'the area is there after a reload');
    assert.equal(await pg.locator('.doclinks-head').getAttribute('aria-expanded'), 'false', 'it stays collapsed after a reload');
    await pg.locator('.doclinks-head').click();
    await until(() => pg.locator('.doclinks-body').isVisible(), 'the area opens again');
  } finally {
    await closeContext(c);
  }
});

// Linking a folder: a path that is not full, or a folder that is not there, shows the server's message in the form; a
// good one is listed, and it can be unlinked again.
test('linking a folder: the server\'s message shows in the form; a good path is listed and can be unlinked', async () => {
  const doc = await newDoc('Folder check');
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const path = pg.locator('.dl-path');
    const add = pg.locator('.dl-add button[type="submit"]');
    const err = pg.locator('.dl-err');
    await path.fill('relative/photos');
    await add.click();
    await until(() => err.isVisible(), 'the message shows', 5000);
    assert.equal(await err.textContent(), 'Use the full path of the folder, starting with /.', 'the server says why');
    assert.equal(await path.inputValue(), 'relative/photos', 'the path typed stays in the form');
    await path.fill('/home/user/missing/photos');
    await add.click();
    await until(async () => (await err.textContent()) === 'That folder is not there: /home/user/missing/photos', 'the second message', 5000);

    await path.fill('/home/user/Pictures/hikes');
    await pg.locator('.dl-label').fill('Hikes');
    await add.click();
    await until(() => pg.locator('.dl-folder-name', { hasText: 'Hikes' }).isVisible(), 'the folder is listed', 5000);
    assert.equal(await err.isVisible(), false, 'the message goes once a folder is added');
    assert.equal(await path.inputValue(), '', 'the form is cleared');
    const links = await api('GET', `/api/docs/${doc.id}/links`);
    assert.deepEqual(links.folders.map((f) => f.path), ['/home/user/Pictures/hikes'], 'the server has the folder');

    await pg.locator('.dl-folder .icon-btn[aria-label="Unlink Hikes"]').click();
    await until(async () => (await pg.locator('.dl-folder').count()) === 0, 'the folder is unlinked', 5000);
    assert.deepEqual((await api('GET', `/api/docs/${doc.id}/links`)).folders, [], 'and the server has none');
  } finally {
    await closeContext(c);
  }
});

// A linked folder opens its gallery: the pictures as thumbnails (one that fails says so), one picture full size, Escape goes
// back to the grid, and Escape on the grid closes the gallery.
test('a linked folder opens a gallery of thumbnails; a picture opens full size; Escape goes back, then closes', async () => {
  const doc = await newDoc('Gallery check');
  await api('POST', `/api/docs/${doc.id}/folders`, { path: '/home/user/Pictures/trip', label: 'Trip photos' });
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pg.locator('.dl-folder-open').first().click();
    await until(async () => (await pg.locator('.gal-cell.ready img').count()) === 2, 'two thumbnails load', 8000);
    await until(() => pg.locator('.gal-cell.failed').isVisible(), 'the broken picture says so', 5000);
    assert.equal(await pg.locator('.gal-cell.failed').textContent(), "Couldn't load", 'the failed one says so');
    assert.equal(await pg.locator('.modal .modal-head h2').textContent(), 'Trip photos · 3 pictures', 'the header has the label and the count');
    await shot(pg, 'docs-22-gallery.png');

    await pg.locator('.gal-cell.ready').first().click();
    const big = pg.locator('.gallery-full-img');
    await until(async () => big.evaluate((el) => el.complete && el.naturalWidth > 0), 'the picture loads full size', 5000);
    assert.equal(await pg.locator('.gallery-grid').isVisible(), false, 'the grid is replaced by the picture');
    await pg.keyboard.press('Escape');
    await until(() => pg.locator('.gallery-grid').isVisible(), 'Escape goes back to the grid', 5000);
    assert.equal(await pg.locator('.modal').count(), 1, 'the gallery is still open');

    await pg.keyboard.press('Escape');
    await until(async () => (await pg.locator('.modal').count()) === 0, 'Escape on the grid closes the gallery', 5000);
    assert.equal(await chatOf(pg).isVisible(), true, 'the chat is still there');
  } finally {
    await closeContext(c);
  }
});

test('phone (390x800): the Links and images area sits in the chat sheet, with no sideways scroll', async () => {
  const doc = await newDoc('Phone links check');
  await api('POST', `/api/docs/${doc.id}/folders`, { path: '/home/user/Pictures/a/very/long/folder/path/for/the/phone/layout', label: 'Long folder name for the phone' });
  const c = await openPage('phone', { viewport: PHONE, isMobile: true, hasTouch: true });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pg.locator('button.doc-chat-rail').click();
    await until(async () => (await chatOf(pg).getAttribute('data-sheet')) === 'open', 'the chat sheet opens', 5000);
    await until(() => pg.locator('.dl-folder-name').isVisible(), 'the folder is listed in the sheet', 5000);
    const area = await pg.locator('.doclinks').boundingBox();
    assert.ok(area.x >= -0.5 && boxRight(area) <= PHONE.width + 0.5, `the area fits the width: ${JSON.stringify(area)}`);
    assert.equal(await pg.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'the page does not scroll sideways');
    await shot(pg, 'docs-21-links-phone.png');

    // The gallery on a phone: the dialog fits the width, and its thumbnails come in a grid with no sideways scroll.
    await pg.locator('.dl-folder-open').first().click();
    await until(async () => (await pg.locator('.gal-cell.ready img').count()) >= 2, 'the gallery thumbnails load on a phone', 8000);
    const dlg = await pg.locator('.modal').boundingBox();
    assert.ok(dlg.x >= -0.5 && boxRight(dlg) <= PHONE.width + 0.5, `the gallery fits the width: ${JSON.stringify(dlg)}`);
    assert.equal(await pg.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'the gallery does not scroll sideways');
    await shot(pg, 'docs-23-gallery-phone.png');
    await pg.keyboard.press('Escape');
    await until(async () => (await pg.locator('.modal').count()) === 0, 'Escape closes the phone gallery', 5000);
  } finally {
    await closeContext(c);
  }
});

// ---- a folder block in the sheet: put in from the Links area, its card, its gallery, and an unlinked folder ----------
// The folder block is a card with the folder's name and count; a click opens the folder's gallery. The block goes after the
// caret's block once the caret has been in the sheet, and at the end of the doc before that.
const cardOf = (pg, id) => viewOf(pg, id).locator('.doc-folder-card');

test('Insert in doc puts a folder block at the end of the sheet; its card shows the name and count, a click opens the gallery, and an unlinked folder says so', async () => {
  const doc = await newDoc('Folder block check');
  const folder = await api('POST', `/api/docs/${doc.id}/folders`, { path: '/home/user/Pictures/trip', label: 'Sketches' });
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await until(() => pg.locator('.dl-folder-put').isVisible(), 'the Insert in doc button shows', 8000);
    await pg.locator('.dl-folder-put').click();
    const card = cardOf(pg, doc.id);
    await until(() => card.isVisible(), 'the folder block shows in the sheet', 5000);
    await until(async () => (await card.locator('.doc-folder-meta').textContent()) === '3 pictures', 'the card counts its pictures', 8000);
    assert.equal(await card.locator('.doc-folder-name').textContent(), 'Sketches', 'the card names the folder');
    await shot(pg, 'docs-24-folder-block-desktop.png');
    await saved(pg, doc.id);
    const blocks = (await getDoc(doc.id)).blocks;
    assert.deepEqual(blocks.map((b) => b.node.type), ['paragraph', 'folderLink'], 'the server has it at the end, after the empty paragraph');
    assert.equal(blocks[1].node.attrs.folderId, folder.id, 'and it names the folder');

    await card.click();
    await until(async () => (await pg.locator('.modal .modal-head h2').count()) === 1, 'a click opens the gallery', 5000);
    await until(async () => (await pg.locator('.modal .modal-head h2').textContent()) === 'Sketches · 3 pictures', 'the gallery header has the folder and its count', 5000);
    await pg.keyboard.press('Escape');
    await until(async () => (await pg.locator('.modal').count()) === 0, 'Escape closes the gallery', 5000);

    const read = await api('GET', `/api/docs/${doc.id}/pm/read`);
    assert.match(read.text, new RegExp(`\\[[^\\]]+\\] folder: Sketches \\(${folder.id}\\)`), 'the PM reads the folder block by its name');

    // Unlinking the folder in the Links area: the card reads "Folder no longer linked", muted, and a click does nothing.
    await pg.locator('.dl-folder .icon-btn[aria-label="Unlink Sketches"]').click();
    await until(async () => (await card.locator('.doc-folder-name').textContent()) === 'Folder no longer linked', 'the card says the folder is gone', 5000);
    assert.equal(await card.isDisabled(), true, 'the card cannot be clicked');
    assert.equal(await pg.locator('.modal').count(), 0, 'and no gallery is open');
    await shot(pg, 'docs-25-folder-block-gone.png');
  } finally {
    await closeContext(c);
  }
});

test('Insert in doc puts the block after the caret\'s block once the caret has been in the sheet', async () => {
  const doc = await newDoc('Caret folder check');
  await api('POST', `/api/docs/${doc.id}/ops`, { ops: [{ op: 'del', id: 'b1' }, { op: 'put', node: { type: 'paragraph', content: [{ type: 'text', text: 'First line' }] } }, { op: 'put', node: { type: 'paragraph', content: [{ type: 'text', text: 'Second line' }] } }] });
  await api('POST', `/api/docs/${doc.id}/folders`, { path: '/home/user/Pictures/trip', label: 'Trip photos' });
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await until(() => blockOf(pg, doc.id, 0).isVisible(), 'the first line shows', 5000);
    await blockOf(pg, doc.id, 0).click();
    await pg.locator('.dl-folder-put').click();
    await until(() => cardOf(pg, doc.id).isVisible(), 'the folder block shows', 5000);
    await saved(pg, doc.id);
    const types = (await getDoc(doc.id)).blocks.map((b) => b.node.type);
    assert.deepEqual(types, ['paragraph', 'folderLink', 'paragraph'], 'it goes between the two lines');
  } finally {
    await closeContext(c);
  }
});

test('phone (390x800): a folder block is put in from the chat sheet, and its card opens the gallery at the phone width', async () => {
  const doc = await newDoc('Phone folder block');
  await api('POST', `/api/docs/${doc.id}/folders`, { path: '/home/user/Pictures/trip', label: 'Sketches' });
  const c = await openPage('phone', { viewport: PHONE, isMobile: true, hasTouch: true });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pg.locator('button.doc-chat-rail').click();
    await until(async () => (await chatOf(pg).getAttribute('data-sheet')) === 'open', 'the chat sheet opens', 5000);
    await pg.locator('.dl-folder-put').click();
    await pg.locator('.doc-chat-hide').click();
    await until(async () => (await chatOf(pg).getAttribute('data-sheet')) === 'closed', 'the sheet closes', 5000);
    const card = cardOf(pg, doc.id);
    await until(() => card.isVisible(), 'the folder block shows on the phone', 5000);
    await until(async () => (await card.locator('.doc-folder-meta').textContent()) === '3 pictures', 'the card counts its pictures', 8000);
    const box = await card.boundingBox();
    assert.ok(box.x >= -0.5 && boxRight(box) <= PHONE.width + 0.5, `the card fits the width: ${JSON.stringify(box)}`);
    assert.equal(await pg.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'the page does not scroll sideways');
    await shot(pg, 'docs-26-folder-block-phone.png');
    await card.tap();
    await until(async () => (await pg.locator('.modal .modal-head h2').count()) === 1, 'a tap opens the gallery', 5000);
    const dlg = await pg.locator('.modal').boundingBox();
    assert.ok(dlg.x >= -0.5 && boxRight(dlg) <= PHONE.width + 0.5, `the gallery fits the width: ${JSON.stringify(dlg)}`);
    await pg.keyboard.press('Escape');
    await until(async () => (await pg.locator('.modal').count()) === 0, 'Escape closes the phone gallery', 5000);
  } finally {
    await closeContext(c);
  }
});

// ---- checklist tick boxes: each box lines up with the first line of its own text ---------------------------------
// A checklist with a one-line item, a two-line item and a three-line one (the wrap depends on the width, so the phone shows
// more lines). The box's centre must sit within 2 px of the centre of the first line, on desktop and phone, light and dark.
const CHECK_ITEMS = [
  'Pick an engine.',
  'Playtest the first room with someone who has never seen the game, and note each place they stall or ask what to do next.',
  'Playtest the first room with someone who has never seen the game, and note each place they stall or ask what to do next. Then move the hard parts later in the room order.',
];
// The box and the first line of text of each item, and how many lines the item has: measured in the page.
const checklistMetrics = (pg, id) => pg.evaluate((docId) => {
  const root = document.querySelector(`.doc-view[data-doc="${docId}"] .ProseMirror`);
  return Array.from(root.querySelectorAll('ul[data-type="taskList"] > li')).map((li) => {
    const box = li.querySelector('label input').getBoundingClientRect();
    const body = li.querySelector(':scope > div');
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const first = walker.nextNode();
    const range = document.createRange();
    range.selectNodeContents(first);
    const rects = Array.from(range.getClientRects());
    const tops = new Set(rects.map((r) => Math.round(r.top)));
    const line = rects[0];
    return {
      boxCentre: box.top + box.height / 2,
      lineCentre: line.top + line.height / 2,
      offset: Math.abs(box.top + box.height / 2 - (line.top + line.height / 2)),
      lines: tops.size,
      boxSize: [Math.round(box.width), Math.round(box.height)],
    };
  });
}, id);

async function checklistCase(pg, id, label, file) {
  await until(async () => (await viewOf(pg, id).locator('ul[data-type="taskList"] > li').count()) === CHECK_ITEMS.length, 'the checklist shows: ' + label, 8000);
  const rows = await checklistMetrics(pg, id);
  await pg.screenshot({ path: file, animations: 'disabled' });
  return rows;
}

test('checklist: each tick box lines up with the first line of its text (desktop and phone, light and dark)', async () => {
  const doc = await newDoc('Checklist alignment');
  const list = { type: 'taskList', content: CHECK_ITEMS.map((t) => ({ type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] })) };
  await api('POST', `/api/docs/${doc.id}/ops`, { ops: [{ op: 'del', id: 'b1' }, { op: 'put', node: list }] });
  const outDir = process.env.CHECKLIST_SHOTS || path.join(os.tmpdir(), 'anvil-checklist');
  fs.mkdirSync(outDir, { recursive: true });
  const report = {};
  for (const [label, ctxOpts] of [['desktop', { viewport: DOC_VIEWPORT }], ['phone', { viewport: PHONE, isMobile: true, hasTouch: true }]]) {
    const c = await openPage(label, ctxOpts);
    try {
      const pg = c.page;
      await openFromDrawer(pg, doc.id);
      // On a phone the chat is a sheet over the doc: it is closed so the checklist shows.
      if (label === 'phone' && (await chatOf(pg).getAttribute('data-sheet')) === 'open') await pg.locator('.doc-chat-hide').click();
      for (const theme of ['light', 'dark']) {
        await pg.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
        await frames(pg);
        const rows = await checklistCase(pg, doc.id, `${label} ${theme}`, path.join(outDir, `checklist-${label}-${theme}.png`));
        report[`${label}-${theme}`] = rows;
      }
    } finally {
      await closeContext(c);
    }
  }
  console.log('checklist metrics: ' + JSON.stringify(report));
  // Every item of every case: the box must sit on the first line (within 2 px), and each case must show the three lines it should.
  const off = [];
  for (const [key, rows] of Object.entries(report)) {
    rows.forEach((r, i) => { if (r.offset > 2) off.push(`${key} item ${i + 1} (${r.lines} lines): ${r.offset.toFixed(1)} px`); });
  }
  assert.deepEqual(off, [], 'tick boxes off the first line');
});

// A plain web address in the text is drawn as a link (a decoration), and the saved doc keeps the words with no mark on them.
test('autolink: a plain web address in the doc text is a link, and the saved text has no mark', async () => {
  const doc = await newDoc('Autolink check');
  const para = { type: 'paragraph', content: [{ type: 'text', text: 'See https://example.test/plan now' }] };
  await api('POST', `/api/docs/${doc.id}/ops`, { ops: [{ op: 'del', id: 'b1' }, { op: 'put', node: para }] });
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const link = editorOf(pg, doc.id).locator('span.doc-autolink');
    await until(async () => (await link.count()) === 1, 'the address is drawn as a link');
    assert.equal(await link.getAttribute('data-link-href'), 'https://example.test/plan');
    assert.equal(await link.textContent(), 'https://example.test/plan');
    assert.equal(await editorOf(pg, doc.id).textContent(), 'See https://example.test/plan now', 'the words on the page are unchanged');
    await shot(pg, 'docs-autolink.png');

    // The saved doc: the same words in one plain text node, with no link or other mark.
    const saves = diskDoc(doc.id).blocks.map((b) => b.node);
    const saved1 = saves.find((n) => n.type === 'paragraph' && textOf(n).includes('example.test'));
    assert.deepEqual(saved1.content, [{ type: 'text', text: 'See https://example.test/plan now' }], 'the saved text has no mark');
  } finally {
    await closeContext(c);
  }
});

// ---- sub-pages: the path row, the sub-page chips and their menus, up to 4 levels deep -------------------
// Screenshots of the row go to /tmp/subpages-shots (not the repo). A doc tab is found by its doc (root), since its view's
// data-doc is the page on show; data-root is always the doc.
const SUB_SHOTS = '/tmp/subpages-shots';
const subShot = (pg, name) => {
  fs.mkdirSync(SUB_SHOTS, { recursive: true });
  return pg.screenshot({ path: path.join(SUB_SHOTS, name), animations: 'disabled' });
};
const rootView = (pg, root) => pg.locator(`.doc-view[data-root="${root}"]`);
// The chip of a sub-page of the page on show, and all the chips (one per sub-page of the page on show).
const pageChipOf = (pg, root, page) => rootView(pg, root).locator(`.doc-page-chip[data-page="${page}"]`);
const pageChipsOf = (pg, root) => rootView(pg, root).locator('.doc-page-chip');
// The step of the path for a page (the doc's own step is labelled Main), and its button (a step that is not the page on show).
const crumbOf = (pg, root, page) => rootView(pg, root).locator(`.doc-crumb[data-page="${page}"]`);
const crumbLinkOf = (pg, root, page) => crumbOf(pg, root, page).locator('.doc-crumb-name');
// The + button of the page on show.
const addOf = (pg, root) => rootView(pg, root).locator('.doc-page-add');
// The steps of the path as their names, from the top: e.g. ['Main', 'Level two', 'Level three'].
const pathOf = (pg, root) => rootView(pg, root).locator('.doc-crumbs').evaluate((nav) => [...nav.querySelectorAll('.doc-crumb')]
  .map((c) => c.querySelector('.doc-crumb-name, .doc-crumb-text').textContent));
const pathIs = async (pg, root, names) => (await pathOf(pg, root)).join('|') === names.join('|');
// The page the tab shows (its view's data-doc), and the doc tabs open in the strip (the PM tab left out).
const shownPage = (pg, root) => rootView(pg, root).getAttribute('data-doc');
const docTabIds = (pg) => pg.evaluate(() => [...document.querySelectorAll('#tabbar .tab')].map((t) => t.dataset.id).filter((x) => x !== 'pm'));
// The sub-pages of a doc, from the server's list.
async function subPagesOf(rootId) {
  return (await api('GET', '/api/docs')).docs.filter((d) => d.parent === rootId);
}
// Makes a sub-page on the server, the way the + button does.
const newSub = (parent, title) => api('POST', '/api/docs', { title, parent });
// Clicks + on the page on show, names the sub-page, and waits until it is the page on show. Returns it from the server's list.
async function addSubPage(pg, root, title) {
  const parentId = await shownPage(pg, root);
  await addOf(pg, root).click();
  await pg.locator('#doc-new-page-title').fill(title);
  await pg.keyboard.press('Enter');
  let doc = null;
  await until(async () => {
    doc = (await api('GET', '/api/docs')).docs.find((d) => d.parent === parentId && d.title === title) || null;
    return !!doc;
  }, `the sub-page "${title}" is on the server`);
  await until(async () => (await shownPage(pg, root)) === doc.id, `"${title}" is the page on show`);
  return doc;
}
// Whether a doc is gone on the server (a 404).
async function gone(id) {
  try {
    await getDoc(id);
    return false;
  } catch (err) {
    return err.status === 404;
  }
}
// The menu item of a chip's ⋯ menu, by its action.
const menuItem = (pg, act) => pg.locator(`.doc-menu [data-act="${act}"]`);
// The Move to... dialog: its box, and the choices in it.
const moveModal = (pg) => pg.locator('#modal-root .modal');
const moveOption = (pg, target) => pg.locator(`#modal-root .doc-move-option[data-target="${target}"]`);
// The server's error for a request that it refuses: the status, or null when it is accepted.
const refusedWith = (promise) => promise.then(() => null, (err) => err.status);

test('sub-pages: the row shows the path to the page on show, its sub-pages and +; + makes a sub-page of the page on show, in the same tab', async () => {
  const root = await newDoc(uniqueLine('Pages check'));
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, root.id);
    await until(() => pathIs(pg, root.id, ['Main']), 'the row shows Main');
    const row = rootView(pg, root.id).locator('.doc-pages');
    assert.equal(await row.isVisible(), true, 'the pages row is shown');
    assert.equal(await pageChipsOf(pg, root.id).count(), 0, 'no sub-pages yet');
    assert.equal(await addOf(pg, root.id).isEnabled(), true, '+ is on at the top level');
    assert.equal(await crumbOf(pg, root.id, root.id).getAttribute('aria-current'), 'page', 'Main is the page on show');
    assert.equal(await crumbLinkOf(pg, root.id, root.id).count(), 0, 'the page on show is not a button');
    // The row sits under the toolbar and above the sheet.
    const tb = await rootView(pg, root.id).locator('.doc-toolbar').boundingBox();
    const rb = await row.boundingBox();
    assert.ok(rb.y >= tb.y + tb.height - 1, 'the row is under the toolbar');

    const beta = await addSubPage(pg, root.id, 'Beta notes');
    assert.equal(beta.parent, root.id, 'the sub-page is under the doc');
    await until(() => pathIs(pg, root.id, ['Main', 'Beta notes']), 'the path shows the new sub-page');
    const tabIds = await docTabIds(pg);
    assert.equal(tabIds.filter((x) => x === root.id).length, 1, 'still one tab for the doc: the sub-page did not open a tab of its own');
    assert.equal(tabIds.includes(beta.id), false, 'no tab of the sub-page');
    assert.equal((await pg.locator(`#tabbar .tab[data-id="${root.id}"] .tab-name`).textContent()).trim(), 'Beta notes', 'the tab shows the page name');
    await until(async () => (await editorOf(pg, beta.id).locator(':scope > p').count()) === 1, 'the new sub-page is loaded');
    assert.equal(await crumbOf(pg, root.id, beta.id).getAttribute('aria-current'), 'page', 'the new step is the page on show');
    assert.equal(await crumbLinkOf(pg, root.id, root.id).count(), 1, 'Main is a button again');

    // The drawer lists the top-level doc only.
    await openDrawer(pg);
    assert.equal(await pg.locator(`#doc-list .doc-card[data-doc="${root.id}"]`).count(), 1, 'the doc is in the drawer');
    assert.equal(await pg.locator(`#doc-list .doc-card[data-doc="${beta.id}"]`).count(), 0, 'the sub-page is not in the drawer');
    await closeDrawer(pg);
  } finally {
    await closeContext(c);
  }
});

test('sub-pages: three levels show as Main › A › B, and a step swaps the page in the same tab', async () => {
  const root = await newDoc(uniqueLine('Chain check'));
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, root.id);
    const a = await addSubPage(pg, root.id, 'Level two');
    const b = await addSubPage(pg, root.id, 'Level three');
    assert.equal(b.parent, a.id, 'the third level is under the second');
    await until(() => pathIs(pg, root.id, ['Main', 'Level two', 'Level three']), 'the path reads Main › Level two › Level three');
    assert.equal(await crumbLinkOf(pg, root.id, root.id).count(), 1, 'Main is a button');
    assert.equal(await crumbLinkOf(pg, root.id, a.id).count(), 1, 'the middle step is a button');
    assert.equal(await crumbLinkOf(pg, root.id, b.id).count(), 0, 'the page on show is not a button');
    await subShot(pg, 'subpages-path-three.png');

    // The middle step: the page swaps in this tab, and the chips are now the third level.
    await crumbLinkOf(pg, root.id, a.id).click();
    await until(async () => (await shownPage(pg, root.id)) === a.id, 'the middle page is shown');
    await until(() => pathIs(pg, root.id, ['Main', 'Level two']), 'the path is Main › Level two');
    await until(() => pageChipOf(pg, root.id, b.id).isVisible(), 'the third level is a chip');
    assert.equal((await docTabIds(pg)).filter((x) => x === root.id).length, 1, 'still one tab for the doc');

    // Main: the top-level page, with its sub-page as the chip.
    await crumbLinkOf(pg, root.id, root.id).click();
    await until(async () => (await shownPage(pg, root.id)) === root.id, 'Main is shown');
    await until(() => pageChipOf(pg, root.id, a.id).isVisible(), 'the second level is a chip on Main');
    assert.equal(await pageChipsOf(pg, root.id).count(), 1, 'Main has one sub-page chip');
  } finally {
    await closeContext(c);
  }
});

test('sub-pages: at four levels + is off and the page takes no sub-page; the server refuses a fifth level too', async () => {
  const root = await newDoc(uniqueLine('Depth check'));
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, root.id);
    await addSubPage(pg, root.id, 'L2');
    await addSubPage(pg, root.id, 'L3');
    const l4 = await addSubPage(pg, root.id, 'L4');
    await until(() => pathIs(pg, root.id, ['Main', 'L2', 'L3', 'L4']), 'the path has four steps');
    await until(async () => !(await addOf(pg, root.id).isEnabled()), '+ is off at level 4', 5000);
    assert.equal(await addOf(pg, root.id).getAttribute('title'), 'Sub-pages go 4 levels deep at most', 'the + says why');
    assert.equal(await addOf(pg, root.id).getAttribute('aria-label'), 'Sub-pages go 4 levels deep at most', 'the + says why to a screen reader too');
    assert.equal(await addOf(pg, root.id).isDisabled(), true, 'the + button is disabled');
    assert.equal(await refusedWith(newSub(l4.id, 'Level five')), 400, 'the server refuses a fifth level');
    await subShot(pg, 'subpages-path-four.png');
  } finally {
    await closeContext(c);
  }
});

test('sub-pages: each page keeps its own words, and Main brings back the parent words', async () => {
  const root = await newDoc(uniqueLine('Pages words'));
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, root.id);
    await editorOf(pg, root.id).locator(':scope > p').first().click();
    await pg.keyboard.type('Words on Main');
    await saved(pg, root.id);

    const sub = await addSubPage(pg, root.id, 'Notes');
    await editorOf(pg, sub.id).locator(':scope > p').first().click();
    await pg.keyboard.type('Words on the sub-page');
    await saved(pg, sub.id);

    // Main: the parent's words, and not the sub-page's.
    await crumbLinkOf(pg, root.id, root.id).click();
    await until(async () => (await shownPage(pg, root.id)) === root.id, 'Main is shown');
    await until(async () => (await rootView(pg, root.id).locator('.ProseMirror').textContent()).includes('Words on Main'), 'Main words are back');
    assert.equal((await rootView(pg, root.id).locator('.ProseMirror').textContent()).includes('Words on the sub-page'), false, 'Main has no sub-page words');
    await saved(pg, root.id);

    // The sub-page again: its own words.
    await pageChipOf(pg, root.id, sub.id).locator('.doc-page-name').click();
    await until(async () => (await rootView(pg, root.id).locator('.ProseMirror').textContent()).includes('Words on the sub-page'), 'the sub-page words are back');
    assert.equal((await rootView(pg, root.id).locator('.ProseMirror').textContent()).includes('Words on Main'), false, 'the sub-page has no Main words');
    await saved(pg, sub.id);

    // On the server, each page has its own words.
    assert.ok((await getDoc(root.id)).blocks.some((b) => textOf(b.node) === 'Words on Main'), 'Main is saved');
    assert.ok((await getDoc(sub.id)).blocks.some((b) => textOf(b.node) === 'Words on the sub-page'), 'the sub-page is saved');
  } finally {
    await closeContext(c);
  }
});

test('sub-pages: rename a sub-page from its menu; the chip, the tab and the server take the new name', async () => {
  const root = await newDoc(uniqueLine('Rename check'));
  const sub = await newSub(root.id, 'Old name');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, root.id);
    await until(() => pageChipOf(pg, root.id, sub.id).isVisible(), 'the sub-page chip shows');

    await pageChipOf(pg, root.id, sub.id).locator('.doc-page-more').click();
    await pg.locator('.doc-menu').waitFor({ state: 'visible' });
    assert.deepEqual(await pg.locator('.doc-menu [role="menuitem"]').allTextContents(), ['Rename', 'Move to...', 'Delete'], 'a sub-page menu has Rename, Move to... and Delete');
    await menuItem(pg, 'rename').click();
    await pg.locator('#modal-root .modal').waitFor({ state: 'visible' });
    assert.equal(await pg.locator('#modal-root .modal input').inputValue(), 'Old name', 'the box holds the name');
    await pg.locator('#modal-root .modal input').fill('New name');
    await pg.keyboard.press('Enter');
    await until(async () => (await pageChipOf(pg, root.id, sub.id).locator('.doc-page-name').textContent()).trim() === 'New name', 'the chip has the new name');
    await until(async () => (await getDoc(sub.id)).title === 'New name', 'the server has the new name');
    assert.equal(await pg.locator('#modal-root .modal').count(), 0, 'the dialog closed');

    // Shown, the sub-page's name is the tab's name.
    await pageChipOf(pg, root.id, sub.id).locator('.doc-page-name').click();
    await until(async () => (await shownPage(pg, root.id)) === sub.id, 'the sub-page is shown');
    await until(async () => (await pg.locator(`#tabbar .tab[data-id="${root.id}"] .tab-name`).textContent()).trim() === 'New name', 'the tab takes the name');
  } finally {
    await closeContext(c);
  }
});

test('sub-pages: deleting a doc with sub-pages names them in the confirm, Cancel keeps them, and Delete removes them with the doc', async () => {
  const root = await newDoc(uniqueLine('Parent check'));
  const s1 = await newSub(root.id, 'Sub one');
  const s2 = await newSub(root.id, 'Sub two');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, root.id);
    const title = (await getDoc(root.id)).title;
    await openDrawer(pg);
    const trash = pg.locator(`#doc-list .doc-card[data-doc="${root.id}"] .doc-trash`);

    await trash.click();
    const text = pg.locator('#modal-root .confirm-text');
    await text.waitFor({ state: 'visible' });
    // The names come in creation order (DOC.descendantsOf follows the children's order). This only checks that both are named.
    const say = await text.textContent();
    assert.ok(say.startsWith(`"${title}" and its 2 sub-pages (`) && say.endsWith(') and their pictures are deleted for good. This cannot be undone.'), 'the confirm says the doc and its sub-pages');
    assert.ok(say.includes('Sub one') && say.includes('Sub two'), 'the confirm names both sub-pages');
    await pg.locator('#modal-root .modal-actions .btn:not(.danger)').click();
    await pg.locator('#modal-root .modal').waitFor({ state: 'detached' });
    assert.equal((await getDoc(root.id)).id, root.id, 'Cancel keeps the doc');
    assert.equal((await subPagesOf(root.id)).length, 2, 'Cancel keeps the sub-pages');

    // A trash click closes the drawer (drawer.js), so it is opened again for the second try.
    await openDrawer(pg);
    await trash.click();
    await pg.locator('#modal-root .confirm-text').waitFor({ state: 'visible' });
    await pg.locator('#modal-root .btn.danger').click();
    await until(async () => (await gone(root.id)) && (await gone(s1.id)) && (await gone(s2.id)), 'the doc and both sub-pages are gone on the server', 12000);
    await until(async () => !(await docTabIds(pg)).includes(root.id), 'the doc tab closes');
  } finally {
    await closeContext(c);
  }
});

test('sub-pages: deleting a sub-page with sub-pages of its own names all of them; Cancel keeps them, Delete removes them all', async () => {
  const root = await newDoc(uniqueLine('Grand check'));
  const mid = await newSub(root.id, 'Parent sub');
  const low = await newSub(mid.id, 'Grand one');
  const deep = await newSub(low.id, 'Great one');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, root.id);
    await until(() => pageChipOf(pg, root.id, mid.id).isVisible(), 'the sub-page chip shows');

    await pageChipOf(pg, root.id, mid.id).locator('.doc-page-more').click();
    await menuItem(pg, 'delete').click();
    await pg.locator('#modal-root .confirm-text').waitFor({ state: 'visible' });
    assert.equal(
      await pg.locator('#modal-root .confirm-text').textContent(),
      '"Parent sub" and its 2 sub-pages (Grand one, Great one) and their pictures are deleted for good. This cannot be undone.',
      'the confirm names the sub-pages below it, at every depth',
    );
    await pg.locator('#modal-root .modal-actions .btn:not(.danger)').click();
    await pg.locator('#modal-root .modal').waitFor({ state: 'detached' });
    assert.equal(!(await gone(mid.id)) && !(await gone(low.id)) && !(await gone(deep.id)), true, 'Cancel keeps all three');
    assert.equal(await pageChipOf(pg, root.id, mid.id).count(), 1, 'the chip is still there');

    await pageChipOf(pg, root.id, mid.id).locator('.doc-page-more').click();
    await menuItem(pg, 'delete').click();
    await pg.locator('#modal-root .confirm-text').waitFor({ state: 'visible' });
    await pg.locator('#modal-root .btn.danger').click();
    await until(async () => (await gone(mid.id)) && (await gone(low.id)) && (await gone(deep.id)), 'the sub-page and both below it are gone', 12000);
    await until(async () => (await pageChipsOf(pg, root.id).count()) === 0, 'the chip is gone');
    assert.ok((await docTabIds(pg)).includes(root.id), 'the doc tab stays open');
    assert.equal(await shownPage(pg, root.id), root.id, 'the tab shows Main');
  } finally {
    await closeContext(c);
  }
});

test('sub-pages: a sub-page deleted by someone else while it is shown: the tab shows Main and does not close', async () => {
  const root = await newDoc(uniqueLine('Remote delete check'));
  const sub = await newSub(root.id, 'Remote gone');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, root.id);
    await pageChipOf(pg, root.id, sub.id).locator('.doc-page-name').click();
    await until(async () => (await shownPage(pg, root.id)) === sub.id, 'the sub-page is shown');
    await api('DELETE', `/api/docs/${sub.id}`);
    await until(async () => (await shownPage(pg, root.id)) === root.id, 'the tab shows Main after the remote delete', 8000);
    assert.ok((await docTabIds(pg)).includes(root.id), 'the tab stays open');
    assert.equal(await pageChipsOf(pg, root.id).count(), 0, 'the chip of the deleted page is gone');
    assert.ok(await pathIs(pg, root.id, ['Main']), 'the path is Main');
  } finally {
    await closeContext(c);
  }
});

test('sub-pages: a tab keeps the page it shows across a reload, three levels down', async () => {
  const root = await newDoc(uniqueLine('Reload pages'));
  const sub = await newSub(root.id, 'Kept page');
  const deep = await newSub(sub.id, 'Kept deeper');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, root.id);
    await pageChipOf(pg, root.id, sub.id).locator('.doc-page-name').click();
    await until(async () => (await shownPage(pg, root.id)) === sub.id, 'the sub-page is shown');
    await pageChipOf(pg, root.id, deep.id).locator('.doc-page-name').click();
    await until(async () => (await shownPage(pg, root.id)) === deep.id, 'the deep page is shown');
    await until(() => (mock.state.tabs || []).some((t) => t.kind === 'doc' && t.id === root.id && t.page === deep.id), 'the server keeps the page', 5000);

    await pg.reload({ waitUntil: 'load' });
    await pg.locator('#project-list .proj[data-project="anvil"]').waitFor({ state: 'attached' });
    await until(async () => (await shownPage(pg, root.id)) === deep.id, 'the deep page is shown after a reload', 12000);
    assert.equal(await crumbOf(pg, root.id, deep.id).getAttribute('aria-current'), 'page', 'its step is marked');
    assert.ok(await pathIs(pg, root.id, ['Main', 'Kept page', 'Kept deeper']), 'the path comes back');
    const tabIds = await docTabIds(pg);
    assert.equal(tabIds.filter((x) => x === root.id).length, 1, 'one tab for the doc after the reload');
    assert.equal(tabIds.includes(deep.id) || tabIds.includes(sub.id), false, 'no tab of a sub-page after the reload');
  } finally {
    await closeContext(c);
  }
});

test('sub-pages: at desktop width the row is a line of chips; at phone width (390x800) it scrolls sideways and the page does not', async () => {
  const root = await newDoc(uniqueLine('Row shots'));
  for (const t of ['Character design notes', 'Level layouts', 'Sound and music ideas', 'Monetisation draft']) await newSub(root.id, t);
  const desk = await openPage('desk');
  try {
    await openFromDrawer(desk.page, root.id);
    await until(async () => (await pageChipsOf(desk.page, root.id).count()) === 4, 'the desktop row has four sub-page chips');
    const deskRow = rootView(desk.page, root.id).locator('.doc-pages');
    const geo = await deskRow.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, wrap: getComputedStyle(el).flexWrap }));
    assert.equal(geo.wrap, 'nowrap', 'the chips never wrap');
    const chipsH = await pageChipsOf(desk.page, root.id).evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
    assert.ok(chipsH.every((h) => h >= 32), 'every chip is 32 px or more tall');
    await subShot(desk.page, 'subpages-desk-row.png');
    await deskRow.screenshot({ path: path.join(SUB_SHOTS, 'subpages-desk-row-only.png'), animations: 'disabled' });
  } finally {
    await closeContext(desk);
  }

  const c = await openPage('phone', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pg = c.page;
    await openFromDrawer(pg, root.id);
    await until(async () => (await pageChipsOf(pg, root.id).count()) === 4, 'the phone row has four sub-page chips');
    const row = rootView(pg, root.id).locator('.doc-pages');
    const geo = await row.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, ov: getComputedStyle(el).overflowX }));
    assert.ok(geo.sw > geo.cw, `the row scrolls sideways (${geo.sw} > ${geo.cw})`);
    assert.equal(geo.ov, 'auto', 'the row scrolls with overflow-x auto');
    assert.equal(await pg.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, 'the page does not scroll sideways');
    const more = await pageChipsOf(pg, root.id).first().locator('.doc-page-more').boundingBox();
    assert.ok(more.width >= 44 && more.height >= 44, `the sub-page menu is 44 px at phone width (${more.width}x${more.height})`);
    await row.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    const addBox = await addOf(pg, root.id).boundingBox();
    assert.ok(addBox.x + addBox.width <= PHONE.width + 0.5, 'the + is reachable by scrolling');
    await subShot(pg, 'subpages-phone-row.png');
    await row.screenshot({ path: path.join(SUB_SHOTS, 'subpages-phone-row-only.png'), animations: 'disabled' });
  } finally {
    await closeContext(c);
  }
});

test('sub-pages: a deep path at phone width (390x800): the path and chips scroll in their row, and the page does not scroll sideways', async () => {
  const root = await newDoc(uniqueLine('Deep phone'));
  const a = await newSub(root.id, 'Character design notes');
  const b = await newSub(a.id, 'Level layouts for the first world');
  for (const t of ['Sound and music ideas', 'Monetisation draft', 'Boss fights', 'Save and load rules']) await newSub(b.id, t);
  const c = await openPage('phone', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pg = c.page;
    await openFromDrawer(pg, root.id);
    await pageChipOf(pg, root.id, a.id).locator('.doc-page-name').click();
    await until(async () => (await shownPage(pg, root.id)) === a.id, 'the middle page is shown');
    await pageChipOf(pg, root.id, b.id).locator('.doc-page-name').click();
    await until(async () => (await shownPage(pg, root.id)) === b.id, 'the deepest page of the set is shown');
    await until(() => pathIs(pg, root.id, ['Main', 'Character design notes', 'Level layouts for the first world']), 'the path has three steps');
    await until(async () => (await pageChipsOf(pg, root.id).count()) === 4, 'the four chips show');
    const row = rootView(pg, root.id).locator('.doc-pages');
    const geo = await row.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
    assert.ok(geo.sw > geo.cw, `the row scrolls sideways (${geo.sw} > ${geo.cw})`);
    assert.equal(await pg.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, 'the page does not scroll sideways');
    const steps = await rootView(pg, root.id).locator('.doc-crumb').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
    assert.ok(steps.every((h) => h >= 44), `every step is 44 px at phone width (${steps.join(', ')})`);
    await subShot(pg, 'subpages-phone-deep.png');
    await row.screenshot({ path: path.join(SUB_SHOTS, 'subpages-phone-deep-row-only.png'), animations: 'disabled' });
  } finally {
    await closeContext(c);
  }
});

test('sub-pages: Move to... moves a sub-page under another top-level doc; this tab stays on Main, and the doc shows the page under it', async () => {
  const root = await newDoc(uniqueLine('Move from'));
  const target = await newDoc(uniqueLine('Move to'));
  const sub = await newSub(root.id, 'Moving page');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, root.id);
    await until(() => pageChipOf(pg, root.id, sub.id).isVisible(), 'the sub-page chip shows');
    await pageChipOf(pg, root.id, sub.id).locator('.doc-page-more').click();
    await menuItem(pg, 'move').click();
    await moveModal(pg).waitFor({ state: 'visible' });
    assert.equal(await moveModal(pg).getAttribute('aria-label'), 'Move "Moving page"', 'the dialog is titled with the doc');
    assert.equal(await pg.locator('#modal-root .doc-move-option').first().textContent(), 'None (top level)', 'None (top level) comes first');
    assert.equal(await pg.locator('#modal-root .doc-move-option[aria-pressed="true"]').getAttribute('data-target'), root.id, 'the current parent is picked');
    await moveOption(pg, target.id).click();
    await pg.locator('#modal-root .modal-actions .btn.primary').click();
    await pg.locator('#modal-root .modal').waitFor({ state: 'detached' });

    await until(async () => (await subPagesOf(target.id)).some((d) => d.id === sub.id), 'the server has the sub-page under the target', 8000);
    assert.equal(await shownPage(pg, root.id), root.id, 'this tab stays on Main');
    await until(async () => (await pageChipOf(pg, root.id, sub.id).count()) === 0, 'the moved page left this doc');

    // The target doc opens with the moved page under it: the path is Main › Moving page there.
    await openFromDrawer(pg, target.id);
    await pageChipOf(pg, target.id, sub.id).locator('.doc-page-name').click();
    await until(async () => (await shownPage(pg, target.id)) === sub.id, 'the moved page is shown in the target');
    await until(() => pathIs(pg, target.id, ['Main', 'Moving page']), 'the path is Main › Moving page in the target');
    assert.equal(await crumbLinkOf(pg, target.id, target.id).count(), 1, 'the target is a step of the path');
  } finally {
    await closeContext(c);
  }
});

test('sub-pages: Move to... does not offer a doc its own sub-pages (a cycle), and the server refuses the move', async () => {
  const top = await newDoc(uniqueLine('Cycle top'));
  const kid = await newSub(top.id, 'Cycle kid');
  await newSub(kid.id, 'Cycle grand');
  const other = await newDoc(uniqueLine('Cycle other'));
  const c = await openPage('web');
  try {
    const pg = c.page;
    // From the drawer's ⋯ of the top-level doc.
    await openDrawer(pg);
    await pg.locator(`#doc-list .doc-card[data-doc="${top.id}"] .doc-more`).click();
    await menuItem(pg, 'move').click();
    await moveModal(pg).waitFor({ state: 'visible' });
    const offered = await pg.locator('#modal-root .doc-move-option').evaluateAll((els) => els.map((e) => e.dataset.target));
    assert.ok(offered.includes('none') && offered.includes(other.id), 'the top-level docs are offered');
    assert.equal(offered.includes(top.id), false, 'the doc itself is not offered');
    assert.equal(offered.includes(kid.id), false, 'its sub-page is not offered');
    assert.equal(await refusedWith(api('POST', `/api/docs/${top.id}/move`, { parent: kid.id })), 400, 'the server refuses the cycle');
    assert.equal((await api('GET', '/api/docs')).docs.find((d) => d.id === top.id).parent, null, 'the doc did not move');
    await pg.locator('#modal-root .modal-actions .btn:not(.primary)').click();
    await moveModal(pg).waitFor({ state: 'detached' });
  } finally {
    await closeContext(c);
  }
});

test('sub-pages: Move to... refuses a move that would pass 4 levels: that choice is off with the reason, and the server refuses it too', async () => {
  const top = await newDoc(uniqueLine('Deep top'));
  const l2 = await newSub(top.id, 'D2');
  const l3 = await newSub(l2.id, 'D3');
  await newSub(l3.id, 'D4');
  const other = await newDoc(uniqueLine('Deep other'));
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, top.id);
    await until(() => crumbOf(pg, top.id, top.id).locator('.doc-crumb-more').isVisible(), 'the top-level step has its ⋯');
    await crumbOf(pg, top.id, top.id).locator('.doc-crumb-more').click();
    await menuItem(pg, 'move').click();
    await moveModal(pg).waitFor({ state: 'visible' });
    const opt = moveOption(pg, other.id);
    assert.equal(await opt.isDisabled(), true, 'the choice that would be too deep is off');
    assert.match(await opt.textContent(), /Too deep/, 'the reason shows');
    assert.equal(await moveOption(pg, 'none').isDisabled(), false, 'None (top level) is on');
    assert.equal(await refusedWith(api('POST', `/api/docs/${top.id}/move`, { parent: other.id })), 400, 'the server refuses it too');
    await pg.locator('#modal-root .modal-actions .btn:not(.primary)').click();
    await moveModal(pg).waitFor({ state: 'detached' });
  } finally {
    await closeContext(c);
  }
});

test('sub-pages: Move to None (top level) makes a sub-page a doc of its own; this tab stays on Main', async () => {
  const root = await newDoc(uniqueLine('Out from'));
  const sub = await newSub(root.id, 'Out page');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, root.id);
    await pageChipOf(pg, root.id, sub.id).locator('.doc-page-more').click();
    await menuItem(pg, 'move').click();
    await moveModal(pg).waitFor({ state: 'visible' });
    await moveOption(pg, 'none').click();
    await pg.locator('#modal-root .modal-actions .btn.primary').click();
    await pg.locator('#modal-root .modal').waitFor({ state: 'detached' });

    await until(async () => (await api('GET', '/api/docs')).docs.find((d) => d.id === sub.id).parent === null, 'the server has it at the top level', 8000);
    assert.equal(await shownPage(pg, root.id), root.id, 'this tab stays on Main');
    await openDrawer(pg);
    assert.equal(await pg.locator(`#doc-list .doc-card[data-doc="${sub.id}"]`).count(), 1, 'the doc is in the drawer now');
    await closeDrawer(pg);
    // Opened on its own, it has no path above it.
    await openFromDrawer(pg, sub.id);
    await until(() => pathIs(pg, sub.id, ['Main']), 'its path is just Main');
  } finally {
    await closeContext(c);
  }
});

test('sub-pages: the chat follows the page on show, three levels down; a message sent there is tagged with that page and shows only there', async () => {
  const root = await newDoc(uniqueLine('Chat pages'));
  const sub = await newSub(root.id, 'Chat sub');
  const deep = await newSub(sub.id, 'Chat deep');
  const onMain = uniqueLine('Tagged to Main');
  const onSub = uniqueLine('Tagged to the sub-page');
  const onDeep = uniqueLine('Tagged three levels down');
  mock.ownerEntry(onMain, { docId: root.id });
  mock.ownerEntry(onSub, { docId: sub.id });
  mock.ownerEntry(onDeep, { docId: deep.id });
  const c = await openPage('web', { viewport: DOC_VIEWPORT });
  try {
    const pg = c.page;
    await openFromDrawer(pg, root.id);
    await until(() => bubbleWith(pg, onMain).first().isVisible(), "Main's message shows in the chat", 8000);
    assert.equal(await bubbleWith(pg, onSub).first().isVisible(), false, "the sub-page's message is hidden on Main");

    await pageChipOf(pg, root.id, sub.id).locator('.doc-page-name').click();
    await until(() => bubbleWith(pg, onSub).first().isVisible(), "the sub-page's message shows once it is on show", 5000);
    assert.equal(await bubbleWith(pg, onMain).first().isVisible(), false, "Main's message is hidden on the sub-page");

    await pageChipOf(pg, root.id, deep.id).locator('.doc-page-name').click();
    await until(() => bubbleWith(pg, onDeep).first().isVisible(), "the deep page's message shows once it is on show", 5000);
    assert.equal(await bubbleWith(pg, onSub).first().isVisible(), false, "the sub-page's message is hidden on the deep page");

    // A message sent from the deep page's chat carries the deep page's id, and shows there.
    const line = uniqueLine('Sent from the deep page');
    await sendPm(pg, line);
    await until(() => bubbleWith(pg, line).first().isVisible(), 'the sent message shows on the deep page', 5000);
    const view = mock.seen.pmViews.at(-1);
    assert.equal(view.kind, 'doc');
    assert.equal(view.docId, deep.id, 'the message is tagged with the deep page');
    assert.equal(view.label, 'Chat deep', 'the view names the deep page');

    await crumbLinkOf(pg, root.id, root.id).click();
    await until(() => bubbleWith(pg, onMain).first().isVisible(), 'Main shows its messages again', 5000);
    assert.equal(await bubbleWith(pg, line).first().isVisible(), false, 'the deep page message is hidden on Main');
  } finally {
    await closeContext(c);
  }
});

// ---- blank sketches (Add drawing): the toolbar button, the right-click item, the picture button's menu, drawing on a canvas, and what is saved -------------

// A PNG file on disk: its width and height, and its first pixel as [r, g, b]. The first pixel of the first row is not changed
// by any PNG row filter, so it is the colour the picture was filled with.
function pngOnDisk(file) {
  const buf = fs.readFileSync(file);
  const idat = [];
  for (let p = 8; p + 8 <= buf.length;) {
    const len = buf.readUInt32BE(p);
    if (buf.toString('latin1', p + 4, p + 8) === 'IDAT') idat.push(buf.subarray(p + 8, p + 8 + len));
    p += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), pixel: [...raw.subarray(1, 4)] };
}
// The pixels of an 8-bit RGB or RGBA PNG (not interlaced): its size, channels and the unfiltered rows. Only what the test needs.
function pngPixels(buf) {
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'a PNG file');
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  const chans = { 2: 3, 6: 4 }[buf[25]];
  assert.ok(buf[24] === 8 && chans, 'the PNG is 8-bit RGB or RGBA');
  assert.equal(buf[28], 0, 'the PNG is not interlaced');
  const idat = [];
  for (let p = 8; p + 8 <= buf.length;) {
    const len = buf.readUInt32BE(p);
    if (buf.toString('latin1', p + 4, p + 8) === 'IDAT') idat.push(buf.subarray(p + 8, p + 8 + len));
    p += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * chans;
  const out = Buffer.alloc(stride * h);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= chans ? cur[x - chans] : 0;
      const b = prev[x];
      const c = x >= chans ? prev[x - chans] : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else assert.equal(filter, 0, 'a known PNG row filter');
      cur[x] = (line[x] + pred) & 255;
    }
    prev = cur;
  }
  return { w, h, chans, data: out };
}
// The ink of a picture: how many pixels are not white (or see-through), and the box they fill, as fractions of the picture.
function inkOf(png) {
  let n = 0;
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (let y = 0; y < png.h; y++) {
    for (let x = 0; x < png.w; x++) {
      const i = (y * png.w + x) * png.chans;
      if (png.chans === 4 && png.data[i + 3] === 0) continue;
      if (png.data[i] >= 200 && png.data[i + 1] >= 200 && png.data[i + 2] >= 200) continue;
      n++;
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
  }
  return { n, box: n ? [x0 / png.w, y0 / png.h, (x1 + 1) / png.w, (y1 + 1) / png.h] : null };
}

// The blank canvas is 1600 by 1000. Its display copy is shrunk to 1568 on the long side when it is uploaded (images.js MAX_EDGE),
// so the picture block and the file kept for it are 1568 by 980. The full-size original beside that file is 1600 by 1000.
const CANVAS = { w: 1600, h: 1000 };
const SHOWN = { w: 1568, h: 980 };
// The picture blocks of a doc on disk, in order, and the file the server keeps for one of their assets.
const picturesOnDisk = (id) => diskDoc(id).blocks.map((b) => b.node).filter((n) => n.type === 'docImage');
const pictureFile = (id, asset) => path.join(mock.home, 'docs', id, 'assets', `${asset}.png`);
// The width slider of the draw bar, set the way a drag sets it (an input event).
async function setDrawWidth(bar, value) {
  await bar.locator('.doc-draw-width').evaluate((el, v) => {
    el.value = String(v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}
// One stroke drawn with the mouse on a picture: the points are 0..1 of its box, pressed, moved through and released.
async function mouseStroke(pg, box, pts) {
  const at = (fx, fy) => ({ x: box.x + box.width * fx, y: box.y + box.height * fy });
  const first = at(pts[0][0], pts[0][1]);
  await pg.mouse.move(first.x, first.y);
  await pg.mouse.down();
  for (const q of pts.slice(1)) {
    const p = at(q[0], q[1]);
    await pg.mouse.move(p.x, p.y, { steps: 6 });
  }
  await pg.mouse.up();
}

test('Add drawing: the toolbar button puts a 1600 by 1000 sketch after the caret\'s paragraph, not at the end, in draw mode; a pen stroke is saved and Done ends it', async () => {
  const doc = await newDoc('Add drawing toolbar');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('Top line');
    await pg.keyboard.press('Enter');
    await pg.keyboard.type('Middle line');
    await pg.keyboard.press('Enter');
    await pg.keyboard.type('Last line');
    await saved(pg, doc.id);

    // The caret goes into the middle paragraph, then the toolbar's Add drawing button is pressed.
    await blockOf(pg, doc.id, 1).click();
    await pg.keyboard.press('End');
    await view.locator('.doc-tool[data-cmd="drawing"]').click();
    await until(async () => (await view.locator('figure.doc-img').count()) === 1, 'the drawing is in the sheet', 12000);
    await pictureLoaded(pg, doc.id);
    const bar = view.locator('figure.doc-img .doc-draw-bar');
    await until(() => bar.isVisible(), 'the figure is in draw mode: the draw bar shows');
    await saved(pg, doc.id);
    // The picture file as it is before any stroke: the strokes must not change it.
    const asset = picturesOnDisk(doc.id)[0].attrs.asset;
    const assetFile = pictureFile(doc.id, asset);
    const assetBefore = sha(fs.readFileSync(assetFile));

    // It sits right after the middle paragraph, with the last paragraph after it.
    const around = await view.locator('figure.doc-img').evaluate((f) => [f.previousElementSibling.textContent, f.nextElementSibling.textContent]);
    assert.deepEqual(around, ['Middle line', 'Last line'], 'the drawing goes after the caret\'s paragraph, not at the end');
    const natural = await view.locator('figure.doc-img img').evaluate((img) => [img.naturalWidth, img.naturalHeight]);
    assert.deepEqual(natural, [SHOWN.w, SHOWN.h], 'the picture on the sheet is the display copy, 1568 by 980');

    // One pen stroke with the mouse across the drawing, then Done.
    await bar.locator('[data-tool="pen"]').click();
    const box = await view.locator('figure.doc-img svg.doc-strokes').boundingBox();
    await mouseStroke(pg, box, [[0.1, 0.3], [0.4, 0.5], [0.7, 0.35], [0.9, 0.6]]);
    await until(async () => (await view.locator('figure.doc-img svg.doc-strokes > *').count()) === 1, 'the pen stroke is drawn on screen');
    await bar.locator('[data-act="done"]').click();
    await until(() => bar.isHidden(), 'draw mode ends');
    await saved(pg, doc.id);

    // On the server: the middle paragraph, then the drawing with one stroke, then the last paragraph.
    const blocks = (await getDoc(doc.id)).blocks;
    assert.deepEqual(blocks.map((b) => b.node.type), ['paragraph', 'paragraph', 'docImage', 'paragraph'], 'the drawing is the third block, after the middle paragraph');
    assert.deepEqual(blocks.map((b) => textOf(b.node)).filter((t) => t), ['Top line', 'Middle line', 'Last line']);
    const pic = blocks[2].node;
    assert.deepEqual([pic.attrs.w, pic.attrs.h], [SHOWN.w, SHOWN.h], 'the block is the display copy, 1568 by 980');
    assert.deepEqual(pic.attrs.strokes.map((k) => k.k), ['pen'], 'the server has the one pen stroke');
    assert.equal(pic.attrs.asset, asset, 'the block is the same asset');
    // The full-size original of the canvas is kept beside the display copy: 1600 by 1000.
    const orig = path.join(mock.home, 'docs', doc.id, 'assets', `${pic.attrs.asset}.orig.png`);
    await until(() => fs.existsSync(orig), 'the original of the canvas is saved', 8000);
    const origPng = pngOnDisk(orig);
    assert.deepEqual([origPng.w, origPng.h], [CANVAS.w, CANVAS.h], 'the original is the canvas, 1600 by 1000');

    // The PM's read of the doc: the picture line gives the flattened copy of the markup, a PNG beside the asset.
    const read = await api('GET', `/api/docs/${doc.id}/pm/read`);
    const line = read.text.split('\n').find((l) => l.includes(`file ${assetFile}`));
    assert.ok(line, 'the PM read has the picture line with its file');
    const m = /flattened (\S+\.marked-[0-9a-f]{8}\.png)\)/.exec(line);
    assert.ok(m, 'the picture line gives the flattened copy: ' + line);
    const flat = m[1];
    // (1) the line gives an absolute path, in the doc's assets folder, named for this asset.
    assert.ok(path.isAbsolute(flat), 'the flattened path is absolute');
    assert.equal(path.dirname(flat), path.dirname(assetFile), 'the flattened copy is beside the asset');
    assert.ok(path.basename(flat).startsWith(`${asset}.marked-`), 'the flattened copy is named for this asset');
    // (2) the file exists, and is a PNG of the display copy's size.
    assert.ok(fs.existsSync(flat), 'the flattened copy is on disk');
    const flatBytes = fs.readFileSync(flat);
    const flatPng = pngOnDisk(flat);
    assert.deepEqual([flatPng.w, flatPng.h], [SHOWN.w, SHOWN.h], 'the flattened copy is the display copy\'s size, 1568 by 980');
    // (3) it differs from the asset, and the asset file is unchanged by the stroke.
    assert.notEqual(sha(flatBytes), sha(fs.readFileSync(assetFile)), 'the flattened copy is not the asset file');
    assert.equal(sha(fs.readFileSync(assetFile)), assetBefore, 'the asset file is unchanged by the stroke');
    // (4) it is not blank: the stroke is drawn on it, inside the area the stroke was drawn across.
    const ink = inkOf(pngPixels(flatBytes));
    assert.ok(ink.n > 50, 'the flattened copy has the stroke drawn on it: ' + ink.n + ' pixels');
    assert.ok(ink.box[0] >= 0.05 && ink.box[2] <= 0.95 && ink.box[1] >= 0.2 && ink.box[3] <= 0.7,
      'the ink is where the stroke was drawn: ' + ink.box.map((v) => v.toFixed(3)).join(', '));
    await shot(pg, 'docs-add-drawing-toolbar.png');
  } finally {
    await closeContext(c);
  }
});

test('Add drawing: right-click Add drawing puts the canvas after that line, opens the draw bar, and saves a white PNG', async () => {
  const doc = await newDoc('Blank canvas check');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('First line');
    await pg.keyboard.press('Enter');
    await pg.keyboard.type('Second line');
    await pg.keyboard.press('Enter');
    await pg.keyboard.type('Third line');
    await saved(pg, doc.id);

    // Right-click the second line: its menu's Add drawing puts the picture after it.
    await rightClick(blockOf(pg, doc.id, 1));
    await until(() => menuLoc(pg).isVisible(), 'the menu opens on a right-click');
    await pg.locator('.doc-menu [data-act="insert-canvas"]').click();
    await until(async () => (await view.locator('figure.doc-img').count()) === 1, 'the blank canvas is in the sheet', 12000);
    await until(() => view.locator('figure.doc-img .doc-draw-bar').isVisible(), 'the draw bar opens at once');
    await pictureLoaded(pg, doc.id);
    await saved(pg, doc.id);

    const around = await view.locator('figure.doc-img').evaluate((f) => [f.previousElementSibling.textContent, f.nextElementSibling.textContent]);
    assert.deepEqual(around, ['Second line', 'Third line'], 'the picture sits where the menu was');
    const natural = await view.locator('figure.doc-img img').evaluate((img) => [img.naturalWidth, img.naturalHeight]);
    assert.deepEqual(natural, [SHOWN.w, SHOWN.h], 'the picture on the sheet is the display copy, 1568 by 980');

    const pics = picturesOnDisk(doc.id);
    assert.equal(pics.length, 1);
    assert.equal(pics[0].attrs.w, SHOWN.w);
    assert.equal(pics[0].attrs.h, SHOWN.h);
    assert.deepEqual(pics[0].attrs.strokes, [], 'a new blank canvas has no marks');
    const png = pngOnDisk(pictureFile(doc.id, pics[0].attrs.asset));
    assert.deepEqual([png.w, png.h, png.pixel], [SHOWN.w, SHOWN.h, [255, 255, 255]], 'the saved picture is a white PNG, the display copy of the canvas');
    await shot(pg, 'docs-blank-canvas-added.png');
  } finally {
    await closeContext(c);
  }
});

test('blank canvas: a pen in another colour and width, an arrow and a box, Undo and Redo; the marks and the PNG survive a reload, and Undo still works', async () => {
  const doc = await newDoc('Blank canvas draw');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await view.locator('.doc-tool[data-cmd="image"]').click();
    await until(() => pg.locator('.doc-menu [data-act="blank-canvas"]').isVisible(), 'the picture menu opens');
    await pg.locator('.doc-menu [data-act="blank-canvas"]').click();
    const bar = view.locator('figure.doc-img .doc-draw-bar');
    await until(() => bar.isVisible(), 'the draw bar opens for the blank canvas');
    await pictureLoaded(pg, doc.id);
    const box = await view.locator('figure.doc-img svg.doc-strokes').boundingBox();
    const marks = () => view.locator('figure.doc-img svg.doc-strokes > *').count();

    // A pen in the second colour (Amber) and a wider line.
    await bar.locator('[data-tool="pen"]').click();
    await bar.locator('[data-color]').nth(1).click();
    await setDrawWidth(bar, 0.02);
    await mouseStroke(pg, box, [[0.1, 0.8], [0.3, 0.7], [0.5, 0.85], [0.9, 0.75]]);
    // An arrow, then a box, in the same colour and width.
    await bar.locator('[data-tool="arrow"]').click();
    await mouseStroke(pg, box, [[0.15, 0.2], [0.45, 0.35]]);
    await bar.locator('[data-tool="box"]').click();
    await mouseStroke(pg, box, [[0.55, 0.15], [0.85, 0.45]]);
    await until(async () => (await marks()) === 3, 'three marks on the canvas');
    await saved(pg, doc.id);

    const kinds = () => picturesOnDisk(doc.id)[0].attrs.strokes;
    let saidStrokes = kinds();
    assert.deepEqual(saidStrokes.map((s) => s.k), ['pen', 'arrow', 'box'], 'pen, arrow, box are saved in order');
    assert.equal(saidStrokes[0].c, '#e8930f', 'the pen is Amber');
    assert.equal(saidStrokes[0].w, 0.02, 'the pen keeps the width the slider gave');

    // Undo takes the box off; Redo puts it back; Undo and Redo are saved.
    await bar.locator('[data-act="undo"]').click();
    await until(async () => (await marks()) === 2, 'Undo takes the box off the screen');
    await saved(pg, doc.id);
    assert.deepEqual(kinds().map((s) => s.k), ['pen', 'arrow'], 'Undo is saved');
    await bar.locator('[data-act="redo"]').click();
    await until(async () => (await marks()) === 3, 'Redo puts the box back on the screen');
    await saved(pg, doc.id);
    assert.deepEqual(kinds().map((s) => s.k), ['pen', 'arrow', 'box'], 'Redo is saved');
    // A new stroke after an Undo clears the redo steps: Redo has nothing to put back after it.
    await bar.locator('[data-act="undo"]').click();
    await until(async () => (await marks()) === 2, 'Undo again');
    await bar.locator('[data-tool="box"]').click();
    await mouseStroke(pg, box, [[0.6, 0.6], [0.9, 0.9]]);
    await until(async () => (await marks()) === 3, 'a new box');
    await bar.locator('[data-act="redo"]').click();
    assert.equal(await marks(), 3, 'Redo does nothing after a new stroke');
    await bar.locator('[data-act="done"]').click();
    await until(() => bar.isHidden(), 'draw mode ends');
    await saved(pg, doc.id);
    saidStrokes = kinds();
    assert.deepEqual(saidStrokes.map((s) => s.k), ['pen', 'arrow', 'box'], 'the new box is the last mark');

    // After a reload the marks are drawn, the PNG is still white, and Undo still takes the last mark off.
    const asset = picturesOnDisk(doc.id)[0].attrs.asset;
    await pg.reload({ waitUntil: 'load' });
    await pg.locator('#project-list .proj[data-project="anvil"]').waitFor({ state: 'attached' });
    await openFromDrawer(pg, doc.id);
    await until(async () => (await view.locator('figure.doc-img svg.doc-strokes > *').count()) === 3, 'the marks are drawn after a reload', 12000);
    const png = pngOnDisk(pictureFile(doc.id, asset));
    assert.deepEqual([png.w, png.h, png.pixel], [SHOWN.w, SHOWN.h, [255, 255, 255]], 'the PNG is kept as it was');
    await view.locator('figure.doc-img img').dblclick();
    await until(() => bar.isVisible(), 'draw mode after a reload');
    await bar.locator('[data-act="undo"]').click();
    await until(async () => (await marks()) === 2, 'Undo works after a reload');
    await bar.locator('[data-act="done"]').click();
    await saved(pg, doc.id);
    assert.deepEqual(kinds().map((s) => s.k), ['pen', 'arrow'], 'the Undo after the reload is saved');
  } finally {
    await closeContext(c);
  }
});

test('Add drawing: the picture button opens a menu of Upload picture and Add drawing; the keyboard reaches both, and Escape gives the focus back', async () => {
  const doc = await newDoc('Picture menu check');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('Keyboard line');
    await saved(pg, doc.id);

    // Keyboard: the picture button takes the focus, Enter opens the menu, its first item has the focus.
    await view.locator('.doc-tool[data-cmd="image"]').focus();
    await pg.keyboard.press('Enter');
    await until(() => menuLoc(pg).isVisible(), 'the picture menu opens from the keyboard');
    const items = await pg.locator('.doc-menu [role="menuitem"]').allTextContents();
    assert.deepEqual(items, ['Upload picture', 'Add drawing']);
    assert.equal(await pg.locator('.doc-menu [data-act="upload-picture"]').evaluate((el) => el === document.activeElement), true, 'the first item has the focus');
    await pg.keyboard.press('ArrowDown');
    await pg.keyboard.press('Enter');
    await until(async () => (await view.locator('figure.doc-img').count()) === 1, 'Add drawing from the keyboard adds the picture', 12000);
    await until(() => view.locator('figure.doc-img .doc-draw-bar').isVisible(), 'the draw bar opens');
    await saved(pg, doc.id);
    assert.equal(picturesOnDisk(doc.id).length, 1);

    // Escape closes a menu opened with the mouse, and the focus goes back to the editor.
    await view.locator('.doc-tool[data-cmd="image"]').click();
    await until(() => menuLoc(pg).isVisible(), 'the menu opens from the mouse');
    await pg.keyboard.press('Escape');
    await until(() => menuLoc(pg).isHidden(), 'Escape closes the picture menu');
    assert.equal(await pg.evaluate(() => !!document.activeElement.closest('.ProseMirror')), true, 'the focus is back in the doc');
    assert.equal(picturesOnDisk(doc.id).length, 1, 'Escape adds nothing');
  } finally {
    await closeContext(c);
  }
});

test('blank canvas, dark theme: the backdrop is the doc sheet\'s colour, not pure white', async () => {
  const doc = await newDoc('Blank canvas dark');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await pg.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pg.keyboard.type('Dark line');
    await saved(pg, doc.id);
    await view.locator('.doc-tool[data-cmd="image"]').click();
    await until(() => pg.locator('.doc-menu [data-act="blank-canvas"]').isVisible(), 'the picture menu opens');
    await pg.locator('.doc-menu [data-act="blank-canvas"]').click();
    await until(async () => (await view.locator('figure.doc-img').count()) === 1, 'the blank canvas is in the sheet', 12000);
    await pictureLoaded(pg, doc.id);
    await saved(pg, doc.id);

    const sheet = await view.locator('.doc-page').evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.equal(sheet, 'rgb(32, 33, 38)', 'the sheet is the dark paper colour');
    const asset = picturesOnDisk(doc.id)[0].attrs.asset;
    const png = pngOnDisk(pictureFile(doc.id, asset));
    assert.deepEqual(png.pixel, [32, 33, 38], 'the backdrop is the sheet colour');
    assert.notDeepEqual(png.pixel, [255, 255, 255], 'and not white');
    await pg.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  } finally {
    await closeContext(c);
  }
});

test('blank canvas, phone (390x844): the picture menu adds the canvas, a finger draws on it, a resting finger opens no menu, and nothing scrolls sideways', async () => {
  const doc = await newDoc('Phone canvas');
  const c = await openPage('phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    const view = viewOf(pg, doc.id);
    await editorOf(pg, doc.id).tap();
    await pg.keyboard.type('Phone line');
    await saved(pg, doc.id);

    await view.locator('.doc-tool[data-cmd="image"]').tap();
    await until(() => pg.locator('.doc-menu [data-act="blank-canvas"]').isVisible(), 'the picture menu opens on the phone');
    const items = await pg.locator('.doc-menu [data-act]').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
    assert.ok(items.every((h) => h >= 44), `the menu rows are 44 px or more: ${items.join(', ')}`);
    await pg.locator('.doc-menu [data-act="blank-canvas"]').tap();
    await until(async () => (await view.locator('figure.doc-img').count()) === 1, 'the blank canvas is in the sheet', 12000);
    const bar = view.locator('figure.doc-img .doc-draw-bar');
    await until(() => bar.isVisible(), 'the draw bar opens on the phone');
    await pictureLoaded(pg, doc.id);
    await saved(pg, doc.id);

    // The draw bar's buttons and slider are 44 px or more, so a finger can hit them.
    const sizes = await bar.locator('button, input').evaluateAll((els) => els.map((e) => Math.min(e.getBoundingClientRect().width, e.getBoundingClientRect().height)));
    assert.ok(sizes.every((n) => n >= 44), `the draw bar targets are 44 px or more: ${sizes.join(', ')}`);

    // A finger on the canvas draws. It rests in the middle of the stroke first: a long press elsewhere would open the menu.
    const svgBox = await view.locator('figure.doc-img svg.doc-strokes').boundingBox();
    const at = (fx, fy) => ({ x: svgBox.x + svgBox.width * fx, y: svgBox.y + svgBox.height * fy });
    const cdp = await c.ctx.newCDPSession(pg);
    const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
    await touch('touchStart', [at(0.1, 0.8)]);
    await sleep(700);
    assert.equal(await pg.locator('.doc-menu').count(), 0, 'a resting finger on the canvas being drawn on opens no menu');
    for (const [fx, fy] of [[0.3, 0.7], [0.5, 0.85], [0.8, 0.75]]) await touch('touchMove', [at(fx, fy)]);
    await touch('touchEnd', []);
    await until(async () => (await view.locator('figure.doc-img svg.doc-strokes > *').count()) === 1, 'the finger stroke is drawn');
    await saved(pg, doc.id);
    const strokes = picturesOnDisk(doc.id)[0].attrs.strokes;
    assert.deepEqual(strokes.map((s) => s.k), ['pen'], 'the finger made one pen stroke');
    assert.ok(strokes[0].p.length >= 2, 'the stroke has its points');

    const sw = await pg.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(sw <= PHONE.width, `no sideways scroll on the phone: ${sw} px`);
    await shot(pg, 'docs-blank-canvas-phone.png');
  } finally {
    await closeContext(c);
  }
});

// ---- show: the PM puts a doc's tab in front of the owner ------------------------------------------------------

test('show: the PM puts a doc in front; its tab opens once and is active, a sub-page shows on the same tab, and Main comes back', async () => {
  const root = await newDoc(uniqueLine('Front check'));
  const sub = await newSub(root.id, 'Front sub-page');
  const c = await openPage('web');
  try {
    const pg = c.page;
    // Nothing of this doc is open on the page: the PM's show makes the tab (the tabs message comes first, then the focus).
    await api('POST', `/api/docs/${root.id}/show`);
    await until(async () => (await pg.locator(`#tabbar .tab[data-id="${root.id}"]`).count()) === 1, 'the doc tab opens');
    await until(async () => (await pg.locator(`#tabbar .tab[data-id="${root.id}"]`).getAttribute('aria-selected')) === 'true', 'the doc tab is active');
    await until(() => rootView(pg, root.id).isVisible(), 'the doc is shown');
    assert.equal(await shownPage(pg, root.id), root.id, 'Main is shown');
    assert.deepEqual((await docTabIds(pg)).filter((x) => x === root.id), [root.id], 'one tab for the doc');

    // A sub-page: the doc's own tab shows that page, and no tab is added for it.
    await api('POST', `/api/docs/${sub.id}/show`);
    await until(async () => (await shownPage(pg, root.id)) === sub.id, 'the sub-page is shown in the doc tab');
    assert.equal(await pg.locator(`#tabbar .tab[data-id="${root.id}"]`).getAttribute('aria-selected'), 'true', 'the doc tab stays active');
    assert.deepEqual((await docTabIds(pg)).filter((x) => x === root.id || x === sub.id), [root.id], 'still one tab, and none for the sub-page');
    await until(() => (mock.state.tabs || []).some((t) => t.kind === 'doc' && t.id === root.id && t.page === sub.id), 'the server keeps the page', 5000);

    // Main again, from the doc itself.
    await api('POST', `/api/docs/${root.id}/show`);
    await until(async () => (await shownPage(pg, root.id)) === root.id, 'Main is shown again');
    assert.deepEqual(mock.state.tabs.filter((t) => t.id === root.id), [{ kind: 'doc', id: root.id }], 'the saved tab is on Main');
  } finally {
    await closeContext(c);
  }
});

test('show: a doc that is already open is shown on its page, and another doc\'s tab stays where it was', async () => {
  const seed = await seededDoc();
  const other = await newDoc(uniqueLine('Second front'));
  const sub = await newSub(other.id, 'Second sub-page');
  const c = await openPage('web');
  try {
    const pg = c.page;
    await openFromDrawer(pg, seed.id);
    await api('POST', `/api/docs/${other.id}/show`);
    await until(async () => (await pg.locator(`#tabbar .tab[data-id="${other.id}"]`).getAttribute('aria-selected')) === 'true', 'the other doc is in front');
    assert.deepEqual((await docTabIds(pg)).filter((x) => x === seed.id || x === other.id), [seed.id, other.id], 'the open tab keeps its place, the new one comes after it');
    // The first doc's tab is not active now; showing its sub-page brings it back to the front on that page.
    await api('POST', `/api/docs/${sub.id}/show`);
    await until(async () => (await shownPage(pg, other.id)) === sub.id, 'the sub-page of the second doc is shown');
    assert.equal(await pg.locator(`#tabbar .tab[data-id="${other.id}"]`).getAttribute('aria-selected'), 'true');
    assert.equal(await pg.locator(`#tabbar .tab[data-id="${seed.id}"]`).getAttribute('aria-selected'), 'false');
    assert.equal((await docTabIds(pg)).filter((x) => x === other.id).length, 1, 'still one tab for the second doc');
  } finally {
    await closeContext(c);
  }
});

test('show: on a phone (390x800) the PM\'s doc comes to the front on its tab, with no sideways scroll', async () => {
  const root = await newDoc(uniqueLine('Phone front'));
  const sub = await newSub(root.id, 'Phone sub-page');
  const c = await openPage('phone', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pg = c.page;
    await api('POST', `/api/docs/${sub.id}/show`);
    await until(() => rootView(pg, root.id).isVisible(), 'the doc is shown on the phone');
    await until(async () => (await shownPage(pg, root.id)) === sub.id, 'the sub-page is shown on the phone');
    assert.equal(await pg.locator(`#tabbar .tab[data-id="${root.id}"]`).getAttribute('aria-selected'), 'true', 'the doc tab is selected');
    const sideways = await pg.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    assert.equal(sideways, false, 'the page does not scroll sideways');
    await shot(pg, 'docs-show-phone.png');
  } finally {
    await closeContext(c);
  }
});

test('no JavaScript error or Content Security Policy complaint in any page during the run', async () => {
  assert.deepEqual(pageErrors, [], 'page errors');
  assert.deepEqual(cspErrors, [], 'CSP complaints');
});
