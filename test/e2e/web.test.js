'use strict';
// Anvil web client end-to-end test (part of npm run e2e). The whole chain runs on 127.0.0.1 with ephemeral ports:
//   Chromium -> nginx stand-in (https, /anvil/ only, Basic auth, strips /anvil, adds the proxy secret)
//            -> the real gateway, server/web.js, proxy listener -> the mock backend.
// The Electron app talks to the mock backend directly, as it does today, and runs at the same time as the browser.
// Run: cd /opt/anvil && xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/web.test.js
// Screenshots go to /tmp/anvil-e2e/web-*.png.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { WebSocket } = require('ws');
const { chromium, _electron } = require('playwright');
const { create } = require('./mock-backend');
const { start: startGateway } = require('../../server/web.js');

const ROOT = path.resolve(__dirname, '..', '..');
const SHOTS = '/tmp/anvil-e2e';
const DESK = { width: 1500, height: 950 };
const PHONE = { width: 390, height: 844 };
// An iPhone's Safari user agent: the phone tests use it so the page takes the touch keys (see A.touchInput in util.js).
const PHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const USER = 'owner';
const PASSWORD = crypto.randomBytes(12).toString('hex');
const BASIC = 'Basic ' + Buffer.from(`${USER}:${PASSWORD}`).toString('base64');
const MASTER = 'master-' + crypto.randomBytes(16).toString('hex');
const WEB_TOKEN = crypto.randomBytes(32).toString('hex');
const PROXY_SECRET = crypto.randomBytes(32).toString('hex');
const OWNER = 'owner@example.test';

let mock, gw, gwPort = 0, standin, tlsDir, caPem, userData, browser, electronApp;
const gwLog = [];
// Every JavaScript error thrown in any page of the test, labelled with the page it came from.
const pageErrors = [];
const openContexts = new Set();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Poll until fn() is truthy; fail with a message after the timeout.
async function until(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(80);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, name), animations: 'disabled' });
const pageUrl = () => `${standin.origin}/anvil/app/renderer/`;
const projectNames = (pg) => pg.locator('#project-list .proj:not(.all) .proj-name').allInnerTexts();
const agentNames = (pg) => pg.locator('#agent-list .agent-card .agent-name').allInnerTexts();
const termText = (pg) => pg.locator('.term-view:not(.hidden) .xterm-rows').innerText().catch(() => '');
// Box of an element in CSS pixels, read after the page has laid it out.
const boxOf = (pg, sel) => pg.locator(sel).boundingBox();
// The AI usage strip's fit, measured in the page (the same measure as ui.test.js): the visible items (drawn ones), the ones that
// stick out of the strip's box, how far apart their middles are, the strip's height and width, and its sideways scroll.
const usageFit = (pg) => pg.evaluate(() => {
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
// The drawer (projects, to dos, agents) starts closed on both screens, and the menu button opens and closes it.
// Both helpers are safe to call in either state.
// Read from the class on #app, which changes at once (the drawer's visibility lags by its slide).
const drawerShown = (pg) => pg.evaluate(() => document.getElementById('app').classList.contains('drawer-open'));
async function openDrawer(pg) {
  if (await drawerShown(pg)) return;
  await pg.locator('#btn-menu').click();
  await pg.locator('#drawer').waitFor({ state: 'visible' });
  // Its slide is over, so a click does not go to where a row was a moment before.
  await pg.locator('#drawer').evaluate((d) => Promise.all(d.getAnimations().map((a) => a.finished.catch(() => {}))));
}
async function closeDrawer(pg) {
  if (!(await drawerShown(pg))) return;
  await pg.locator('#btn-menu').click();
  await pg.locator('#drawer').waitFor({ state: 'hidden' });
}

// A plain request to one of the two servers. tls picks https; the test CA is trusted for the stand-in.
function request(port, { tls = false, method = 'GET', path: p = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const lib = tls ? https : http;
    const req = lib.request({ host: '127.0.0.1', port, method, path: p, headers, ca: caPem }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

// Opens a websocket. Resolves { open: true, ws, first } or { open: false, status } when the server refused it.
function wsOpen(url, opts = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { ca: caPem, ...opts });
    ws.once('open', () => ws.once('message', (data) => resolve({ open: true, ws, first: JSON.parse(String(data)) })));
    ws.on('unexpected-response', (req, res) => { res.resume(); resolve({ open: false, status: res.statusCode }); });
    ws.on('error', (err) => resolve({ open: false, error: err.message }));
  });
}

// Makes a self-signed certificate for 127.0.0.1 in a temp folder, with openssl. Returns the key and cert paths.
function makeCert() {
  tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-web-e2e-tls-'));
  const key = path.join(tlsDir, 'key.pem');
  const cert = path.join(tlsDir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert,
  ], { stdio: 'ignore' });
  caPem = fs.readFileSync(cert);
  return { key: fs.readFileSync(key), cert: caPem };
}

// The Chromium this repo's Playwright was asked to use. The pinned build wants chromium 1248, but only build 1234
// is in the local cache, so 1234 is used when it is there; otherwise Playwright's own build is used.
function chromePath() {
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');
  const old = path.join(cache, 'chromium-1234', 'chrome-linux64', 'chrome');
  return fs.existsSync(old) ? old : undefined;
}

// Stands in for nginx on example.com. Like the production config it serves only /anvil/ (and /anvil itself, which
// redirects), asks for Basic auth on every request and websocket upgrade, strips the /anvil prefix, and sets the proxy
// secret, overwriting anything the client sent. Websocket upgrades are rewritten and piped through as raw sockets.
function startStandIn(tls, getGatewayPort) {
  const realm = { 'WWW-Authenticate': 'Basic realm="Lars"' };
  const sockets = new Set();
  // What the gateway receives: the path with /anvil taken off, the query kept. Null for anything outside /anvil/.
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
      // Request line and headers rewritten: the path without /anvil, the host of the gateway, and the proxy secret.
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

// Opens one page of the web client in a new browser context (Basic auth for the stand-in, self-signed cert trusted).
async function openPage(label, ctxOpts = {}) {
  const ctx = await browser.newContext({
    ignoreHTTPSErrors: true,
    httpCredentials: { username: USER, password: PASSWORD, origin: standin.origin },
    ...ctxOpts,
  });
  openContexts.add(ctx);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(`${label}: ${e.message}`));
  const response = await page.goto(pageUrl(), { waitUntil: 'load' });
  return { ctx, page, response };
}
async function closeContext(c) {
  if (!c) return;
  openContexts.delete(c.ctx);
  await c.ctx.close().catch(() => {});
}

// Clicks something that has just opened over a website's frame. The browser gives a click to what it drew last at that spot, so on
// a busy computer a click right after the opening goes to the website under it. The mouse moves over the thing until the page feels
// it there, then it is clicked.
async function clickOverFrame(pg, selector) {
  const { x, y, width, height } = await pg.locator(selector).boundingBox();
  let n = 0;
  await until(async () => {
    await pg.mouse.move(x + width / 2 + (n++ % 2), y + height / 2);
    return pg.locator(selector).evaluate((el) => el.matches(':hover'));
  }, `the mouse is felt on ${selector}`);
  await pg.locator(selector).click();
}

// Starts the Electron app against the mock backend, with the same launch arguments and environment as ui.test.js.
async function launchElectron() {
  // The wrappit stub first on the PATH, so nothing the app starts reaches the real wrappit.
  const stubBin = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-web-e2e-bin-'));
  fs.symlinkSync(path.join(ROOT, 'test', 'fake', 'wrappit-stub.js'), path.join(stubBin, 'wrappit'));
  electronApp = await _electron.launch({
    executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'),
    // The test runs as root, so the sandbox is off; GPU is off so the busy graphics cards are never touched.
    args: ['--disable-gpu', '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', path.join(ROOT, 'app/main.js')],
    env: {
      ...process.env, ANVIL_URL: mock.url, ANVIL_TOKEN: MASTER, ANVIL_USER_DATA: userData, ANVIL_DISABLE_GPU: '1', ANVIL_TMUX_SOCKET: '/tmp/anvil-e2e.sock',
      PATH: `${stubBin}:${process.env.PATH}`,
      CUDA_VISIBLE_DEVICES: '', __GLX_VENDOR_LIBRARY_NAME: 'mesa', LIBGL_ALWAYS_SOFTWARE: '1',
    },
  });
  const page = await electronApp.firstWindow();
  page.on('pageerror', (e) => pageErrors.push(`electron: ${e.message}`));
  // The drawer starts closed, so the rows are checked as attached, not visible.
  await page.waitForSelector('#project-list .proj', { state: 'attached' });
  return page;
}

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-web-e2e-ud-'));
  mock = await create({ token: MASTER }).listen();
  const tls = makeCert();
  standin = await startStandIn(tls, () => gwPort);
  // The gateway's proxy origin is the stand-in's own origin, so the browser's Origin header passes the gate.
  gw = await startGateway({
    webToken: WEB_TOKEN,
    proxySecret: PROXY_SECRET,
    ownerLogin: OWNER,
    backendUrl: mock.url,
    masterToken: MASTER,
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
  fs.rmSync(tlsDir, { recursive: true, force: true });
});

test('without credentials the page, a script, the API and the websocket are all refused by the stand-in', async () => {
  const pagePath = '/anvil/app/renderer/';
  const page = await request(standin.port, { tls: true, path: pagePath });
  assert.equal(page.status, 401);
  assert.equal(page.headers['www-authenticate'], 'Basic realm="Lars"');
  const script = await request(standin.port, { tls: true, path: '/anvil/app/renderer/util.js' });
  assert.equal(script.status, 401);
  const api = await request(standin.port, { tls: true, path: '/anvil/api/state', headers: { 'X-Anvil-Token': WEB_TOKEN } });
  assert.equal(api.status, 401);
  assert.equal(api.headers['www-authenticate'], 'Basic realm="Lars"');
  const redirect = await request(standin.port, { tls: true, path: '/anvil' });
  assert.equal(redirect.status, 401, 'the /anvil redirect also needs the login');
  const ws = await wsOpen(`wss://127.0.0.1:${standin.port}/anvil/ws?token=${WEB_TOKEN}`, { origin: standin.origin });
  assert.equal(ws.open, false);
  assert.equal(ws.status, 401);
  // A browser with no login never gets the app. Headless Chromium may show the 401 or fail the navigation
  // with ERR_INVALID_AUTH_CREDENTIALS; both are a refusal, and the app's markup must not be there.
  const bareCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  openContexts.add(bareCtx);
  const barePage = await bareCtx.newPage();
  const outcome = await barePage.goto(pageUrl(), { waitUntil: 'load' }).then((r) => 'status ' + r.status(), (e) => e.message);
  assert.ok(outcome === 'status 401' || /ERR_INVALID_AUTH_CREDENTIALS/.test(outcome), 'browser without a login: ' + outcome);
  assert.equal(await barePage.locator('#project-list').count(), 0, 'the app loaded without a login');
  await closeContext({ ctx: bareCtx });
});

test('with a login but no proxy secret, the gateway itself refuses with 403', async () => {
  const before = gwLog.length;
  const page = await request(gwPort, { path: '/app/renderer/', headers: { Authorization: BASIC } });
  assert.equal(page.status, 403);
  assert.equal(page.body, 'forbidden');
  const api = await request(gwPort, { path: '/api/state', headers: { Authorization: BASIC, 'X-Anvil-Token': WEB_TOKEN } });
  assert.equal(api.status, 403);
  assert.ok(gwLog.slice(before).some((l) => /denied proxy secret GET \/app\/renderer\//.test(l)), 'gateway log: ' + gwLog.slice(before).join(' | '));
  // The log never carries the secret or the token.
  assert.ok(!gwLog.join('\n').includes(PROXY_SECRET) && !gwLog.join('\n').includes(WEB_TOKEN));
});

test('with the login, the stand-in redirects /anvil and serves only /anvil/ paths', async () => {
  const redirect = await request(standin.port, { tls: true, path: '/anvil', headers: { Authorization: BASIC } });
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.location, '/anvil/');
  const outside = await request(standin.port, { tls: true, path: '/api/state', headers: { Authorization: BASIC, 'X-Anvil-Token': WEB_TOKEN } });
  assert.equal(outside.status, 404, 'a path outside /anvil is not served');
});

test('with the login and the secret, a wrong web token is refused with 401 and the right one works', async () => {
  const wrong = await request(standin.port, { tls: true, path: '/anvil/api/state', headers: { Authorization: BASIC, 'X-Anvil-Token': 'not-the-token' } });
  assert.equal(wrong.status, 401);
  assert.deepEqual(JSON.parse(wrong.body), { error: 'unauthorized' });
  const right = await request(standin.port, { tls: true, path: '/anvil/api/state', headers: { Authorization: BASIC, 'X-Anvil-Token': WEB_TOKEN } });
  assert.equal(right.status, 200);
  assert.ok(JSON.parse(right.body).projects.length >= 4, 'the right token reaches the backend');
  // Websocket: a wrong token is refused; the right one opens and gets the snapshot from the backend.
  const badWs = await wsOpen(`wss://127.0.0.1:${standin.port}/anvil/ws?token=nope`, { origin: standin.origin, headers: { Authorization: BASIC } });
  assert.equal(badWs.status, 401);
  const goodWs = await wsOpen(`wss://127.0.0.1:${standin.port}/anvil/ws?token=${WEB_TOKEN}`, { origin: standin.origin, headers: { Authorization: BASIC } });
  assert.equal(goodWs.open, true, 'websocket with the right token opens');
  assert.equal(goodWs.first.type, 'snapshot');
  goodWs.ws.close();
});

test('browser and Electron open at the same time and share the backend', async () => {
  const webCtx = await openPage('browser', { viewport: DESK });
  const web = webCtx.page;
  const electron = await launchElectron();
  // The projects and agents are in the drawer, so each window opens it to read them. Hidden rows have no text to
  // read, so the names are read while the drawer is open, and it is closed again for the PM tab.
  await openDrawer(web);
  await until(() => web.locator('#project-list .proj[data-project="anvil"]').count().then((n) => n > 0), 'browser projects');
  await until(() => web.locator('#agent-list .agent-card').count().then((n) => n === 6), 'browser agents');
  await shot(web, 'web-01-browser-desktop.png');
  const webProjects = (await projectNames(web)).sort();
  const webAgents = (await agentNames(web)).sort();
  await closeDrawer(web);
  await openDrawer(electron);
  const appProjects = (await projectNames(electron)).sort();
  const appAgents = (await agentNames(electron)).sort();
  await shot(electron, 'web-02-electron-same-time.png');
  await closeDrawer(electron);
  await web.locator('#tab-pm').click();
  await electron.locator('#tab-pm').click();
  assert.deepEqual(webProjects, appProjects, 'same projects');
  assert.ok(webProjects.includes('anvil') && webProjects.includes('puzzlebox'), webProjects.join(','));
  assert.deepEqual(webAgents, appAgents, 'same agents');
  assert.equal(webAgents.length, 6);

  // A message typed in the browser shows in Electron, with the PM reply, and the other way round.
  const fromWeb = 'typed in the browser ' + Date.now();
  await web.locator('#pm-input').fill(fromWeb);
  await web.locator('#pm-input').press('Enter');
  await electron.locator('.bubble.owner', { hasText: fromWeb }).waitFor({ timeout: 8000 });
  await electron.locator('.bubble.pm', { hasText: 'echo: ' + fromWeb }).waitFor({ timeout: 8000 });
  await web.locator('.bubble.pm', { hasText: 'echo: ' + fromWeb }).waitFor({ timeout: 8000 });
  const fromApp = 'typed in Electron ' + Date.now();
  await electron.locator('#pm-input').fill(fromApp);
  await electron.locator('#pm-input').press('Enter');
  await web.locator('.bubble.owner', { hasText: fromApp }).waitFor({ timeout: 8000 });
  await web.locator('.bubble.pm', { hasText: 'echo: ' + fromApp }).waitFor({ timeout: 8000 });
  await until(() => web.locator('#pm-status.p-idle').count().then((n) => n > 0), 'browser PM idle');

  // An agent update from the mock backend shows in both windows.
  mock.update('anvil-1', { status: 'done', lastMessage: 'Shared update from the mock backend.' });
  const card = (pg) => pg.locator('#agent-list .agent-card', { hasText: 'anvil-1' });
  // The agent cards are in the drawer, so each window opens it to show the update.
  await openDrawer(web);
  await openDrawer(electron);
  await until(() => card(web).innerText().then((t) => t.includes('Shared update')), 'browser shows the update', 8000);
  await until(() => card(electron).innerText().then((t) => t.includes('Shared update')), 'Electron shows the update', 8000);
  await shot(web, 'web-03-agent-update-browser.png');
  await shot(electron, 'web-04-agent-update-electron.png');

  // Both windows have been checked; close them so the phone and voice checks start clean.
  await closeContext(webCtx);
  await electronApp.close();
  electronApp = null;
});

test('phone (390x844): loads with no page errors, the drawer opens and closes from the menu button, PM and the terminal work', async () => {
  const ph = await openPage('phone', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pp = ph.page;
    await until(() => pp.locator('#project-list .proj[data-project="anvil"]').count().then((n) => n > 0), 'phone projects');
    await sleep(400);
    // One drawer, closed at the start. The old two drawer buttons and the mobile bar are gone.
    assert.equal(await drawerShown(pp), false, 'drawer closed on the phone');
    assert.equal(await pp.locator('#btn-drawer-projects').count(), 0, 'no projects drawer button');
    assert.equal(await pp.locator('#btn-drawer-agents').count(), 0, 'no agents drawer button');
    assert.equal(await pp.locator('#mobile-bar').count(), 0, 'no mobile bar');
    await shot(pp, 'web-05-phone-start.png');

    // The menu button opens the drawer: full width, one column, under the top bar.
    await pp.locator('#btn-menu').tap();
    await pp.locator('#drawer').waitFor({ state: 'visible' });
    await until(async () => (await boxOf(pp, '#drawer')).x <= 0.5, 'drawer open', 4000);
    await sleep(350);
    const d = await boxOf(pp, '#drawer');
    const bar = await boxOf(pp, '#topbar');
    assert.ok(d.x <= 0.5 && d.width >= PHONE.width - 0.5, 'the drawer is full width: ' + JSON.stringify(d));
    assert.ok(d.y >= bar.y + bar.height - 0.5, 'the drawer starts below the top bar: ' + JSON.stringify([d, bar]));
    assert.equal(await pp.locator('#app.drawer-open').count(), 1, '#app has drawer-open');
    assert.equal(await pp.evaluate(() => getComputedStyle(document.getElementById('drawer')).overflowY), 'auto', 'the drawer scrolls up and down');
    await shot(pp, 'web-06-phone-drawer.png');

    // Picking a project keeps the drawer open, and the agents list is filtered to it.
    await pp.locator('.proj[data-project="puzzlebox"]').tap();
    await until(async () => (await pp.locator('#agent-list .agent-card').count()) === 1, 'agents for puzzlebox', 4000);
    assert.ok((await pp.locator('#project-list .proj.selected').textContent()).includes('puzzlebox'));
    assert.equal(await drawerShown(pp), true, 'picking a project keeps the drawer open');
    await shot(pp, 'web-07-phone-drawer-agents.png');
    // The menu button closes it again. On a phone the drawer covers the backdrop, so the button is the way out.
    await pp.locator('#btn-menu').tap();
    await pp.locator('#drawer').waitFor({ state: 'hidden' });
    assert.equal(await pp.evaluate(() => window.A.drawer.isOpen()), false, 'the menu button closes it');

    // All projects, then an agent: its terminal opens through /term and the drawer closes.
    await openDrawer(pp);
    await pp.locator('#project-list .proj.all').tap();
    await until(async () => (await pp.locator('#agent-list .agent-card').count()) === 6, 'every agent again', 4000);
    await pp.locator('#agent-list .agent-card', { hasText: 'anvil-1' }).tap();
    await pp.locator('#drawer').waitFor({ state: 'hidden' });
    await until(async () => (await termText(pp)).includes('mock terminal for anvil-1'), 'terminal output over /term', 12000);
    await sleep(200);
    await shot(pp, 'web-08-phone-terminal.png');

    // PM: a typed message gets the echo back.
    await pp.locator('#tab-pm').tap();
    await pp.locator('#pm-input').tap();
    await pp.locator('#pm-input').fill('hi from my phone');
    await pp.locator('#pm-send').tap();
    await pp.locator('.bubble.pm', { hasText: 'echo: hi from my phone' }).waitFor({ timeout: 8000 });
    await shot(pp, 'web-09-phone-pm.png');

    const sw = await pp.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    assert.ok(sw.sw <= sw.cw, 'horizontal scroll on the phone: ' + JSON.stringify(sw));
  } finally {
    await closeContext(ph);
  }
});

test('phone (390x844): Enter in the PM box makes a new line and sends nothing; the box grows; the Send button is on screen and sends (phone-enter-pm.png)', async () => {
  const ph = await openPage('phone-enter', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2, userAgent: PHONE_UA });
  try {
    const pp = ph.page;
    await until(() => pp.locator('#pm-input').count().then((n) => n > 0), 'phone PM box');
    assert.equal(await pp.evaluate(() => window.A.touchInput()), true, 'the page sees a touch device');
    await pp.locator('#pm-input').tap();
    await pp.locator('#pm-input').fill('line one');
    const oneLine = (await boxOf(pp, '#pm-input')).height;
    // Enter on the soft keyboard: a new line, not a send. The box must grow to show the second line.
    await pp.keyboard.press('Enter');
    await pp.keyboard.type('line two');
    assert.equal(await pp.inputValue('#pm-input'), 'line one\nline two', 'Enter added a new line');
    assert.ok((await boxOf(pp, '#pm-input')).height > oneLine, 'the box grew after the new line');
    assert.equal(await pp.locator('.bubble.owner', { hasText: 'line one' }).count(), 0, 'Enter did not send the message');
    assert.equal(await pp.locator('.composer-hint', { hasText: 'Tap Send to send' }).count(), 1, 'the hint says Send sends');
    // The Send button is on screen at phone width, and a tap sends the whole message with the keyboard up.
    const send = await boxOf(pp, '#pm-send');
    assert.ok(send && send.width > 0 && send.y >= 0 && send.y + send.height <= PHONE.height, 'Send is on screen: ' + JSON.stringify(send));
    await shot(pp, 'phone-enter-pm.png');
    await pp.locator('#pm-send').tap();
    await pp.locator('.bubble.owner', { hasText: 'line two' }).waitFor({ timeout: 8000 });
    await pp.locator('.bubble.pm', { hasText: 'echo: line one' }).waitFor({ timeout: 8000 });
    assert.equal(await pp.inputValue('#pm-input'), '', 'the box is cleared after Send');
  } finally {
    await closeContext(ph);
  }
});

test('desktop browser: Enter sends in the PM box, Shift+Enter is a new line, and a narrow window still sends on Enter', async () => {
  const dc = await openPage('desk-enter', { viewport: DESK });
  try {
    const dp = dc.page;
    await until(() => dp.locator('#pm-input').count().then((n) => n > 0), 'desktop PM box');
    assert.equal(await dp.evaluate(() => window.A.touchInput()), false, 'a desktop is not a touch device');
    await dp.locator('#pm-input').fill('desk line one');
    await dp.locator('#pm-input').press('Shift+Enter');
    await dp.keyboard.type('desk line two');
    assert.equal(await dp.inputValue('#pm-input'), 'desk line one\ndesk line two', 'Shift+Enter added a new line');
    assert.equal(await dp.locator('.bubble.owner', { hasText: 'desk line one' }).count(), 0, 'Shift+Enter did not send');
    await dp.locator('#pm-input').press('Enter');
    await dp.locator('.bubble.owner', { hasText: 'desk line two' }).waitFor({ timeout: 8000 });
    assert.equal(await dp.inputValue('#pm-input'), '', 'Enter sent the message');
    // A narrow desktop window is still a mouse and keyboard: Enter sends there too.
    await dp.setViewportSize({ width: 390, height: 844 });
    await dp.locator('#pm-input').fill('narrow window');
    assert.equal(await dp.evaluate(() => window.A.touchInput()), false, 'a narrow window with a mouse is not a phone');
    await dp.locator('#pm-input').press('Enter');
    await dp.locator('.bubble.owner', { hasText: 'narrow window' }).waitFor({ timeout: 8000 });
  } finally {
    await closeContext(dc);
  }
});

test('phone (390x844): a pending trust question in an agent tab shows its options as buttons; a tap sends the option and the bar goes away', async () => {
  // The real trust screen: No, exit is first and highlighted, Yes is second (see test/fixtures/claude-trust-screen.txt).
  const trust = {
    question: 'Quick safety check: Is this a project you created or one you trust?',
    options: [{ n: 1, label: 'No, exit' }, { n: 2, label: 'Yes, I trust this folder' }],
    selected: 1,
  };
  const anvil = mock.state.agents.find((a) => a.name === 'anvil-1');
  const anvilId = anvil.id;
  const wasStatus = anvil.status;
  // A menu is asked for only while the agent runs: an earlier test set anvil-1 to done, so it is running again here.
  mock.update('anvil-1', { status: 'waiting' });
  const ph = await openPage('phone-choice', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pp = ph.page;
    await until(() => pp.locator('#project-list .proj[data-project="anvil"]').count().then((n) => n > 0), 'phone projects (choice)');
    mock.setChoice('anvil-1', trust);
    await openDrawer(pp);
    await pp.locator('#project-list .proj.all').tap();
    await until(async () => (await pp.locator('#agent-list .agent-card').count()) === 6, 'every agent (choice)', 4000);
    await pp.locator('#agent-list .agent-card', { hasText: 'anvil-1' }).tap();
    await pp.locator('#drawer').waitFor({ state: 'hidden' });
    // The bar shows under the terminal: the question, both options (the first one primary), and Esc.
    const bar = pp.locator('.term-view:not(.hidden) .choice-bar');
    await bar.waitFor({ state: 'visible', timeout: 6000 });
    assert.deepEqual(await bar.locator('.choice-opt').allInnerTexts(), ['No, exit', 'Yes, I trust this folder']);
    assert.equal(await bar.locator('.choice-opt.primary').innerText(), 'No, exit');
    assert.equal(await bar.locator('.choice-esc').innerText(), 'Esc');
    assert.equal(await bar.locator('.choice-q').innerText(), trust.question);
    // Every button is at least 44 px tall, the bar is on the screen, and the terminal stays above it.
    const heights = await bar.locator('button').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
    assert.ok(heights.every((h) => h >= 43.5), 'buttons are at least 44 px tall: ' + JSON.stringify(heights));
    const holder = await boxOf(pp, '.term-view:not(.hidden) .term-holder');
    const box = await bar.boundingBox();
    assert.ok(holder.height > 100 && holder.y + holder.height <= box.y + 0.5, 'the terminal stays above the bar: ' + JSON.stringify([holder, box]));
    assert.ok(box.y + box.height <= PHONE.height + 0.5, 'the bar is on the screen: ' + JSON.stringify(box));
    const sw = await pp.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    assert.ok(sw.sw <= sw.cw, 'horizontal scroll on the phone: ' + JSON.stringify(sw));
    await shot(pp, 'web-choice-phone.png');

    // The tap sends the option with its label, and the screen after it has no menu: the bar goes away.
    await bar.locator('.choice-opt', { hasText: 'Yes, I trust this folder' }).tap();
    await until(() => mock.seen.choicePicks.some((p) => p.id === anvilId && p.n === 2 && p.label === 'Yes, I trust this folder'), 'the choice reached the backend', 4000);
    await bar.waitFor({ state: 'hidden', timeout: 4000 });
    assert.equal(await pp.locator('.term-view:not(.hidden) .choice-bar:visible').count(), 0, 'the bar is gone after the choice');
  } finally {
    mock.setChoice('anvil-1', null);
    mock.update('anvil-1', { status: wasStatus });
    await closeContext(ph);
  }
});

// Owner chats (app/renderer/agents.js): an agent card shows the chat it reports to, a guessed owner waits under "check which
// chat owns it" until Looks right confirms it, and the picker moves the chat (also a project row's chip). The picker is a
// dialog, so the drawer closes behind it as it does for every dialog. Desktop, then the phone at 390 px.
// A chip's words in one line (its icon and spans are laid out as blocks, so innerText breaks lines).
const chipText = (loc) => loc.evaluate((n) => n.textContent.replace(/\s+/g, ' ').trim());
// The card's chip sits inside the card's box: its right edge does not run past the card's right edge.
const chipInCard = (card) => card.evaluate((c) => {
  const chip = c.querySelector('.chat-chip').getBoundingClientRect();
  const box = c.getBoundingClientRect();
  return chip.left >= box.left && chip.right <= box.right;
});
test('owner chats: the card shows its chat, Looks right confirms a guessed owner, the picker moves it, desktop and phone', async () => {
  // guess-1 is the one agent whose chat is only a guess (see mock.guessAgent). guess-1 stays confirmed.
  mock.guessAgent(true);
  try {
    const made = (await mockApi('POST', '/api/docs', { title: 'Owner chat doc' })).body;
    const desk = await openPage('owner-desktop', { viewport: DESK });
    try {
      const dp = desk.page;
      const reopen = async () => {
        if (await drawerShown(dp)) return;
        await dp.locator('#btn-menu').click();
        await dp.locator('#drawer').waitFor({ state: 'visible' });
      };
      await reopen();
      const card = dp.locator('#agent-list .agent-card', { hasText: 'guess-1' });
      await until(() => card.count().then((n) => n > 0), 'guess-1 card');
      const agentId = (await mockApi('GET', '/api/agents')).body.find((a) => a.name === 'guess-1').id;
      // The card chip is the name only, with the check; the title says it in full. The check list's chip keeps its words.
      assert.equal(await chipText(card.locator('.chat-chip')), 'PM tab', 'the guessed owner shows its chat name on the card');
      assert.equal(await card.locator('.chat-chip').getAttribute('title'), 'Chat: PM tab (guessed, click to change)', 'the title says it in full');
      assert.equal(await card.locator('.chat-chip .ico').count(), 1, 'the guessed card chip has the check icon');
      assert.equal(await chipInCard(card), true, 'the card chip is inside the card');
      await shot(dp, 'owner-drawer-desktop.png');
      assert.equal(await dp.locator('#agent-list .owner-check-btn').innerText(), '1 agent: check which chat owns it');
      assert.equal(await dp.locator('#agent-list .owner-row').count(), 0, 'the list is shut at first');
      await dp.locator('#agent-list .owner-check-btn').click();
      await dp.locator('#agent-list .owner-row', { hasText: 'guess-1' }).waitFor();
      assert.equal(await chipText(dp.locator('#agent-list .owner-row .chat-chip')), 'Chat: PM tab (guessed)', 'the check list chip keeps its words');
      await shot(dp, 'owner-check-desktop.png');
      await dp.locator('#agent-list .owner-row', { hasText: 'guess-1' }).locator('button', { hasText: 'Looks right' }).click();
      await until(() => dp.locator('#agent-list .owner-check-btn').count().then((n) => n === 0), 'the check line goes after Looks right');
      await until(async () => (await card.locator('.chat-chip').getAttribute('title')) === 'Chat: PM tab (click to change)', 'the title drops guessed after Looks right');
      assert.equal(await card.locator('.chat-chip .ico').count(), 0, 'no check once confirmed');
      assert.equal((await mockApi('GET', '/api/agents')).body.find((a) => a.name === 'guess-1').chatConfirmed, true, 'the backend has it confirmed');

      await card.locator('.chat-chip').click();
      await dp.locator('.modal .chat-pick-list').waitFor();
      assert.equal(await dp.locator('.modal h2').innerText(), 'Chat for guess-1');
      assert.equal(await dp.locator('.modal .chat-pick').first().innerText(), 'PM tab', 'the PM tab is first');
      assert.equal(await dp.locator('.modal .chat-pick', { hasText: 'Owner chat doc' }).count(), 1, 'every doc is listed');
      assert.equal(await dp.locator('.modal .chat-pick.on').count(), 1, 'the current chat is marked');
      await shot(dp, 'owner-picker-desktop.png');
      await dp.keyboard.press('Escape');
      await until(() => dp.locator('.modal').count().then((n) => n === 0), 'Escape closes the picker');

      await reopen();
      await card.locator('.chat-chip').click();
      await dp.locator('.modal .chat-pick', { hasText: 'Owner chat doc' }).click();
      await reopen();
      await until(async () => /Owner chat doc/.test(await chipText(card.locator('.chat-chip'))), 'the card shows the new chat');
      assert.equal(await dp.locator('#tabbar .tab[data-id="' + agentId + '"]').count(), 0, 'the chip does not open the agent tab');
      assert.equal((await mockApi('GET', '/api/agents')).body.find((a) => a.name === 'guess-1').chat, made.id, 'the backend has the new chat');

      // A long chat name is cut with an ellipsis inside the chip, and the chip stays inside the card.
      const longDoc = (await mockApi('POST', '/api/docs', { title: 'Quarterly planning notes for the whole anvil project team' })).body;
      await mockApi('POST', `/api/agents/${encodeURIComponent(agentId)}/chat`, { chat: longDoc.id });
      await reopen();
      await until(async () => /Quarterly planning/.test(await chipText(card.locator('.chat-chip'))), 'the card shows the long chat name');
      assert.equal(await chipInCard(card), true, 'a long chat name keeps the chip inside the card');
      assert.equal(await card.locator('.chat-chip .chat-name').evaluate((n) => n.scrollWidth > n.clientWidth), true, 'the long name is cut');
      assert.equal(await card.locator('.chat-chip').getAttribute('title'), 'Chat: Quarterly planning notes for the whole anvil project team (click to change)', 'the title has the full name');

      await reopen();
      const projectChip = dp.locator('#project-list .proj[data-project="anvil"] .chat-chip');
      await projectChip.click();
      await dp.locator('.modal .chat-pick', { hasText: 'Owner chat doc' }).click();
      await reopen();
      await until(async () => /Owner chat doc/.test(await chipText(projectChip)), 'the project row shows its default chat');
      assert.equal((await mockApi('GET', '/api/projects')).body.find((p) => p.name === 'anvil').chat, made.id, 'the backend has the project default');
      assert.equal((await dp.locator('#agents-title').textContent()).trim(), 'Agents', 'the chip did not select the project');
      await mockApi('POST', '/api/projects/chat', { project: 'anvil', chat: 'pm' });
      // No default chat (the PM tab): the chip is hidden at rest, shows when the row is hovered, and shows when Tab brings the focus to it.
      await reopen();
      const idle = dp.locator('#project-list .proj[data-project="anvil"] .chat-chip-idle');
      await until(() => idle.count().then((n) => n === 1), 'the idle chip on a row with no default');
      const shownChip = () => idle.evaluate((n) => getComputedStyle(n).opacity);
      await dp.mouse.move(0, 0);
      assert.equal(await shownChip(), '0', 'the chip with no default is hidden at rest');
      await dp.locator('#project-list .proj[data-project="anvil"]').hover();
      assert.equal(await shownChip(), '1', 'the chip shows on hover');
      await dp.mouse.move(0, 0);
      await dp.locator('#project-list .proj[data-project="anvil"]').focus();
      await dp.keyboard.press('Tab');
      assert.equal(await idle.evaluate((n) => n === document.activeElement), true, 'Tab reaches the chip');
      assert.equal(await shownChip(), '1', 'the chip shows when it has the focus');
    } finally {
      await closeContext(desk);
    }

    const ph = await openPage('owner-phone', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    try {
      const pp = ph.page;
      await pp.locator('#btn-menu').tap();
      await pp.locator('#drawer').waitFor({ state: 'visible' });
      const card = pp.locator('#agent-list .agent-card', { hasText: 'anvil-1' });
      await until(() => card.count().then((n) => n > 0), 'phone anvil-1 card');
      assert.equal(await pp.evaluate(() => matchMedia('(hover: none)').matches), true, 'the phone has no hover');
      assert.equal(await chipInCard(card), true, 'phone: the card chip is inside the card');
      // No hover on a phone, so the idle chip on a row with no default chat shows faint instead of hidden.
      const phoneIdle = pp.locator('#project-list .proj[data-project="anvil"] .chat-chip-idle');
      await until(() => phoneIdle.count().then((n) => n === 1), 'the idle chip on the phone');
      assert.equal(await phoneIdle.evaluate((n) => getComputedStyle(n).opacity), '0.5', 'the idle chip shows faint on a touch screen');
      await card.scrollIntoViewIfNeeded();
      await sleep(250);
      await shot(pp, 'owner-drawer-phone.png');
      await card.locator('.chat-chip').tap();
      await pp.locator('.modal .chat-pick-list').waitFor();
      await sleep(250);
      await shot(pp, 'owner-picker-phone.png');
      const wide = await pp.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      assert.equal(wide, false, 'the picker does not scroll the page sideways');
      await pp.keyboard.press('Escape');
      await until(() => pp.locator('.modal').count().then((n) => n === 0), 'Escape closes the phone picker');
    } finally {
      await closeContext(ph);
    }
  } finally {
    mock.guessAgent(false);
  }
});

test('phone: the project tree renders, a group header folds without closing the drawer, and nothing scrolls sideways', async () => {
  const ph = await openPage('phone-tree', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pp = ph.page;
    await until(() => pp.locator('.proj-group[data-fold="g:Games"]').count().then((n) => n > 0), 'phone project tree');
    await pp.locator('#btn-menu').tap();
    await pp.locator('#drawer').waitFor({ state: 'visible' });
    await until(async () => (await boxOf(pp, '#drawer')).x >= -0.5, 'drawer open', 4000);
    await sleep(350);
    assert.ok(await pp.locator('.proj[data-project="hover-racer-neural"]').isVisible(), 'the grandchild row is drawn');
    // On a phone a level steps in 10 px: the hover-racer name sits one level inside the Games name (see nameInset in ui.test.js).
    const step = await until(async () => {
      const d = await pp.evaluate(() => {
        const inset = (sel) => { const el = document.querySelector(sel); return el ? parseFloat(getComputedStyle(el).paddingLeft) : NaN; };
        return inset('.proj[data-project="hover-racer"]') - inset('.proj-group[data-fold="g:Games"]');
      });
      return Math.abs(d - 10) < 0.5 ? d : null;
    }, 'phone steps 10 px per level');
    assert.ok(Math.abs(step - 10) < 0.5, 'phone step: ' + step);
    // Nothing is cut off on the phone either: every name and meta line fits its box.
    const cut = await pp.locator('#project-list .proj-name, #project-list .proj-meta').evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth + 0.5).map((el) => el.textContent));
    assert.deepEqual(cut, [], 'cut off on the phone');
    await shot(pp, 'web-06b-phone-tree.png');

    // A tap on the Games header folds it, and the drawer stays open.
    const games = pp.locator('.proj-group[data-fold="g:Games"]');
    await games.tap();
    await until(async () => (await games.getAttribute('aria-expanded')) === 'false', 'Games folded by a tap', 4000);
    await sleep(300);
    assert.equal(await pp.locator('.proj[data-project="hover-racer"]').count(), 0, 'the rows inside the folded group are gone');
    assert.equal(await drawerShown(pp), true, 'the drawer is still open after a fold');
    await games.tap();
    await until(async () => (await games.getAttribute('aria-expanded')) === 'true', 'Games unfolded by a tap', 4000);

    // A project chevron folds its children too; the drawer stays open and nothing is selected.
    await pp.locator('.proj[data-project="hover-racer"] .proj-fold').tap();
    await until(async () => (await pp.locator('.proj[data-project="hover-racer-track"]').count()) === 0, 'hover-racer folded by its chevron', 4000);
    assert.equal(await drawerShown(pp), true, 'the drawer is still open after a chevron fold');
    assert.equal(await pp.locator('#project-list .proj:not(.all).selected').count(), 0, 'folding a chevron does not select');
    await pp.locator('.proj[data-project="hover-racer"] .proj-fold').tap();
    await until(async () => (await pp.locator('.proj[data-project="hover-racer-track"]').count()) === 1, 'hover-racer unfolded', 4000);

    const sw = await pp.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    assert.ok(sw.sw <= sw.cw, 'horizontal scroll on the phone: ' + JSON.stringify(sw));
  } finally {
    await closeContext(ph);
  }
});

test('phone: the top bar is one row with the first AI provider and the wordmark, the gutters hold, and the page never scrolls sideways', async (t) => {
  // With unread replies the phone hides the wordmark for the pills (see the unread tests), so earlier replies are cleared first.
  await clearUnread();
  const ph = await openPage('phone-usage', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pp = ph.page;
    await until(() => pp.locator('#usage-strip .usage-seg').count().then((n) => n > 0), 'usage strip segments on the phone');
    await sleep(300);
    // The strip is the element on top at its middle, so nothing covers it.
    const onTop = () => pp.evaluate(() => {
      const r = document.querySelector('#usage-strip').getBoundingClientRect();
      const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !!(el && el.closest('#usage-strip'));
    });
    // One row: the whole top bar is at most 56 px tall, at the top of the window.
    const bar = await boxOf(pp, '#topbar');
    assert.ok(bar.y <= 0.5 && bar.height <= 56, 'the top bar is one row at the top: ' + JSON.stringify(bar));
    // The items: Codex first and drawn, then the others in order. The visible items are the first of the item order (the
    // hidden ones sit at the end), and the +N more chip counts the hidden ones, so visible + chip == total.
    const items = await pp.evaluate(() => [...document.querySelectorAll('#usage-strip .usage-seg')].map((e) => ({
      id: e.dataset.provider, shown: getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0,
    })));
    const order = items.map((i) => i.id);
    const shown = items.filter((i) => i.shown).map((i) => i.id);
    assert.equal(order[0], 'codex', 'Codex is the first item: ' + order.join(','));
    assert.equal(shown[0], 'codex', 'Codex is the first item shown');
    assert.deepEqual(shown, order.slice(0, shown.length), 'the visible items are a prefix of the item order: ' + JSON.stringify(items));
    assert.equal(await pp.locator('#usage-strip .usage-first').getAttribute('data-provider'), 'codex', 'the shown segment is the first one');
    // The first provider's 7d percent always shows.
    const wins = await pp.locator('#usage-strip .usage-first .usage-win').evaluateAll((els) => els.map((e) => ({ text: e.textContent, shown: getComputedStyle(e).display !== 'none' })));
    assert.equal(wins.length, 1, 'Codex has its 7d window: ' + JSON.stringify(wins));
    assert.equal(wins[0].shown, true, 'the 7d window always shows on the phone: ' + JSON.stringify(wins));
    // The chip shows only when something is hidden. It counts the hidden short items, and reads "+N more" or, when
    // it has to be narrower, "+N".
    const more = pp.locator('#usage-strip .usage-more');
    const chipShown = await more.evaluate((e) => getComputedStyle(e).display !== 'none');
    const chipText = chipShown ? (await more.innerText()).trim() : '';
    const chipN = chipShown ? Number(chipText.match(/^\+(\d+)( more)?$/)?.[1]) : 0;
    const hiddenTotal = items.length - shown.length;
    assert.equal(chipShown, hiddenTotal > 0, 'the +N chip shows only when something is hidden');
    assert.equal(chipN, hiddenTotal, 'the chip counts the hidden short items: ' + JSON.stringify({ chipText, hiddenTotal }));
    // Everything on the bar sits inside the 16 px gutters, and the strip does not scroll sideways.
    const first = await boxOf(pp, '#usage-strip .usage-first');
    assert.ok(first.x >= 15.5 && first.x + first.width <= PHONE.width - 15.5, 'the first segment is inside the 16 px gutters: ' + JSON.stringify(first));
    if (chipShown) {
      const moreBox = await boxOf(pp, '#usage-strip .usage-more');
      const stripBox = await boxOf(pp, '#usage-strip');
      assert.ok(moreBox.x + moreBox.width <= PHONE.width - 15.5, 'the +N chip is inside the gutter: ' + JSON.stringify(moreBox));
      assert.ok(moreBox.x + moreBox.width <= stripBox.x + stripBox.width + 0.5, 'the +N chip is inside the strip (not clipped): ' + JSON.stringify({ moreBox, stripBox }));
    }
    const menuBox = await boxOf(pp, '#btn-menu');
    const wordBox = await boxOf(pp, '#wordmark');
    assert.ok(menuBox.x >= 15.5 && wordBox.x + wordBox.width <= PHONE.width - 15.5, 'the menu button and the wordmark are inside the gutters');
    assert.equal(await onTop(), true, 'strip on top at the start');
    // The strip fits: no visible item is cut off, the visible items share one row, the strip is one line tall and no wider than the
    // chat column, and nothing scrolls sideways.
    const fit = await usageFit(pp);
    assert.ok(fit.sw <= fit.cw, 'the strip does not scroll sideways: ' + JSON.stringify(fit));
    assert.deepEqual(fit.outside, [], 'a visible item is cut off on the phone: ' + JSON.stringify(fit));
    assert.ok(fit.rowSpread <= 2, 'the visible items share one row on the phone: ' + JSON.stringify(fit));
    assert.ok(fit.stripH <= 26, 'the strip is one line tall on the phone: ' + JSON.stringify(fit));
    assert.ok(fit.stripW <= 760, 'the strip is no wider than the chat column: ' + JSON.stringify(fit));
    t.diagnostic(`phone 390 px usage strip: ${fit.stripW.toFixed(1)} px wide, chip '${chipText}', shown ${shown.join(',')}`);
    const sw = await pp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(sw.sw <= sw.iw, 'no sideways scroll on the phone: ' + JSON.stringify(sw));
    await shot(pp, 'usage-phone.png');

    // With the drawer open the bar is still there, and the drawer starts below it.
    await openDrawer(pp);
    await sleep(350);
    const side = await boxOf(pp, '#drawer');
    const barNow = await boxOf(pp, '#topbar');
    assert.ok(side.y >= barNow.y + barNow.height - 0.5, 'drawer starts below the top bar: ' + JSON.stringify([side, barNow]));
    assert.equal(await pp.locator('#usage-strip').isVisible(), true, 'strip visible with a drawer open');
    assert.equal(await onTop(), true, 'strip on top with a drawer open');
    const sw2 = await pp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(sw2.sw <= sw2.iw, 'no sideways scroll with a drawer open: ' + JSON.stringify(sw2));
    await closeDrawer(pp);

    // Tapping the strip opens the full panel inside the phone width, with every provider in it.
    await pp.locator('#usage-strip').tap();
    await pp.locator('#usage-detail').waitFor({ state: 'visible' });
    const d = await boxOf(pp, '#usage-detail');
    assert.ok(d.x >= 15.5 && d.x + d.width <= PHONE.width - 15.5, 'panel keeps the 16 px gutter: ' + JSON.stringify(d));
    const body = await pp.locator('#usage-detail').textContent();
    for (const name of ['Codex', 'OpenRouter', 'RunPod', 'Local']) assert.ok(body.includes(name), name + ' in the panel on the phone');
    await shot(pp, 'usage-phone-detail.png');
    await pp.keyboard.press('Escape');
    await pp.locator('#usage-detail').waitFor({ state: 'hidden' });
  } finally {
    await closeContext(ph);
  }
});

test('phone (390 px): the top bar, the tab row and the prompt box run the full width with the phone gutters, and nothing scrolls sideways', async () => {
  const ph = await openPage('phone-width', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pp = ph.page;
    await until(() => pp.locator('.composer .input-box').count().then((n) => n > 0), 'phone prompt box');
    await sleep(300);
    const e = await pp.evaluate(() => {
      const box = (sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; };
      return {
        bar: box('#topbar'), tabbar: box('#tabbar'), tab: box('#tab-pm'),
        input: box('.composer .input-box'), controls: box('.composer .control-row'), scrollWidth: document.documentElement.scrollWidth,
      };
    });
    // The bars are edge to edge: the top bar and the tab row fill the phone's width. The first tab sits at the tab row's 6 px
    // gutter, and the prompt box and the control row sit at the composer's 12 px gutters.
    assert.ok(Math.abs(e.bar.width - PHONE.width) < 1 && e.bar.left < 1, 'the top bar is full width: ' + JSON.stringify(e.bar));
    assert.ok(Math.abs(e.tabbar.width - PHONE.width) < 1 && e.tabbar.left < 1, 'the tab row is full width: ' + JSON.stringify(e.tabbar));
    assert.ok(Math.abs(e.tab.left - 6) < 1, 'the first tab sits at the 6 px gutter: ' + JSON.stringify(e.tab));
    for (const [name, b] of [['prompt box', e.input], ['control row', e.controls]]) {
      assert.ok(Math.abs(b.left - 12) < 1 && Math.abs(b.right - (PHONE.width - 12)) < 1, `the ${name} sits between the 12 px gutters: ${JSON.stringify(b)}`);
    }
    assert.ok(e.scrollWidth <= PHONE.width, 'the page does not scroll sideways: ' + e.scrollWidth);
  } finally {
    await closeContext(ph);
  }
});

test('phone (390 px): the tabs open on the desktop show on the phone, the phone switching does not switch the desktop, and the + still works', async () => {
  // The server starts with no saved tabs, so only the tabs this test opens are in the row. One shared doc gives a doc tab.
  mock.state.tabs = null;
  const made = (await mockApi('POST', '/api/docs', { title: 'Phone tabs doc' })).body;
  let desk = null, ph = null;
  try {
    desk = await openPage('desk-tabs', { viewport: DESK });
    const dp = desk.page;
    await until(() => dp.locator('#btn-new-tab').isVisible(), 'the desktop tab row');
    // + > Website, then + > Document: one website tab and one doc tab, both on the desktop.
    await dp.locator('#btn-new-tab').click();
    await dp.locator('#nt-web').click();
    await dp.locator('#web-url').fill('https://phone-tabs.invalid/');
    await dp.locator('.modal button[type=submit]').click();
    await until(() => dp.locator('#tabbar .tab[data-id^="web-"]').count().then((n) => n === 1), 'the website tab on the desktop');
    await dp.locator('#btn-new-tab').click();
    // The desktop's list of docs comes with its snapshot, so the dialog waits for the doc to be in it.
    await until(() => dp.evaluate((id) => A.state.docs.some((d) => d.id === id), made.id), 'the desktop knows the doc');
    await clickOverFrame(dp, '#nt-doc');
    await sleep(500);
    await dp.locator(`.doc-pick[data-doc="${made.id}"]`).click();
    await until(() => dp.locator(`#tabbar .tab[data-id="${made.id}"]`).count().then((n) => n === 1), 'the doc tab on the desktop');
    const deskIds = () => dp.locator('#tabbar .tab').evaluateAll((els) => els.map((e) => e.dataset.id));
    const deskActive = () => dp.locator('#tabbar .tab.active').getAttribute('data-id');
    const webId = (await deskIds()).find((id) => id.startsWith('web-'));
    assert.deepEqual(await deskIds(), ['pm', webId, made.id], 'the desktop row');

    // The phone: the same tabs in the same order, and the row is wider than the phone (it scrolls, the page does not).
    ph = await openPage('phone-tabs', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    const pp = ph.page;
    const phoneIds = () => pp.locator('#tabbar .tab').evaluateAll((els) => els.map((e) => e.dataset.id));
    const phoneActive = () => pp.locator('#tabbar .tab.active').getAttribute('data-id');
    await until(async () => JSON.stringify(await phoneIds()) === JSON.stringify(['pm', webId, made.id]), 'the phone shows the desktop tabs in the same order', 10000);
    const scroll = await pp.evaluate(() => ({ page: document.documentElement.scrollWidth, row: document.getElementById('tabbar').scrollWidth }));
    assert.ok(scroll.page <= PHONE.width, 'the page does not scroll sideways: ' + JSON.stringify(scroll));
    assert.ok(scroll.row > PHONE.width, 'the tab row is wider than the phone and scrolls: ' + JSON.stringify(scroll));

    // Tapping a tab on the phone switches the phone only: the desktop stays on its doc tab.
    assert.equal(await deskActive(), made.id, 'the desktop starts on its doc tab');
    await pp.locator(`#tabbar .tab[data-id="${webId}"]`).click();
    await until(() => phoneActive().then((id) => id === webId), 'the phone shows the website tab');
    await sleep(400);
    assert.equal(await deskActive(), made.id, 'the desktop did not switch');

    // A second website tab on the desktop reaches the phone's row, and the phone stays on the tab it was on.
    await dp.locator('#btn-new-tab').click();
    await dp.locator('#nt-web').click();
    await dp.locator('#web-url').fill('https://phone-tabs-two.invalid/');
    await dp.locator('.modal button[type=submit]').click();
    await until(() => dp.locator('#tabbar .tab[data-id^="web-"]').count().then((n) => n === 2), 'the second website tab on the desktop');
    const newWebId = (await deskIds()).find((id) => id.startsWith('web-') && id !== webId);
    await until(() => pp.locator(`#tabbar .tab[data-id="${newWebId}"]`).count().then((n) => n === 1), 'the phone gets the new website tab');
    assert.equal(await phoneActive(), webId, 'the phone is still on the tab it was on');
    assert.equal(await deskActive(), newWebId, 'the desktop is on its new tab');

    // The + on the phone opens its menu. The + stays on screen and clear of the agents label as the row scrolls.
    await pp.locator('#btn-new-tab').click();
    await until(() => pp.locator('#newtab-menu').isVisible(), 'the phone + menu opens', 3000);
    assert.equal(await pp.locator('#newtab-menu').isVisible(), true, 'the + menu is visible');
    await pp.keyboard.press('Escape');
    const rowPlace = async (where) => pp.evaluate((where) => {
      const bar = document.getElementById('tabbar');
      bar.scrollLeft = where === 'end' ? bar.scrollWidth : where === 'mid' ? bar.scrollWidth / 2 : 0;
      const box = (sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return { left: r.left, right: r.right }; };
      return { plus: box('#btn-new-tab'), label: box('#agents-working') };
    }, where);
    for (const where of ['start', 'mid', 'end']) {
      const { plus, label } = await rowPlace(where);
      assert.ok(plus.left >= 0 && plus.right <= PHONE.width - 6 + 0.5, `the + is on screen at ${where}: ${JSON.stringify(plus)}`);
      assert.ok(!(label.left < plus.right - 0.5 && label.right > plus.left + 0.5), `the + and the agents label do not overlap at ${where}`);
    }
    await rowPlace('mid');
    await shot(pp, 'web-tabs-phone.png');
    // The + still opens its menu after the row was scrolled.
    await pp.locator('#btn-new-tab').click();
    await until(() => pp.locator('#newtab-menu').isVisible(), 'the + menu opens after scrolling', 3000);
    await pp.keyboard.press('Escape');
  } finally {
    await closeContext(ph);
    await closeContext(desk);
    // The server keeps the open tabs for the next page, so the tabs of this test are cleared for the tests after it.
    mock.state.tabs = null;
  }
});

test('browser: Settings > Interface > Theme offers light, dark and system; dark turns the page dark, from the menu in two clicks', async () => {
  const th = await openPage('theme', { viewport: DESK });
  try {
    const pg = th.page;
    await until(() => pg.locator('#project-list .proj[data-project="anvil"]').count().then((n) => n > 0), 'browser projects');
    assert.equal(await pg.evaluate(() => document.documentElement.dataset.theme), 'light', 'the page starts light');
    // Two clicks: the menu button opens the drawer, and Settings sits in the drawer.
    await openDrawer(pg);
    await pg.locator('#btn-settings').click();
    const theme = pg.locator('.modal label.field', { hasText: 'Theme' }).locator('select');
    await theme.waitFor();
    assert.deepEqual(await theme.locator('option').evaluateAll((os) => os.map((o) => o.value)), ['light', 'dark', 'system']);
    await theme.selectOption('dark');
    await pg.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
    await pg.locator('.modal').waitFor({ state: 'detached' });
    await until(() => pg.evaluate(() => document.documentElement.dataset.theme === 'dark'), 'the page turns dark', 8000);
    assert.equal(mock.state.settings.ui.theme, 'dark', 'the theme is saved on the backend');
    await shot(pg, 'web-theme-dark.png');
    // Back to light, so the other tests see the default.
    await openDrawer(pg);
    await pg.locator('#btn-settings').click();
    await pg.locator('.modal label.field', { hasText: 'Theme' }).locator('select').selectOption('light');
    await pg.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
    await pg.locator('.modal').waitFor({ state: 'detached' });
    await until(() => pg.evaluate(() => document.documentElement.dataset.theme === 'light'), 'the page is light again', 8000);
  } finally {
    await closeContext(th);
  }
});

test('desktop browser: the usage strip fits the 760 px chat column at 1280 and 1920 px, every visible item inside it, on one row, and nothing scrolls sideways (usage-1280.png, usage-1920.png)', async (t) => {
  const d = await openPage('usage-wide', { viewport: DESK });
  try {
    const pg = d.page;
    await until(() => pg.locator('#usage-strip .usage-seg').count().then((n) => n > 0), 'usage strip in the browser');
    for (const w of [1280, 1920]) {
      await pg.setViewportSize({ width: w, height: 900 });
      await sleep(300);
      const fit = await usageFit(pg);
      assert.ok(fit.stripW <= Math.min(760, w - 36) + 0.5, `${w}: the usage strip is at most 760 px (or the window less 18 px a side): ${JSON.stringify(fit)}`);
      assert.ok(fit.sw <= fit.cw, `${w}: the usage strip scrolls sideways: ${JSON.stringify(fit)}`);
      assert.deepEqual(fit.outside, [], `${w}: a visible usage item is cut off by the strip: ${JSON.stringify(fit)}`);
      assert.ok(fit.rowSpread <= 2, `${w}: the usage items share one row: ${JSON.stringify(fit)}`);
      assert.ok(fit.stripH <= 26, `${w}: the usage strip is one row tall (the 26 px top row): ${JSON.stringify(fit)}`);
      // The first item is whole on the desktop: its 7d percent shows.
      const wins = await pg.locator('#usage-strip .usage-first .usage-win').evaluateAll((els) => els.filter((e) => getComputedStyle(e).display !== 'none').map((e) => e.textContent));
      assert.deepEqual(wins, ['92%'], `${w}: the 7d percent shows whole: ${JSON.stringify(wins)}`);
      const bar = await boxOf(pg, '#topbar');
      assert.ok(Math.round(bar.height) === 71, `${w}: the top bar stays 71 px: ${bar.height}`);
      t.diagnostic(`${w} px usage strip: ${fit.stripW.toFixed(1)} px wide, ${fit.visible} items drawn`);
      await shot(pg, `usage-${w}.png`);
    }
  } finally {
    await closeContext(d);
  }
});

test('browser: the new layout renders (top bar, wordmark through the gateway, drawer closed), and a website tab gets its address', async () => {
  const lay = await openPage('layout', { viewport: DESK });
  try {
    const pg = lay.page;
    await pg.locator('#topbar').waitFor();
    await until(() => pg.locator('#usage-strip .usage-seg').count().then((n) => n > 0), 'usage strip in the browser');
    await until(() => pg.locator('#wordmark').evaluate((img) => img.complete && img.naturalWidth > 0), 'wordmark loaded', 8000);
    // The wordmark came through the gateway, from the app's own folder.
    const fetched = await pg.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name).filter((n) => n.includes('wordmark.svg')));
    assert.ok(fetched.some((u) => u.startsWith(standin.origin + '/anvil/app/renderer/wordmark.svg')), 'wordmark fetched through the stand-in: ' + fetched);
    const bar = await boxOf(pg, '#topbar');
    assert.ok(bar.y <= 0.5 && bar.height > 20, 'the top bar is at the top: ' + JSON.stringify(bar));
    assert.equal(await pg.locator('#btn-menu').isVisible(), true, 'the menu button is there');
    assert.equal(await drawerShown(pg), false, 'the drawer starts closed');
    await shot(pg, 'web-12-layout-desktop.png');
    // + > Website: the frame takes the address the tab was given.
    await pg.locator('#btn-new-tab').click();
    await pg.locator('#nt-web').click();
    await pg.locator('#web-url').fill('https://anvil-e2e.invalid/');
    await pg.locator('.modal button[type=submit]').click();
    await until(() => pg.locator('.web-view:not(.hidden) .web-frame').getAttribute('src').then((s) => s === 'https://anvil-e2e.invalid/'), 'the frame gets the address', 8000);
    assert.equal(await pg.locator('#tabbar .tab[data-id^="web-"] .tab-name').innerText(), 'anvil-e2e.invalid', 'the tab shows the host');
    await shot(pg, 'web-13-web-tab.png');
  } finally {
    await closeContext(lay);
  }
});

test('desktop browser: push to talk sends audio through the chain, and the spoken reply plays', async () => {
  const v = await openPage('voice', { viewport: DESK, permissions: ['microphone'] });
  try {
    const pg = v.page;
    await until(() => mock.audioOpen() >= 1, 'browser audio socket connected through the stand-in', 10000);
    const frames0 = mock.seen.audioFrames;
    const starts0 = mock.seen.audioJson.filter((m) => m.type === 'ptt.start').length;
    const mic = pg.locator('#mic-btn');
    const box = await mic.boundingBox();
    await pg.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await pg.mouse.down();
    await pg.waitForSelector('#mic-btn.listening', { timeout: 8000 });
    assert.match(await pg.locator('.listen-bar').innerText(), /Listening/);
    await sleep(900);
    await shot(pg, 'web-10-voice-listening.png');
    await pg.mouse.up();
    await until(() => mock.seen.audioFrames > frames0 + 10, 'binary audio frames at the mock', 8000);
    assert.ok(mock.seen.audioBytes > 0 && mock.seen.audioBytes % 4 === 0, 'frames are whole Float32 samples');
    await until(() => mock.seen.audioJson.some((m) => m.type === 'ptt.end'), 'ptt.end at the mock', 8000);
    const types = mock.seen.audioJson.map((m) => m.type);
    assert.ok(mock.seen.audioJson.filter((m) => m.type === 'ptt.start').length > starts0, 'ptt.start at the mock');
    assert.ok(types.indexOf('ptt.start') < types.indexOf('ptt.end'), 'ptt.start before ptt.end: ' + types);
    await pg.locator('.bubble.owner', { hasText: 'test transcript' }).waitFor({ timeout: 8000 });
    await pg.locator('.bubble.pm', { hasText: 'echo: test transcript' }).waitFor({ timeout: 8000 });
    assert.deepEqual(mock.seen.pmSends.at(-1), { text: 'test transcript', source: 'voice', images: [] });
    await until(() => mock.seen.audioJson.some((m) => m.type === 'tts.playing' && m.on === true), 'tts.playing on', 8000);
    await until(() => mock.seen.audioJson.some((m) => m.type === 'tts.playing' && m.on === false), 'tts.playing off after the chunk', 10000);
    const idx = (on) => mock.seen.audioJson.findIndex((m) => m.type === 'tts.playing' && m.on === on);
    assert.ok(idx(true) < idx(false), 'speech started before it ended');
    await shot(pg, 'web-11-voice-after.png');
  } finally {
    await closeContext(v);
  }
});

test('desktop browser: the tab Morgan has open goes to the PM: an agent tab on a hold of the talk key, and null on the PM tab', async () => {
  const v = await openPage('view', { viewport: DESK, permissions: ['microphone'] });
  try {
    const pg = v.page;
    await until(() => mock.audioOpen() >= 1, 'browser audio socket connected through the stand-in', 10000);
    // A click on an agent card in the drawer opens its tab. The composer is hidden on an agent tab, so the talk key is the way in.
    await openDrawer(pg);
    await pg.locator('#agent-list .agent-card', { hasText: 'anvil-1' }).click();
    await pg.locator('#tabbar .tab.active', { hasText: 'anvil-1' }).waitFor({ timeout: 8000 });
    // The terminal has the keyboard focus, and the talk key does not work while typing in it: click off it first.
    await pg.evaluate(() => document.activeElement && document.activeElement.blur());
    const ptt0 = mock.seen.audioJson.length;
    await pg.keyboard.down('F8');
    await sleep(900);
    await pg.keyboard.up('F8');
    await until(() => mock.seen.audioJson.slice(ptt0).some((m) => m.type === 'ptt.end'), 'ptt.end at the mock', 8000);
    const agentStart = mock.seen.audioJson.slice(ptt0).find((m) => m.type === 'ptt.start');
    const agentEnd = mock.seen.audioJson.slice(ptt0).find((m) => m.type === 'ptt.end');
    assert.equal(agentStart.view.kind, 'agent', 'ptt.start view: ' + JSON.stringify(agentStart.view));
    assert.ok(agentStart.view.label.includes('anvil-1'), 'ptt.start label: ' + agentStart.view.label);
    assert.equal(agentStart.view.device, undefined, 'a desktop browser sends no device');
    assert.deepEqual(agentEnd.view, agentStart.view, 'ptt.end carries the same view');
    await until(() => mock.seen.pmSends.some((m) => m.source === 'voice'), 'the spoken message at the mock', 8000);

    // The PM tab: a typed message and a hold both send null.
    await pg.locator('#tab-pm').click();
    await pg.locator('#pm-input').waitFor({ state: 'visible' });
    const views0 = mock.seen.pmViews.length;
    await pg.locator('#pm-input').fill('typed on the PM tab');
    await pg.locator('#pm-send').click();
    await until(() => mock.seen.pmViews.length > views0, 'POST /api/pm/send at the mock', 8000);
    assert.equal(mock.seen.pmViews.at(-1), null, 'typed on the PM tab: view is null');
    const ptt1 = mock.seen.audioJson.length;
    await pg.focus('#pm-input');
    await pg.keyboard.down('F8');
    await sleep(900);
    await pg.keyboard.up('F8');
    await until(() => mock.seen.audioJson.slice(ptt1).some((m) => m.type === 'ptt.end'), 'ptt.end on the PM tab', 8000);
    const pmStart = mock.seen.audioJson.slice(ptt1).find((m) => m.type === 'ptt.start');
    assert.equal(pmStart.view, null, 'ptt.start on the PM tab: view is null');
    await shot(pg, 'web-view-pm-tab.png');
  } finally {
    await closeContext(v);
  }
});

// A cancelled hold: ptt.start went out, ptt.cancel follows it, no ptt.end and no new message. Call after the release.
async function assertCancelledHold(ptt0, sends0) {
  await until(() => mock.seen.audioJson.slice(ptt0).some((m) => m.type === 'ptt.cancel'), 'ptt.cancel at the mock', 8000);
  await sleep(500);
  const types = mock.seen.audioJson.slice(ptt0).map((m) => m.type);
  assert.ok(types.includes('ptt.start'), 'ptt.start went out before the cancel: ' + types);
  assert.ok(types.indexOf('ptt.start') < types.indexOf('ptt.cancel'), 'cancel after start: ' + types);
  assert.equal(types.includes('ptt.end'), false, 'no ptt.end after a cancel: ' + types);
  assert.equal(mock.seen.pmSends.length, sends0, 'nothing sent to the PM');
}

test('desktop browser: hold the mic and right-click: the menu stays shut, the hold is cancelled, and nothing is sent', async () => {
  const v = await openPage('voice-cancel', { viewport: DESK, permissions: ['microphone'] });
  try {
    const pg = v.page;
    await until(() => mock.audioOpen() >= 1, 'browser audio socket connected through the stand-in', 10000);
    const ptt0 = mock.seen.audioJson.length;
    const sends0 = mock.seen.pmSends.length;
    // Record whether the page blocked the menu. The page stops propagation, so a bubbling listener would never run;
    // a capture listener on window still runs, and the flag is read a tick later once the page has answered.
    await pg.evaluate(() => window.addEventListener('contextmenu', (e) => { setTimeout(() => { window.__menuBlocked = e.defaultPrevented; }); }, true));
    const box = await pg.locator('#mic-btn').boundingBox();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await pg.mouse.move(x, y);
    await pg.mouse.down();
    await pg.waitForSelector('#mic-btn.listening', { timeout: 8000 });
    await sleep(300);
    await pg.mouse.click(x, y, { button: 'right' });
    await until(() => pg.evaluate(() => window.__menuBlocked === true), 'the context menu blocked while holding', 3000);
    await until(async () => (await pg.locator('#mic-btn .mic-label').textContent()).includes('Cancelled'), 'Cancelled on the talk button', 3000);
    await shot(pg, 'web-voice-cancel-right-click.png');
    await pg.mouse.up();
    await assertCancelledHold(ptt0, sends0);
    assert.equal(await pg.locator('#mic-btn.listening').count(), 0, 'the button is no longer listening');
  } finally {
    await closeContext(v);
  }
});

test('desktop browser: hold the talk key (F8) and press Escape: the hold is cancelled, nothing is sent, and the key release does nothing', async () => {
  const v = await openPage('voice-escape', { viewport: DESK, permissions: ['microphone'] });
  try {
    const pg = v.page;
    await until(() => mock.audioOpen() >= 1, 'browser audio socket connected through the stand-in', 10000);
    const ptt0 = mock.seen.audioJson.length;
    const sends0 = mock.seen.pmSends.length;
    await pg.focus('#pm-input');
    await pg.keyboard.down('F8');
    await pg.waitForSelector('#mic-btn.listening', { timeout: 8000 });
    await sleep(300);
    await pg.keyboard.press('Escape');
    await until(async () => (await pg.locator('#mic-btn .mic-label').textContent()).includes('Cancelled'), 'Cancelled on the talk button', 3000);
    await pg.keyboard.up('F8');
    await assertCancelledHold(ptt0, sends0);
    assert.equal(await pg.locator('#mic-btn.listening').count(), 0, 'the button is no longer listening');
  } finally {
    await closeContext(v);
  }
});

test('phone: hold the mic and slide the finger off the button: the hold is cancelled and nothing is sent', async () => {
  const ph = await openPage('voice-slide', { viewport: PHONE, isMobile: true, hasTouch: true, permissions: ['microphone'] });
  try {
    const pp = ph.page;
    await until(() => mock.audioOpen() >= 1, 'phone audio socket connected through the stand-in', 10000);
    const ptt0 = mock.seen.audioJson.length;
    const sends0 = mock.seen.pmSends.length;
    const cdp = await ph.ctx.newCDPSession(pp);
    const box = await pp.locator('#mic-btn').boundingBox();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
    await pp.waitForSelector('#mic-btn.listening', { timeout: 8000 });
    await sleep(300);
    // Up and off the button by 30 px (more than the 8 px slack), still on screen.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: box.y - 30, id: 1 }] });
    await until(async () => (await pp.locator('#mic-btn .mic-label').textContent()).includes('Cancelled'), 'Cancelled on the talk button', 3000);
    await shot(pp, 'web-voice-cancel-slide-phone.png');
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await assertCancelledHold(ptt0, sends0);
    assert.equal(await pp.locator('#mic-btn.listening').count(), 0, 'the button is no longer listening');
  } finally {
    await closeContext(ph);
  }
});

test('phone: pictures: the camera button captures, attach and send work, thumbnails show, and a PM picture opens to fit the screen', async () => {
  const ph = await openPage('phone-pictures', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pp = ph.page;
    await pp.locator('#tab-pm').tap();
    await until(() => pp.locator('#pm-attach').isVisible(), 'attach button on the phone');
    // The camera button is for the phone: it shows, and its input asks for the back camera. The attach button opens
    // the gallery or files, so its input has no capture attribute.
    assert.equal(await pp.locator('#pm-camera').isVisible(), true, 'camera button on the phone');
    assert.equal(await pp.locator('#pm-camera-input').getAttribute('capture'), 'environment', 'camera input captures');
    assert.equal(await pp.locator('#pm-file').getAttribute('capture'), null, 'attach has no capture');
    assert.equal(await pp.locator('#pm-file').getAttribute('accept'), null, 'the attach input takes any file');
    const png = Buffer.from(await pp.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 80;
      c.height = 60;
      const g = c.getContext('2d');
      g.fillStyle = '#e0463c';
      g.fillRect(0, 0, 80, 60);
      return c.toDataURL('image/png').split(',')[1];
    }), 'base64');
    const uploads0 = mock.seen.uploads.length;
    await pp.setInputFiles('#pm-camera-input', { name: 'photo.png', mimeType: 'image/png', buffer: png });
    await until(() => pp.locator('#pm-tray .att.att-ready').count().then((n) => n === 1), 'camera picture ready', 10000);
    await pp.setInputFiles('#pm-file', { name: 'gallery.png', mimeType: 'image/png', buffer: png });
    await until(() => pp.locator('#pm-tray .att.att-ready').count().then((n) => n === 2), 'gallery picture ready', 10000);
    assert.equal(mock.seen.uploads.length - uploads0, 2, 'two uploads through the gateway');
    await pp.locator('#pm-input').fill('a photo from my phone');
    await pp.locator('#pm-send').tap();
    const bubble = pp.locator('.bubble.owner', { hasText: 'a photo from my phone' });
    await until(() => bubble.locator('.bubble-pic.ready').count().then((n) => n === 2), 'thumbnails in the sent bubble', 10000);
    const loaded = await bubble.locator('.bubble-pic img').evaluateAll((imgs) => imgs.length === 2 && imgs.every((i) => i.complete && i.naturalWidth > 0));
    assert.equal(loaded, true, 'thumbnails have pixels on the phone');
    assert.equal(mock.seen.pmSends.at(-1).images.length, 2, 'the message carried both pictures');

    // The PM answers with a picture: it shows large, and a tap opens it to fit the phone.
    await pp.locator('#pm-input').fill('show me the chart');
    await pp.locator('#pm-send').tap();
    const pmPic = await until(() => { const e = mock.state.transcript.filter((x) => x.role === 'pm' && x.images).at(-1); return e ? e.images[0].id : null; }, 'the PM picture entry', 8000);
    const shown = pp.locator('.bubble', { has: pp.locator(`.bubble-pic[data-id="${pmPic}"]`) });
    await shown.locator('.bubble-pic').waitFor({ timeout: 8000 });
    await until(() => shown.locator('.bubble-pic img').evaluate((i) => i.complete && i.naturalWidth > 0), 'PM picture loads on the phone', 8000);
    await sleep(200);
    // The frame hugs the picture: no empty band under it.
    const frame = await shown.locator('.bubble-pic').boundingBox();
    const picBox = await shown.locator('.bubble-pic img').boundingBox();
    // No empty band: the frame is the picture's height, plus at most the 1 px border on each side (chat.css draws none now).
    const extra = frame.height - picBox.height;
    assert.ok(extra > -0.5 && extra < 2.5, `frame ${frame.height} vs picture ${picBox.height}`);
    // The attach button sits in the control row under the text box, with the Send and Hold to talk split button.
    assert.equal(await pp.locator('.control-row #pm-attach').count(), 1, 'attach button in the control row');
    // The placeholder fits on one line in the text box.
    const fit = await pp.evaluate(() => {
      const el = document.getElementById('pm-input');
      const cs = getComputedStyle(el);
      const ph = getComputedStyle(el, '::placeholder');
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.font = `${ph.fontWeight} ${ph.fontSize} ${ph.fontFamily}`;
      return { text: ctx.measureText(el.placeholder).width, room: el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) };
    });
    assert.ok(fit.text <= fit.room, 'placeholder fits on one line: ' + JSON.stringify(fit));
    await shot(pp, 'pm-image-shown-phone.png');
    const bb = await shown.boundingBox();
    assert.ok(bb.x + bb.width <= PHONE.width + 0.5, 'the PM bubble fits the phone: ' + JSON.stringify(bb));
    await shown.locator('.bubble-pic').tap();
    await pp.locator('.lightbox').waitFor();
    await until(() => pp.locator('.lightbox-img').evaluate((i) => i.complete && i.naturalWidth > 0), 'full picture in the lightbox on the phone', 8000);
    const full = await boxOf(pp, '.lightbox-img');
    assert.ok(full.x >= -0.5 && full.x + full.width <= PHONE.width + 0.5 && full.y >= -0.5 && full.y + full.height <= PHONE.height + 0.5, 'the full picture fits the phone: ' + JSON.stringify(full));
    await pp.keyboard.press('Escape');
    await until(() => pp.locator('.lightbox').count().then((n) => n === 0), 'Escape closes the lightbox on the phone');
    const sw = await pp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(sw.sw <= sw.iw, 'no sideways scroll with pictures: ' + JSON.stringify(sw));
  } finally {
    await closeContext(ph);
  }
});

test('files: a 1.3 MB file goes up in three chunks through the gateway, arrives byte-exact, and a chip download gives the same bytes', async () => {
  const dk = await openPage('files-desk', { viewport: DESK });
  try {
    const pg = dk.page;
    await pg.locator('#tab-pm').click();
    // 1.3 MB of random bytes: the gateway takes one megabyte a request, so this goes as 512 KB, 512 KB and about 246 KB chunks.
    const data = crypto.randomBytes(1300000);
    const chunks0 = mock.seen.fileChunks.length;
    const uploads0 = mock.seen.fileUploads.length;
    await pg.setInputFiles('#pm-file', { name: 'big-export.bin', mimeType: 'application/octet-stream', buffer: data });
    await until(() => pg.locator('#pm-tray .att-file.att-ready').count().then((n) => n === 1), 'big file ready through the gateway', 30000);
    assert.equal(mock.seen.fileUploads.length - uploads0, 1, 'one file reached the store');
    const mine = mock.seen.fileChunks.slice(chunks0);
    assert.deepEqual(mine.map((c) => c.bytes), [524288, 524288, 1300000 - 1048576], 'three chunks: ' + JSON.stringify(mine));
    assert.deepEqual(mine.map((c) => c.offset), [0, 524288, 1048576], 'chunks in order');
    const id = mock.seen.fileUploads.at(-1).id;
    await pg.locator('#pm-input').fill('the big export');
    await pg.locator('#pm-input').press('Enter');
    await until(() => { const s = mock.seen.pmSends.at(-1); return s && s.text === 'the big export' ? s : null; }, 'send with the big file');
    assert.deepEqual(mock.seen.pmSends.at(-1).files, [id], 'the message names the file');
    assert.ok(mock.fileBytes(id).equals(data), 'the mock holds the same bytes that were picked');
    // Tapping the chip downloads the file: the browser saves the same bytes under the same name.
    const chip = pg.locator('.bubble.owner', { hasText: 'the big export' }).locator('.file-chip');
    await chip.waitFor();
    assert.equal(await chip.locator('.file-chip-size').innerText(), (1300000 / 1048576).toFixed(1) + ' MB');
    const [dl] = await Promise.all([pg.waitForEvent('download', { timeout: 30000 }), chip.click()]);
    assert.equal(dl.suggestedFilename(), 'big-export.bin');
    assert.ok(fs.readFileSync(await dl.path()).equals(data), 'the download has the same bytes');
    await shot(pg, 'web-files-desktop-chips.png');
  } finally {
    await closeContext(dk);
  }
});

test('phone: a file tile in the tray and a file chip in the transcript fit the phone width, and the page does not scroll sideways', async () => {
  const ph = await openPage('phone-files', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pp = ph.page;
    await pp.locator('#tab-pm').tap();
    await until(() => pp.locator('#pm-attach').isVisible(), 'attach button on the phone');
    // A long name, so the ellipsis is what has to make it fit.
    const longName = 'a-very-long-service-account-export-name-for-the-phone-check.json';
    await pp.setInputFiles('#pm-file', { name: longName, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ note: 'phone check', pad: 'x'.repeat(3000) })) });
    await until(() => pp.locator('#pm-tray .att-file.att-ready').count().then((n) => n === 1), 'phone file tile ready');
    const tile = await boxOf(pp, '#pm-tray .att-file');
    assert.ok(tile.x >= -0.5 && tile.x + tile.width <= PHONE.width + 0.5, 'tray tile fits the phone: ' + JSON.stringify(tile));
    await shot(pp, 'web-files-phone-tray.png');
    await pp.locator('#pm-input').fill('phone file');
    await pp.locator('#pm-send').tap();
    const bubble = pp.locator('.bubble.owner', { hasText: 'phone file' });
    await bubble.locator('.file-chip').waitFor({ timeout: 8000 });
    const chip = await bubble.locator('.file-chip').boundingBox();
    assert.ok(chip.x >= -0.5 && chip.x + chip.width <= PHONE.width + 0.5, 'Morgan chip fits the phone: ' + JSON.stringify(chip));
    // A file from the PM with a caption: its chip fits too.
    mock.pmShareFile({ name: 'report.csv', type: 'text/csv', data: Buffer.from('name,score\nada,9\n'), caption: 'The report is ready on your phone.' });
    const pmChip = pp.locator('.bubble.pm', { hasText: 'The report is ready on your phone.' }).locator('.file-chip');
    await pmChip.waitFor({ timeout: 8000 });
    const pc = await pmChip.boundingBox();
    assert.ok(pc.x >= -0.5 && pc.x + pc.width <= PHONE.width + 0.5, 'PM chip fits the phone: ' + JSON.stringify(pc));
    await shot(pp, 'web-files-phone-chips.png');
    const sw = await pp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(sw.sw <= sw.iw, 'no sideways scroll with files: ' + JSON.stringify(sw));
  } finally {
    await closeContext(ph);
  }
});

test('phone: a download whose connection drops goes on by itself; one that keeps failing shows Retry, which goes on from there', { timeout: 120000 }, async () => {
  const ph = await openPage('phone-download', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pp = ph.page;
    await pp.locator('#tab-pm').tap();
    const data = crypto.randomBytes(3 * 1024 * 1024);
    mock.pmShareFile({ name: 'reel.bin', type: 'application/octet-stream', data, caption: 'A big one for the phone.' });
    const chip = pp.locator('.bubble.pm', { hasText: 'A big one for the phone.' }).locator('.file-chip');
    await chip.waitFor({ timeout: 8000 });
    const id = await chip.getAttribute('data-id');
    const readsOf = () => mock.seen.mediaReads.filter((r) => r.id === id);

    // Cut once after 1 MB: the page asks for the rest and the saved file is whole.
    mock.breakRaw(id, [1048576]);
    const [dl] = await Promise.all([pp.waitForEvent('download', { timeout: 30000 }), chip.tap()]);
    assert.ok(fs.readFileSync(await dl.path()).equals(data), 'the saved file has the same bytes');
    const reads = readsOf();
    assert.equal(reads.length, 2, 'two reads: ' + JSON.stringify(reads));
    assert.equal(reads[1].status, 206);
    assert.match(reads[1].range, /^bytes=[1-9]\d*-$/, 'the second one starts where the first broke');

    // Cut after 1 MB, then refused every time: the chip says where it stopped and offers Retry.
    mock.breakRaw(id, [1048576, ...Array(20).fill(0)]);
    await chip.tap();
    await chip.locator('.dl-on').waitFor();
    await chip.locator('.dl-retry').waitFor({ state: 'visible', timeout: 60000 });
    assert.match(await chip.locator('.file-chip-size').innerText(), /^Stopped at \d+%$/);
    await shot(pp, 'web-download-phone-stopped.png');
    const box = await chip.boundingBox();
    assert.ok(box.x >= -0.5 && box.x + box.width <= PHONE.width + 0.5, 'the chip with Retry fits the phone: ' + JSON.stringify(box));
    mock.breakRaw(id, []);
    const [dl2] = await Promise.all([pp.waitForEvent('download', { timeout: 30000 }), chip.tap()]);
    assert.ok(fs.readFileSync(await dl2.path()).equals(data), 'Retry saved the whole file');
    assert.match(readsOf().at(-1).range, /^bytes=[1-9]\d*-$/, 'Retry did not start over');
    assert.equal(await chip.locator('.dl-retry').isVisible(), false);
  } finally {
    await closeContext(ph);
  }
});

// ---- unread replies --------------------------------------------------------------------------
// The same unread list through the gateway (server/web.js). The pages are kept from thinking they have focus, so only a
// tick or Mark all read clears a reply here.
const mockApi = (method, p, body) => fetch(mock.url + p, {
  method, headers: { authorization: 'Bearer ' + MASTER, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json() }));
// Waits until the PM has finished its reply (a late echo would add an unread one mid-test), then clears the list.
const clearUnread = async () => {
  await until(() => mock.state.pm.status === 'idle', 'the PM is idle');
  await mockApi('POST', '/api/pm/unread/read-all');
};

for (const [device, opts] of [['phone', { viewport: PHONE, isMobile: true, hasTouch: true }], ['desktop', { viewport: DESK }]]) {
  for (const scenario of ['wake', 'manual']) {
    test(`agent alerts: ${device} ${scenario} fallback shows each pending prompt once`, async () => {
      await clearUnread();
      const saved = { ...mock.state.agents.find((a) => a.name === 'anvil-1') };
      const transcriptLength = mock.state.transcript.length;
      const savedPm = mock.state.pm;
      const h = require('../fake/agent-alerts')([saved]);
      const client = await openPage('agent-alerts-' + scenario, opts);
      const pg = client.page;
      try {
        await pg.locator('#agent-list .agent-card', { hasText: saved.name }).waitFor({ state: 'attached' });
        await pg.evaluate(() => {
          document.hasFocus = () => false;
          window.notifications = [];
          window.Notification = class { constructor(title, { body }) { window.notifications.push(body); } };
        });
        // Forward the real agent and PM bus messages in order, including metadata-only updates.
        h.bus.on('pm.entry', (e) => mock.rawEntry(e.role, e.text));
        h.bus.on('pm.status', mock.pmStatus);
        h.bus.on('agent.update', (a) => mock.update(a.name, { pmNotified: undefined, attentionId: undefined, ...a }));
        const warnings = pg.locator('.toast.warn', { hasText: saved.name + ' needs you' });
        const ask = (command) => h.ask(saved.id, command);
        // SessionStart sends a normal update. Wait for it to ensure all earlier messages have rendered.
        const sync = async (session) => {
          h.agents.handleHook('SessionStart', { anvilAgentId: saved.id, session_id: session });
          await pg.waitForFunction((s) => A.state.agents.some((a) => a.sessionId === s), session);
        };
        const wake = scenario === 'wake';
        h.settings.autoEvents = wake;
        ask('npm run build');
        if (wake) {
          await sync('starting');
          assert.equal(await warnings.count(), 0, 'the PM is still waking');
          await h.finish({ ok: false, text: 'Qwen4 could not wake. The request is queued.' });
        } else {
          ask('npm run build');
          ask('npm run test');
        }
        await sync('pending');
        await shot(pg, `agent-alerts-${device}-${scenario}.png`);
        const expected = ['Codex wants to run: npm run build'];
        if (!wake) expected.push('Codex wants to run: npm run test');
        assert.equal(await warnings.count(), expected.length);
        assert.deepEqual(await pg.evaluate(() => window.notifications), expected);
        h.settings.autoEvents = false;
        ask(wake ? 'npm run build' : 'npm run test');
        await sync('repeat');
        assert.equal(await warnings.count(), expected.length, 'metadata does not reset duplicate suppression');
        const prefix = 'echo ' + 'x'.repeat(310);
        ask(prefix + '1');
        ask(prefix + '2');
        ask(prefix + '2');
        await sync('clipped');
        assert.equal(await warnings.count(), expected.length + 2, 'changes beyond the displayed prefix count');
        assert.equal(await pg.evaluate(() => window.notifications.length), expected.length + 2);
      } finally {
        h.pm.shutdown();
        await closeContext(client);
        mock.pmStatus({ local: undefined, ...savedPm });
        mock.update(saved.name, { pmNotified: undefined, attentionId: undefined, ...saved });
        mock.state.transcript.splice(transcriptLength);
      }
    });
  }

  test(`agent alerts: ${device} leaves permission prompts to the PM and still shows an explicit escalation`, async () => {
    await clearUnread();
    const transcriptLength = mock.state.transcript.length;
    const client = await openPage('agent-alerts-' + device, opts);
    const pg = client.page;
    const saved = { ...mock.state.agents.find((a) => a.name === 'anvil-1'), pmNotified: undefined };
    try {
      const card = pg.locator('#agent-list .agent-card', { hasText: saved.name });
      await card.waitFor({ state: 'attached' });
      // Exercise the unfocused desktop notification path too, without touching OS permissions.
      await pg.evaluate(() => {
        document.hasFocus = () => false;
        window.notifications = [];
        window.Notification = class { constructor(title) { window.notifications.push(title); } };
      });
      const warnings = pg.locator('.toast.warn', { hasText: saved.name + ' needs you' });
      const ask = (attention, pmNotified) => mock.update(saved.name, { status: 'attention', attention, pmNotified });
      const command = 'Codex wants to run: npm run build';
      mock.rawEntry('event', `[Anvil event] Agent "${saved.name}" (${saved.id}, project anvil, headed) needs permission.\n${command}`);
      ask(command, true);
      await card.locator('.agent-msg', { hasText: command }).waitFor({ state: 'attached' });
      await shot(pg, `agent-alerts-${device}.png`);
      assert.equal(await warnings.count(), 0, 'no direct popup for a PM-handled request');

      ask(command, true);
      mock.update(saved.name, { status: 'working', attention: '', pmNotified: undefined });
      ask('Claude needs your permission to use Edit', true);
      await card.locator('.agent-msg', { hasText: 'permission to use Edit' }).waitFor({ state: 'attached' });
      assert.equal(await card.locator('.chip.s-attention').count(), 1, 'the prompt remains available for manual review');
      assert.equal(await warnings.count(), 0, 'repeated requests stay quiet');
      assert.deepEqual(await pg.evaluate(() => window.notifications), []);

      // With the PM idle the mock adds a fresh reply instead of flagging an earlier turn.
      assert.equal(mock.state.pm.status, 'idle');
      const summary = 'Should I approve the build?';
      assert.equal((await mockApi('POST', '/api/pm/attention', { summary })).status, 200);
      await pg.locator('#attention-pill').waitFor();
      await pg.locator('.row.attention', { hasText: summary }).waitFor();
      assert.equal(await pg.locator('#attention-count').innerText(), '1');
      await shot(pg, `agent-alerts-${device}-pm.png`);

      // A new request can lose its PM even without an intervening status change.
      ask(command, false);
      await warnings.waitFor({ timeout: 4000 });
      assert.deepEqual(await pg.evaluate(() => window.notifications), [saved.name + ' needs you']);
      mock.update(saved.name, { status: 'error', lastMessage: 'Build failed' });
      await pg.locator('.toast.error', { hasText: saved.name + ' failed' }).waitFor();
    } finally {
      await closeContext(client);
      mock.update(saved.name, saved);
      mock.state.transcript.splice(transcriptLength);
      await clearUnread();
    }
  });
}

test('browser: unread replies come through the gateway: the pill counts them, a tick clears one, and Mark all read clears the rest', async () => {
  await clearUnread();
  const d = await openPage('browser-unread', { viewport: DESK });
  try {
    const pg = d.page;
    await until(() => projectNames(pg).then((n) => n.length > 0), 'the browser page connected');
    await pg.evaluate(() => { document.hasFocus = () => false; });
    const a = mock.pmEntry('Browser reply one.');
    const b = mock.pmEntry('Browser reply two, a question?');
    await until(() => pg.locator('#unread-count').innerText().then((t) => t === '2'), 'two unread through the gateway');
    assert.equal(await pg.locator(`#pm-scroll .row[data-id="${a.id}"]`).evaluate((n) => n.classList.contains('unread')), true);
    await pg.locator(`#pm-scroll .row[data-id="${a.id}"] .unread-tick`).click();
    await until(() => pg.locator('#unread-count').innerText().then((t) => t === '1'), 'the tick cleared one');
    assert.deepEqual(mock.state.unread.items.map((i) => i.id), [b.id], 'the backend has the same list');
    await pg.locator('#unread-allread').click();
    await until(() => pg.locator('#unread-pill').isVisible().then((v) => !v), 'Mark all read hides the pill');
    assert.deepEqual(mock.state.unread.items, [], 'the backend list is empty');
    assert.equal(await pg.locator('#unread-allread').isVisible(), false);
  } finally {
    await closeContext(d);
  }
});

test('desktop browser: the unread pills keep the usage strip on screen at 1200 to 1920 px; the top bar height is reported with and without them', async (t) => {
  await clearUnread();
  const d = await openPage('desk-bar', { viewport: DESK });
  try {
    const pg = d.page;
    await until(() => projectNames(pg).then((n) => n.length > 0), 'the desktop page connected');
    await pg.evaluate(() => { document.hasFocus = () => false; });
    const widths = [1200, 1300, 1600, 1800, 1920];
    // The bar's height, whether the usage strip sits inside the bar, whether the pills sit below the strip's row, and no sideways scroll.
    const measure = async () => {
      const out = {};
      for (const w of widths) {
        await pg.setViewportSize({ width: w, height: 900 });
        await sleep(300);
        out[w] = await pg.evaluate(() => {
          const bar = document.getElementById('topbar').getBoundingClientRect();
          const strip = document.getElementById('usage-strip').getBoundingClientRect();
          const left = document.querySelector('.top-left').getBoundingClientRect();
          return {
            barH: Math.round(bar.height),
            stripInBar: strip.width > 0 && strip.top >= bar.top - 0.5 && strip.bottom <= bar.bottom + 0.5,
            // The usage strip has its own top row on a desktop, so the pills sit in the row below it.
            pillsBelowStrip: left.top >= strip.bottom - 0.5,
            noSideways: document.documentElement.scrollWidth <= window.innerWidth,
          };
        });
      }
      return out;
    };
    const none = await measure();
    for (let i = 1; i <= 12; i++) mock.pmEntry(`Bar reply ${i}.`);
    await mockApi('POST', '/api/pm/attention', { summary: 'Approve the production deploy' });
    await until(() => pg.locator('#unread-count').innerText().then((x) => x === '13'), 'thirteen unread');
    await until(() => pg.locator('#attention-pill').isVisible(), 'the Needs you pill');
    const some = await measure();
    // The flagged reply and two more replies are pinned too, so the Pinned pill shows beside the unread pills.
    const pinIds = [...new Set([mock.state.unread.items.find((i) => i.attention).id, ...mock.state.transcript.filter((e) => e.role === 'pm').slice(-3).map((e) => e.id)])].slice(0, 3);
    for (const id of pinIds) assert.equal((await mockApi('POST', '/api/pm/pins', { id })).status, 200);
    await until(() => pg.locator('#pins-pill').isVisible(), 'the Pinned pill');
    // Below 1800 px the pills hide their words, so each one is named by its aria-label instead (kept in step with the counts).
    await pg.setViewportSize({ width: 1600, height: 900 });
    await sleep(300);
    assert.equal(await pg.locator('#unread-pill').getAttribute('aria-label'), '13 unread, show the list', 'the unread pill is named at 1600 px');
    assert.equal(await pg.locator('#attention-pill').getAttribute('aria-label'), '1 needs you, jump to the first', 'the Needs you pill is named at 1600 px');
    assert.equal(await pg.locator('#pins-pill').getAttribute('aria-label'), '3 pinned messages', 'the Pinned pill is named at 1600 px');
    const all = await measure();
    await clearPins();   // cleared before the checks below, so a failed check cannot leave pins behind
    t.diagnostic('top bar height with no unread: ' + JSON.stringify(Object.fromEntries(widths.map((w) => [w, none[w].barH]))));
    t.diagnostic('top bar height with 13 unread and 1 needs you: ' + JSON.stringify(Object.fromEntries(widths.map((w) => [w, some[w].barH]))));
    t.diagnostic('top bar height with 13 unread, 1 needs you and 3 pins: ' + JSON.stringify(Object.fromEntries(widths.map((w) => [w, all[w].barH]))));
    for (const w of widths) {
      assert.equal(all[w].stripInBar, true, `the usage strip is inside the bar at ${w} px with the pins`);
      assert.equal(all[w].pillsBelowStrip, true, `the pills sit below the usage strip at ${w} px with the pins`);
      assert.equal(all[w].noSideways, true, `no sideways scroll at ${w} px with the pins`);
      assert.equal(all[w].barH, none[w].barH, `the pins add no row at ${w} px`);
      // On a desktop the bar is two rows (the usage strip on top, 26 px, and the menu row, 44 px) and a 1 px hairline: 71 px at every
      // desktop width, with every pill showing.
      assert.equal(all[w].barH, 71, `the top bar is 71 px at ${w} px with the pins`);
    }
    for (const w of widths) {
      assert.equal(some[w].stripInBar, true, `the usage strip is inside the bar at ${w} px`);
      assert.equal(some[w].pillsBelowStrip, true, `the pills sit below the usage strip at ${w} px`);
      assert.equal(some[w].noSideways, true, `no sideways scroll at ${w} px with the pills`);
    }
    // The 1280 px screenshot: the pills, the usage strip and the flagged reply at the bottom of the chat.
    await pg.setViewportSize({ width: 1280, height: 800 });
    await sleep(300);
    await pg.evaluate(() => { const s = document.getElementById('pm-scroll'); s.scrollTop = s.scrollHeight; });
    await sleep(200);
    await shot(pg, 'unread-desktop-1280.png');
    await mockApi('POST', '/api/pm/unread/read-all');
  } finally {
    await closeContext(d);
  }
});

test('phone: a run of tool steps is one row without the names, which come back cut to fit where there is room; the page does not scroll sideways, and a tap opens the steps on the screen', async () => {
  const ph = await openPage('phone-tool-run', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pp = ph.page;
    mock.ownerEntry('Phone run.');
    const long = 'mcp__anvil__an_extremely_long_tool_name_for_the_summary_test';
    for (const name of ['doc_create', 'doc_add_block', 'doc_add_block', long, long]) mock.tool(name, name);
    const run = pp.locator('.fold').last();
    await until(() => run.locator('.fold-body > .row').count().then((n) => n === 5), 'five steps on the phone');
    const sum = run.locator('.fold-sum');
    const measure = () => pp.evaluate(() => {
      const sumEl = [...document.querySelectorAll('.fold')].at(-1).querySelector('.fold-sum');
      const words = sumEl.querySelector('.fold-text');
      const names = sumEl.querySelector('.fold-names');
      const time = sumEl.querySelector('.fold-time').getBoundingClientRect();
      const r = sumEl.getBoundingClientRect();
      const scroll = document.querySelector('.transcript-scroll') || document.documentElement;
      return { sw: document.documentElement.scrollWidth, iw: window.innerWidth, chat: scroll.scrollWidth - scroll.clientWidth,
        left: r.left, right: r.right, height: r.height, timeRight: time.right, wordsCut: words.scrollWidth > words.clientWidth,
        names: getComputedStyle(names).display !== 'none', cut: names.scrollWidth > names.clientWidth, ellipsis: getComputedStyle(names).textOverflow, title: sumEl.title };
    });
    const fit = await measure();
    assert.ok(fit.sw <= fit.iw && fit.chat <= 0, 'no sideways scroll on the phone: ' + JSON.stringify(fit));
    assert.ok(fit.left >= 0 && fit.right <= PHONE.width, 'the line is inside the screen: ' + JSON.stringify(fit));
    assert.ok(fit.height < 30 && fit.timeRight <= fit.right, 'it is one row with its time on it: ' + JSON.stringify(fit));
    assert.ok(!fit.names && !fit.wordsCut, 'a phone has no room for the names, and its count is whole: ' + JSON.stringify(fit));
    assert.match(fit.title, /an_extremely_long_tool_name_for_the_summary_test ×2/, 'the full text is in the title');
    // A column with room for them shows the names, and these are too long for it.
    await pp.setViewportSize({ width: 600, height: PHONE.height });
    await until(async () => (await measure()).names, 'the names show at 600 px');
    const wide = await measure();
    assert.ok(wide.cut && wide.ellipsis === 'ellipsis' && !wide.wordsCut, 'the long names are cut with an ellipsis: ' + JSON.stringify(wide));
    assert.ok(wide.height < 30 && wide.timeRight <= wide.right && wide.right <= 600, 'still one row with its time on it: ' + JSON.stringify(wide));
    await pp.setViewportSize(PHONE);
    assert.equal(await sum.getAttribute('aria-expanded'), 'false', 'collapsed on the phone too');
    await sum.tap();
    await until(() => sum.getAttribute('aria-expanded').then((v) => v === 'true'), 'a tap opens the run');
    const right = await run.locator('.fold-line').evaluateAll((els) => Math.max(...els.map((e) => e.getBoundingClientRect().right)));
    assert.ok(right > 0 && right <= PHONE.width, 'the open steps stay on the screen: ' + right);
    await shot(pp, 'tool-run-phone.png');
  } finally {
    await closeContext(ph);
  }
});

test('phone: the unread pills sit in the one-row top bar, the page never scrolls sideways, and a flagged reply can be read there', async () => {
  await clearUnread();
  const ph = await openPage('phone-unread', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pp = ph.page;
    await until(() => pp.locator('#usage-strip .usage-seg').count().then((n) => n > 0), 'usage strip on the phone');
    await pp.evaluate(() => { document.hasFocus = () => false; });
    mock.pmEntry('A plain phone reply.');
    mock.pmEntry('A quiet phone question?', { quiet: true });
    mock.pmEntry('A routine quiet reply, which does not count.', { quiet: true });
    const flag = await mockApi('POST', '/api/pm/attention', { summary: 'Pick a deploy time' });
    assert.equal(flag.status, 200);
    await until(() => pp.locator('#attention-pill').isVisible(), 'the Needs you pill shows on the phone');
    assert.equal(await pp.locator('#unread-count').innerText(), '3', 'the phone pill says just the count');
    // One row: the bar stays at 56 px or less, at the top, and every pill is inside the bar and the gutters.
    const bar = await boxOf(pp, '#topbar');
    assert.ok(bar.y <= 0.5 && bar.height <= 44.5, 'the top bar is still one 44 px row: ' + JSON.stringify(bar));
    for (const sel of ['#btn-menu', '#attention-pill', '#unread-pill', '#unread-allread']) {
      const b = await boxOf(pp, sel);
      assert.ok(b.x >= 15.5 && b.x + b.width <= PHONE.width - 15.5, sel + ' is inside the 16 px gutters: ' + JSON.stringify(b));
      assert.ok(b.y >= bar.y && b.y + b.height <= bar.y + bar.height, sel + ' is inside the top bar: ' + JSON.stringify([b, bar]));
    }
    const sw = await pp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(sw.sw <= sw.iw, 'no sideways scroll on the phone: ' + JSON.stringify(sw));
    // While the pills show, the wordmark steps aside and the usage strip stays.
    assert.equal(await pp.locator('#usage-strip').isVisible(), true, 'the usage strip stays on the phone with the pills');
    assert.equal(await pp.locator('#wordmark').isVisible(), false, 'the wordmark steps aside for the pills');
    await shot(pp, 'unread-phone.png');
    // The attention reply is read with its tick, and the pills go away with the last one.
    const item = mock.state.unread.items.find((i) => i.attention);
    await pp.locator(`#pm-scroll .row[data-id="${item.id}"] .unread-tick`).tap();
    await until(() => pp.locator('#attention-pill').isVisible().then((v) => !v), 'the tick clears the Needs you pill');
    await pp.locator('#unread-allread').tap();
    await until(() => pp.locator('#unread-pill').isVisible().then((v) => !v), 'Mark all read clears the phone pills');
    assert.deepEqual(mock.state.unread.items, []);
    assert.equal(await pp.locator('#wordmark').isVisible(), true, 'the wordmark comes back');
    const sw2 = await pp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(sw2.sw <= sw2.iw, 'no sideways scroll once the pills are gone: ' + JSON.stringify(sw2));
  } finally {
    await closeContext(ph);
  }
});

// ---- pins ------------------------------------------------------------------------------------
// The same pins through the gateway (server/web.js). The pins are read from and cleared on the backend.
const clearPins = async () => {
  for (const i of mock.state.pins.items) await mockApi('DELETE', '/api/pm/pins/' + i.id);
};
const pinRow = (pg, id) => pg.locator(`#pm-scroll .row[data-id="${id}"]`);
// Clicks a message's pin once the chat has stopped gliding down to a new message (see clickPin in ui.test.js).
async function clickPin(pg, id) {
  await until(() => pinRow(pg, id).evaluate(async (row) => {
    const top = row.getBoundingClientRect().top;
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      if (row.getBoundingClientRect().top !== top) return false;
    }
    const at = row.getBoundingClientRect(), box = document.getElementById('pm-scroll').getBoundingClientRect();
    return at.top >= box.top && at.bottom <= box.bottom;
  }), 'the chat stands still with the message in view');
  await pinRow(pg, id).locator('.pin-btn').click();
}
const popoverRow = (pg, id) => pg.locator(`#pins-menu .pins-row[data-id="${id}"]`);
// A small real PNG (the app icon) as base64, for a picture the owner sends.
const picB64 = fs.readFileSync(path.join(ROOT, 'app', 'icon.png')).toString('base64');

test('browser: a pin from the page goes through the gateway: the pin, the Pinned pill, the popover and Unpin (pins-desktop.png, pins-menu.png)', async () => {
  await clearUnread();
  await clearPins();
  const d = await openPage('browser-pins', { viewport: DESK });
  try {
    const pg = d.page;
    await until(() => projectNames(pg).then((n) => n.length > 0), 'the browser page connected');
    await pg.evaluate(() => { document.hasFocus = () => false; });
    const reply = mock.pmEntry('A reply to keep for Morgan. It has the steps for the install.');
    const up = await mockApi('POST', '/api/pm/images', { type: 'image/png', data: picB64, name: 'screen.png' });
    assert.equal(up.status, 200, JSON.stringify(up.body));
    const owner = mock.ownerEntry('Here is the screen I mean.', { images: [{ id: up.body.id, type: 'image/png' }] });
    await pinRow(pg, owner.id).locator('.bubble-pic').waitFor();
    await clickPin(pg, reply.id);
    await clickPin(pg, owner.id);
    await until(() => pg.locator('#pins-count').innerText().then((t) => t === '2'), 'two pins counted through the gateway');
    assert.deepEqual(mock.state.pins.items.map((i) => i.id), [owner.id, reply.id], 'the backend has the same pins, newest first');
    assert.equal(await pinRow(pg, owner.id).locator('.pin-btn').getAttribute('aria-pressed'), 'true');
    // The chat at its end, with the pinned messages, and the top bar.
    await pg.evaluate(() => { const s = document.getElementById('pm-scroll'); s.scrollTop = s.scrollHeight; });
    await until(() => pinRow(pg, owner.id).evaluate((n) => { const r = n.getBoundingClientRect(); const sc = document.getElementById('pm-scroll').getBoundingClientRect(); return r.bottom <= sc.bottom + 1 && r.top >= sc.top; }), 'the pinned messages are in view');
    await shot(pg, 'pins-desktop.png');
    // The popover under the pill, newest first, and inside the window.
    await pg.locator('#pins-pill').click();
    await pg.locator('#pins-menu').waitFor();
    assert.deepEqual(await pg.locator('#pins-menu .pins-row').evaluateAll((els) => els.map((e) => e.dataset.id)), [owner.id, reply.id]);
    const box = await boxOf(pg, '#pins-menu');
    assert.ok(box.x >= 0 && box.x + box.width <= DESK.width && box.y + box.height <= DESK.height, 'the popover is on the screen: ' + JSON.stringify(box));
    await shot(pg, 'pins-menu.png');
    // Unpin from the popover: the backend and the page both drop it.
    await popoverRow(pg, owner.id).locator('.pins-btn', { hasText: 'Unpin' }).click();
    await until(() => mock.state.pins.items.length === 1, 'the backend dropped the pin');
    await until(() => pg.locator('#pins-count').innerText().then((t) => t === '1'), 'the page counts one pin');
    assert.equal(await pinRow(pg, owner.id).locator('.pin-btn').getAttribute('aria-pressed'), 'false', 'the bubble is unpinned too');
    await clearPins();
    await until(() => pg.locator('#pins-pill').isHidden(), 'the Pinned pill goes with the last pin');
  } finally {
    await closeContext(d);
  }
});

test('desktop browser: a pin that is no longer in the loaded chat is fetched from the history on Jump and shown, flashed and in view', async () => {
  await clearUnread();
  await clearPins();
  const early = mock.pmEntry('An early reply, pinned before a long chat.');
  assert.equal((await mockApi('POST', '/api/pm/pins', { id: early.id })).status, 200);
  // Two thousand more entries (the server keeps the last 2000 for a jump) push it out of the chat the page is sent.
  const keep = mock.state.transcript.length;
  for (let i = 0; i < 2100; i++) mock.state.transcript.push({ id: 'e-filler-' + i, ts: new Date().toISOString(), role: 'pm', text: 'Filler ' + i });
  const d = await openPage('desk-old-pin', { viewport: DESK });
  try {
    const pg = d.page;
    await until(() => pg.locator('#pins-count').innerText().then((t) => t === '1'), 'the pin counted on a fresh page');
    assert.equal(await pg.locator(`#pm-scroll .row[data-id="${early.id}"]`).count(), 0, 'the pinned reply is not in the loaded chat');
    await pg.locator('#pins-pill').click();
    await pg.locator('#pins-menu .pins-row').waitFor();
    await pg.locator('#pins-menu .pins-btn', { hasText: 'Jump' }).click();
    // The message is still in the history, so Jump loads it from the server, shows it and flashes it.
    await until(() => pg.locator(`#pm-scroll .row[data-id="${early.id}"]`).count().then((n) => n === 1), 'the pinned reply is loaded');
    await until(() => pg.locator(`#pm-scroll .row[data-id="${early.id}"]`).evaluate((e) => e.classList.contains('flash')), 'the pinned reply flashes');
    assert.equal(await pg.locator('#pins-menu').isVisible(), false, 'Jump closes the popover');
    assert.match(await pg.locator(`#pm-scroll .row[data-id="${early.id}"] .bubble`).innerText(), /An early reply, pinned before a long chat\./, 'the whole text is shown');
  } finally {
    await closeContext(d);
    mock.state.transcript.splice(keep);
    await clearPins();
  }
});

test('phone: the Pinned pill sits in the one-row top bar with the unread pills, the popover fits the phone screen, and Jump closes it (pins-phone.png)', async (t) => {
  await clearUnread();
  await clearPins();
  const ph = await openPage('phone-pins', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pp = ph.page;
    await until(() => pp.locator('#usage-strip .usage-seg').count().then((n) => n > 0), 'usage strip on the phone');
    await pp.evaluate(() => { document.hasFocus = () => false; });
    const reply = mock.pmEntry('A phone reply to keep.');
    mock.pmEntry('A quiet phone reply.', { quiet: true });
    assert.equal((await mockApi('POST', '/api/pm/attention', { summary: 'Pick a deploy time for the release' })).status, 200);
    await pinRow(pp, reply.id).locator('.pin-btn').tap();
    await until(() => pp.locator('#pins-count').innerText().then((t) => t === '1'), 'the phone counts the pin');
    await until(() => pp.locator('#attention-pill').isVisible(), 'the Needs you pill shows on the phone');
    // One row, with the attention, unread and pinned pills all inside the bar and the 16 px gutters.
    const bar = await boxOf(pp, '#topbar');
    assert.ok(bar.y <= 0.5 && bar.height <= 44.5, 'the top bar is still one 44 px row: ' + JSON.stringify(bar));
    for (const sel of ['#btn-menu', '#attention-pill', '#unread-pill', '#unread-allread', '#pins-pill']) {
      const b = await boxOf(pp, sel);
      assert.ok(b.x >= 15.5 && b.x + b.width <= PHONE.width - 15.5, sel + ' is inside the 16 px gutters: ' + JSON.stringify(b));
      assert.ok(b.y >= bar.y && b.y + b.height <= bar.y + bar.height, sel + ' is inside the top bar: ' + JSON.stringify([b, bar]));
    }
    const sw = await pp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(sw.sw <= sw.iw, 'no sideways scroll on the phone with the pins: ' + JSON.stringify(sw));
    // Every time line stays on one line inside the gutters, with its pin (the attention reply's marker too).
    // A quiet reply's time line shows once its group and its own line are open, so all of them are opened first.
    await pp.evaluate(() => {
      document.querySelectorAll('.fold:not(.open):has(.bubble.quiet) .fold-sum').forEach((b) => b.click());
      document.querySelectorAll('.fold-body > .row:not(.open):has(.bubble.quiet) > .fold-line').forEach((b) => b.click());
    });
    const metas = await pp.locator('#pm-scroll .bubble-meta').evaluateAll((els) => els.map((e) => {
      const r = e.getBoundingClientRect();
      return { h: Math.round(r.height), left: r.left, right: r.right, text: e.innerText };
    }));
    for (const m of metas) assert.ok(m.h < 22 && m.left >= 15.5 && m.right <= PHONE.width - 15.5, 'a time line is one line inside the gutters: ' + JSON.stringify(m));
    assert.ok(metas.length >= 3, 'the time lines were read');
    assert.equal(await pp.locator('#usage-strip').isVisible(), true, 'the usage strip stays on the phone');
    // The first AI provider is whole: the pills leave the strip room for it, so it is not cut off at either edge.
    const strip = await boxOf(pp, '#usage-strip');
    const first = await boxOf(pp, '#usage-strip .usage-seg.usage-first');
    assert.ok(first.x >= strip.x - 0.5 && first.x + first.width <= strip.x + strip.width + 0.5, 'the first AI provider is cut off by the pills: ' + JSON.stringify({ first, strip }));
    // With the pills, the first provider's 7d window still shows, the chip (if anything is hidden) fits inside the strip, and nothing is cut off.
    const pillFit = await usageFit(pp);
    assert.deepEqual(pillFit.outside, [], 'a visible usage item is cut off beside the pills: ' + JSON.stringify(pillFit));
    assert.ok(pillFit.sw <= pillFit.cw, 'the strip scrolls sideways beside the pills: ' + JSON.stringify(pillFit));
    const pillChip = await pp.evaluate(() => { const c = document.querySelector('#usage-strip .usage-more'); const r = c.getBoundingClientRect(); const sr = document.getElementById('usage-strip').getBoundingClientRect(); return { shown: getComputedStyle(c).display !== 'none', inside: r.right <= sr.right + 0.5, text: c.textContent }; });
    assert.ok(!pillChip.shown || pillChip.inside, 'the +N chip fits inside the strip beside the pills: ' + JSON.stringify(pillChip));
    const pillWins = await pp.locator('#usage-strip .usage-first .usage-win').evaluateAll((els) => els.map((e) => getComputedStyle(e).display !== 'none'));
    assert.equal(pillWins[0], true, 'the 7d percent shows beside the pills');
    t.diagnostic(`phone 390 px with pills: strip ${pillFit.stripW.toFixed(1)} px wide, chip '${pillChip.text}'`);
    // The popover opens under the pill and fits the screen.
    await pp.locator('#pins-pill').tap();
    await pp.locator('#pins-menu').waitFor();
    const menu = await boxOf(pp, '#pins-menu');
    assert.ok(menu.x >= 0 && menu.x + menu.width <= PHONE.width && menu.y + menu.height <= PHONE.height, 'the popover fits the phone screen: ' + JSON.stringify(menu));
    assert.ok(menu.width >= 300, 'the popover is still a readable width: ' + menu.width);
    await shot(pp, 'pins-phone.png');
    // Jump from the phone closes the popover and brings the reply to the chat.
    await popoverRow(pp, reply.id).locator('.pins-btn', { hasText: 'Jump' }).tap();
    await until(() => pp.locator('#pins-menu').isHidden(), 'Jump closes the popover on the phone');
    await until(() => pinRow(pp, reply.id).evaluate((n) => n.classList.contains('flash')), 'the reply flashes on the phone');
    await clearPins();
    await mockApi('POST', '/api/pm/unread/read-all');
  } finally {
    await closeContext(ph);
  }
});

test('phone: with driving mode on its toggle sits on the control row beside hands-free, is 40 px or more, and the page does not scroll sideways (drive-phone.png)', async () => {
  const ph = await openPage('phone-drive', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pp = ph.page;
    await pp.locator('#tab-pm').tap();
    await pp.locator('#hf-btn').waitFor({ state: 'visible' });
    assert.equal(await pp.locator('#drive-btn').isVisible(), false, 'no driving button while the mode is off');
    mock.setSettings({ pm: { driving: true } });
    await pp.locator('#drive-btn').waitFor({ state: 'visible' });
    await until(() => pp.locator('#drive-btn').evaluate((b) => b.classList.contains('on')), 'driving on the phone');
    const d = await boxOf(pp, '#drive-btn');
    const hf = await boxOf(pp, '#hf-btn');
    assert.ok(d.width >= 40 && d.height >= 40, 'the driving toggle is a 40 px tap target: ' + JSON.stringify(d));
    assert.ok(Math.abs(d.y - hf.y) <= 3, 'the driving toggle is on the same line as hands-free: ' + JSON.stringify([d, hf]));
    const more = await boxOf(pp, '.more-wrap');
    assert.ok(Math.abs(more.y - d.y) <= 3 && more.x + more.width <= PHONE.width - 12, 'the More button still fits on that line: ' + JSON.stringify([more, d]));
    assert.ok(d.x >= 0 && d.x + d.width <= PHONE.width, 'the driving toggle is on the screen: ' + JSON.stringify(d));
    const sw = await pp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(sw.sw <= sw.iw, 'no sideways scroll with the driving toggle: ' + JSON.stringify(sw));
    await pp.locator('#pm-composer').screenshot({ path: path.join(SHOTS, 'drive-phone.png') });
    // A tap turns it off, and the button goes away.
    await pp.locator('#drive-btn').tap();
    await until(() => mock.state.settings.pm.driving === false, 'driving off again');
    await pp.locator('#drive-btn').waitFor({ state: 'hidden' });
  } finally {
    await closeContext(ph);
  }
});

// The switch row of one project in the Project PMs group: its name is the whole text of the row's name.
const switchNamed = (group, name) => group.locator('.switch-row').filter({ hasText: new RegExp('^\\s*' + name + '\\s*$') });
// Project PMs (the Demo City pilot, app/renderer/ppm.js and pm.js): off by default. The Settings group turns the pilot on for a
// project; its chip on the project row opens its own tab, whose chat is apart from the PM tab; the owner picker lists it above the
// docs; a doc in its project's tree talks to it; turning the pilot off takes it all away. Desktop, then the phone at 390 px.
// Screenshots: ppm-*.png in /tmp/anvil-e2e.
test('project PMs: the Settings group turns the pilot on for a project, its tab chats apart from the PM tab, its doc tree goes to it, and off takes it all away (desktop and phone)', async () => {
  const doc = (await mockApi('POST', '/api/docs', { title: 'Hover Racer plan' })).body;
  const desk = await openPage('ppm-desktop', { viewport: DESK });
  try {
    const dp = desk.page;
    await until(() => dp.locator('#project-list .proj[data-project="hover-racer"]').count().then((n) => n > 0), 'browser projects');
    // Off by default: no chip on any row, and the settings group is there with its switch off.
    assert.equal(await dp.locator('#project-list .ppm-chip').count(), 0, 'off by default: no project PM chip');
    await openDrawer(dp);
    await dp.locator('#btn-settings').click();
    const group = dp.locator('.modal section.set-section', { hasText: 'Project PMs' });
    await group.waitFor();
    assert.equal(await group.locator('.switch-row', { hasText: 'Project PMs on' }).locator('input').isChecked(), false, 'the switch is off by default');
    await group.locator('.switch-row', { hasText: 'Project PMs on' }).click();
    await switchNamed(group, 'hover-racer').click();
    await group.scrollIntoViewIfNeeded();
    await sleep(200);
    await dp.locator('.modal').screenshot({ path: path.join(SHOTS, 'ppm-settings-desktop.png') });
    await dp.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
    await dp.locator('.modal').waitFor({ state: 'detached' });
    await until(() => mock.state.settings.pm.projectPms === true, 'the pilot is saved on');
    assert.deepEqual(mock.state.settings.pm.projectPmProjects, ['hover-racer'], 'the project is listed');
    assert.equal(mock.state.settings.pm.projectPmDocTrees, true, 'doc trees go to the PM by default');
    assert.equal(mock.state.settings.pm.projectPmIdleMinutes, 15, 'idle minutes default to 15');
    // The project row shows its PM's state as a chip (asleep until someone uses it).
    await openDrawer(dp);
    const chip = dp.locator('#project-list .proj[data-project="hover-racer"] .ppm-chip');
    await until(() => chip.count().then((n) => n === 1), 'the chip on the hover-racer row');
    await until(async () => (await chip.textContent()).trim() === 'asleep', 'the chip says asleep');
    // The owner picker lists the project PM above the docs.
    await dp.locator('#project-list .proj[data-project="hover-racer"] .chat-chip').click();
    await dp.locator('.modal .chat-pick-list').waitFor();
    const picks = await dp.locator('.modal .chat-pick').allInnerTexts();
    assert.deepEqual(picks.slice(0, 2), ['PM tab', 'hover-racer PM'], 'the project PM is listed right after the PM tab');
    assert.ok(picks.includes('Hover Racer plan'), 'the docs follow it');
    await dp.keyboard.press('Escape');
    await dp.locator('.modal').waitFor({ state: 'detached' });
    // The chip opens the project PM's own tab, which is named for it. (The dialog closed the drawer, so it is opened again.)
    await openDrawer(dp);
    await chip.click();
    const tab = dp.locator('#tabbar .tab[data-id="ppm:hover-racer"]');
    await tab.waitFor();
    assert.equal((await tab.textContent()).trim(), 'hover-racer PM', 'the tab is named for the project PM');
    await until(() => mock.seen.views.some((v) => v.kind === 'ppm' && v.project === 'hover-racer'), 'the view reports the project PM tab');
    await until(async () => (await chip.textContent()).trim() === 'awake', 'the chip says awake once the tab wakes it');
    await until(() => dp.locator('#view-pm:not(.hidden) #pm-input[placeholder="Message hover-racer PM"]').count().then((n) => n === 1), 'the composer names the project PM');
    // A message here goes to the project PM and its reply comes back here, not to the PM tab.
    await dp.fill('#pm-input', 'hello hover racer PM');
    await dp.press('#pm-input', 'Enter');
    await dp.locator('#view-pm .bubble.owner', { hasText: 'hello hover racer PM' }).waitFor();
    await dp.locator('#view-pm .bubble.pm', { hasText: 'echo from hover-racer PM: hello hover racer PM' }).waitFor();
    await until(() => dp.locator('#pm-status.p-idle').count(), 'the project PM is idle again');
    assert.deepEqual(mock.seen.ppmSends.at(-1), { project: 'hover-racer', text: 'hello hover racer PM', docId: null }, 'the message went to the project PM');
    assert.equal(mock.seen.pmSends.some((s) => s.text === 'hello hover racer PM'), false, 'the main PM never saw it');
    await shot(dp, 'ppm-tab-desktop.png');
    // A reload brings the project PM's tab back (its tab is saved on the backend), and its chat reads the rows the backend keeps.
    await dp.reload();
    await dp.locator('#tabbar .tab[data-id="ppm:hover-racer"]').waitFor();
    await dp.locator('#view-pm:not(.hidden) #pm-input[placeholder="Message hover-racer PM"]').waitFor();
    await dp.locator('#view-pm .bubble.owner', { hasText: 'hello hover racer PM' }).waitFor();
    await dp.locator('#view-pm .bubble.pm', { hasText: 'echo from hover-racer PM: hello hover racer PM' }).waitFor();
    assert.deepEqual((await mockApi('GET', '/api/ppm/hover-racer/transcript')).body.entries.map((e) => e.text).slice(-2), ['hello hover racer PM', 'echo from hover-racer PM: hello hover racer PM'], 'the backend keeps the rows');
    // The PM tab shows the main PM's chat only.
    await dp.locator('#tab-pm').click();
    assert.equal(await dp.locator('#view-pm .bubble', { hasText: 'echo from hover-racer PM' }).count(), 0, 'the PM tab does not show the project PM');
    assert.equal(await dp.locator('#view-pm .bubble.owner', { hasText: 'hello hover racer PM' }).count(), 0, 'nor Morgan\'s message to it');
    // A doc in the project's tree talks to the project PM; its chat shows that PM's rows for the doc.
    await mockApi('POST', `/api/docs/${doc.id}/project`, { project: 'hover-racer' });
    await until(() => dp.evaluate((id) => (window.A.state.docs || []).some((d) => d.id === id && d.project === 'hover-racer'), doc.id), 'the doc is in the project tree');
    await dp.evaluate((id) => window.A.tabs.openDoc(id), doc.id);
    await dp.locator('.doc-chat').waitFor({ state: 'visible' });
    await dp.fill('#pm-input', 'hello doc chat');
    await dp.press('#pm-input', 'Enter');
    await dp.locator('.doc-chat .bubble.pm', { hasText: 'echo from hover-racer PM: hello doc chat' }).waitFor();
    assert.equal(mock.seen.ppmSends.at(-1).docId, doc.id, 'the doc message went to the project PM with the doc');
    assert.equal(mock.seen.pmSends.some((s) => s.text === 'hello doc chat'), false, 'the main PM did not get the doc message');
    // The doc's own menu (the ⋯ after its name, a top-level doc) has the project PM item. Its picker sets the project to none and
    // back to hover-racer, through POST /api/docs/<id>/project, and the menu's label follows.
    const docProject = async () => (await mockApi('GET', '/api/docs')).body.docs.find((d) => d.id === doc.id).project || null;
    await dp.locator('.doc-crumb-more').first().click();
    await dp.locator('.doc-menu[aria-label="Document menu"] [role="menuitem"]', { hasText: 'Project PM: hover-racer' }).waitFor();
    await dp.locator('.doc-menu').screenshot({ path: path.join(SHOTS, 'ppm-docmenu.png') });
    await dp.locator('.doc-menu [role="menuitem"]', { hasText: 'Project PM: hover-racer' }).click();
    const picker = dp.locator('.doc-menu[aria-label="Project PM"]');
    await picker.waitFor();
    assert.deepEqual(await picker.locator('[role="menuitem"]').allInnerTexts(), ['None', 'hover-racer (current)'], 'the picker lists None, then the listed projects');
    await picker.locator('[role="menuitem"]', { hasText: /^None$/ }).click();
    await until(async () => (await docProject()) === null, 'the doc has no project PM');
    await dp.locator('.doc-crumb-more').first().click();
    await dp.locator('.doc-menu [role="menuitem"]', { hasText: 'Project PM: none' }).waitFor();
    await dp.locator('.doc-menu [role="menuitem"]', { hasText: 'Project PM: none' }).click();
    await dp.locator('.doc-menu[aria-label="Project PM"] [role="menuitem"]', { hasText: /^hover-racer/ }).click();
    await until(async () => (await docProject()) === 'hover-racer', 'the doc is back in the hover-racer tree');
    // Settings: the switch goes off. The chip, the tab and the picker's project PM go with it.
    await openDrawer(dp);
    await dp.locator('#btn-settings').click();
    await dp.locator('.modal section.set-section', { hasText: 'Project PMs' }).locator('.switch-row', { hasText: 'Project PMs on' }).click();
    await dp.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
    await dp.locator('.modal').waitFor({ state: 'detached' });
    await until(() => mock.state.settings.pm.projectPms === false, 'the pilot is saved off');
    await until(() => dp.locator('#tabbar .tab[data-id="ppm:hover-racer"]').count().then((n) => n === 0), 'the project PM tab closes with the pilot');
    assert.equal(await dp.locator('#project-list .ppm-chip').count(), 0, 'no chip with the pilot off');
    // Back on, for the phone: the chip is there on a 390 px screen, and its tab shows the same chat.
    await mockApi('PUT', '/api/settings', { pm: { projectPms: true, projectPmProjects: ['hover-racer'] } });
    await until(() => dp.locator('#project-list .ppm-chip').count().then((n) => n === 1), 'the chip comes back with the pilot');
  } finally {
    await closeContext(desk);
  }

  const ph = await openPage('ppm-phone', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pp = ph.page;
    await until(() => pp.locator('#project-list .proj[data-project="hover-racer"]').count().then((n) => n > 0), 'phone projects');
    await openDrawer(pp);
    const chip = pp.locator('#project-list .proj[data-project="hover-racer"] .ppm-chip');
    await until(() => chip.count().then((n) => n === 1), 'phone: the chip on the hover-racer row');
    await pp.locator('#project-list .proj[data-project="hover-racer"]').scrollIntoViewIfNeeded();
    await sleep(200);
    await shot(pp, 'ppm-drawer-phone.png');
    await chip.tap();
    await pp.locator('#tabbar .tab[data-id="ppm:hover-racer"]').waitFor();
    await pp.locator('#view-pm:not(.hidden) #pm-input').waitFor();
    await pp.fill('#pm-input', 'hello from the phone');
    // On a phone Enter makes a new line, so the Send button sends (A.enterSends in util.js).
    await pp.locator('#pm-send').tap();
    await pp.locator('#view-pm .bubble.pm', { hasText: 'echo from hover-racer PM: hello from the phone' }).waitFor();
    await sleep(250);
    await shot(pp, 'ppm-tab-phone.png');
    assert.equal(await pp.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'the phone page does not scroll sideways');
    await openDrawer(pp);
    await pp.locator('#btn-settings').tap();
    const group = pp.locator('.modal section.set-section', { hasText: 'Project PMs' });
    await group.waitFor();
    await group.scrollIntoViewIfNeeded();
    await sleep(200);
    await pp.locator('.modal').screenshot({ path: path.join(SHOTS, 'ppm-settings-phone.png') });
    await pp.keyboard.press('Escape');
    await pp.locator('.modal').waitFor({ state: 'detached' });
  } finally {
    await closeContext(ph);
  }
  await mockApi('PUT', '/api/settings', { pm: { projectPms: false, projectPmProjects: [] } });
});

test('no page errors in any browser page', async () => {
  assert.deepEqual(pageErrors, []);
});
