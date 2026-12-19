'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Key copy end-to-end test (part of npm run e2e). The PM hands the owner a key with secret_copy, and the owner copies it from the card: in the
// Electron app (the desktop path), in a desktop browser and on a phone browser. Everything is real except the PM, which this test
// plays: it hands a key over with the PM's own token, as the secret_copy tool does. The backend is server/index.js started in this
// process with a temp ANVIL_HOME and a temp secrets folder (ANVIL_SECRETS_DIR). The web app is served through the gateway
// (server/web.js) behind the nginx stand-in, the same chain secretbox.test.js uses. The clipboard is read in Chromium and in Electron,
// and the test then looks for each key everywhere it could have gone: the page, its storage and console, the replies, the logs,
// the data folder and the Electron profile.
// Run: cd /opt/anvil && xvfb-run -a -s '-screen 0 1600x1000x24' node --test --test-concurrency=1 test/e2e/secretcopy.test.js
// Screenshots go to /tmp/anvil-e2e/secretcopy-*.png.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { chromium, _electron } = require('playwright');
const { start: startBackend } = require('../../server/index.js');
const { start: startGateway } = require('../../server/web.js');

const ROOT = path.resolve(__dirname, '..', '..');
const SHOTS = '/tmp/anvil-e2e';
const FAKE_CLAUDE = path.join(ROOT, 'test', 'fake-claude.js');
const PHONE = { width: 390, height: 844 };
const DESK = { width: 1280, height: 900 };
const USER = 'owner';
const PASSWORD = crypto.randomBytes(12).toString('hex');
const BASIC = 'Basic ' + Buffer.from(`${USER}:${PASSWORD}`).toString('base64');
const TOKEN = 'secretcopy-e2e-' + crypto.randomBytes(16).toString('hex');
const WEB_TOKEN = crypto.randomBytes(32).toString('hex');
const PROXY_SECRET = crypto.randomBytes(32).toString('hex');
const OWNER = 'owner@example.test';

let savedLocalFile;
let scratch, home, userData, keysDir, tmuxSock, backend, backendPort, gw, gwPort = 0, standin, tlsDir, browser, app, page;
const backendLog = [];
const gwLog = [];
const pageErrors = [];
const pageLines = []; // what the pages wrote to the console: checked for the keys at the end
const openContexts = new Set();
// The keys the tests hand over, in order: each has its marker, its file, its label, its grant id and what the copy should carry.
const keys = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Poll until fn() is truthy (fn may be async); fail with a message after the timeout.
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
const backendUrl = () => `http://127.0.0.1:${backendPort}`;
const pageUrl = () => `${standin.origin}/anvil/app/renderer/`;

// A JSON request to the backend with the given token (the owner's, or the PM's own). Returns { status, body }.
async function api(method, p, body, token = TOKEN) {
  const headers = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(backendUrl() + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, text };
}

// A fake private key: a PEM with six base64 lines, one of them carrying the marker, so every run has a string nothing else has.
function pemText(marker) {
  const body = Array.from({ length: 6 }, () => crypto.randomBytes(48).toString('base64'));
  body[2] = marker + body[2].slice(0, 24);
  return ['-----BEGIN ' + 'PRIVATE KEY-----', ...body, '-----END ' + 'PRIVATE KEY-----'].join('\n') + '\n';
}
const fp = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 8);
// What the card copies: the file's text with its one trailing line break removed (the reveal does the same).
const valueOf = (text) => text.replace(/\n$/, '');

// Every file under a folder that contains the needle. Walks the folders itself, so nothing is skipped.
function filesWith(dir, needle) {
  const hits = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && fs.readFileSync(full).includes(needle)) hits.push(full);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return hits;
}

// The PM's side: writes a key file in the secrets folder, then hands it over with secret_copy, using the PM's own token.
// Returns the key record the tests use.
async function handOver(name, label) {
  const marker = 'E2EMARK-' + crypto.randomBytes(10).toString('hex');
  const text = pemText(marker);
  const file = path.join(keysDir, name);
  fs.writeFileSync(file, text, { mode: 0o600 });
  const r = await api('POST', '/api/pm/secret_copy', { path: file, label }, backend.ctx.pmToken);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.fingerprint, fp(text), 'the PM is told the fingerprint of the file');
  assert.equal(r.text.includes(marker), false, 'the PM answer has no key');
  const key = { marker, file, label, text, value: valueOf(text), id: r.body.id, fingerprint: r.body.fingerprint };
  keys.push(key);
  return key;
}

// Makes a self-signed certificate for 127.0.0.1 in a temp folder, with openssl. Returns the key and cert.
function makeCert() {
  tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-secretcopy-tls-'));
  const key = path.join(tlsDir, 'key.pem');
  const cert = path.join(tlsDir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert,
  ], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

// The Chromium this repo's Playwright was asked to use. Falls back to the system Chrome, then to Playwright's own build.
function chromePath() {
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');
  const old = path.join(cache, 'chromium-1234', 'chrome-linux64', 'chrome');
  if (fs.existsSync(old)) return old;
  if (fs.existsSync('/usr/bin/google-chrome')) return '/usr/bin/google-chrome';
  return undefined;
}

// Stands in for nginx on example.com: /anvil/ only, Basic auth on every request and upgrade, the /anvil prefix stripped,
// and the proxy secret set. Websocket upgrades are piped through as raw sockets.
function startStandIn(tls, getGatewayPort) {
  const realm = { 'WWW-Authenticate': 'Basic realm="Lars"' };
  const sockets = new Set();
  const inner = (raw) => (raw.split('?')[0].startsWith('/anvil/') ? raw.slice('/anvil'.length) : null);
  const server = https.createServer(tls, (req, res) => {
    if (req.headers.authorization !== BASIC) {
      res.writeHead(401, { ...realm, 'Content-Type': 'text/plain' });
      return res.end('authorization required');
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
    // A 401 carries the realm, as nginx's does, so the browser sends the password for the socket too.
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

// the owner's web page in its own browser context at the given size: Basic auth for the stand-in, the test CA trusted, and the
// clipboard allowed for the page (the copy and the check of what was copied both need it).
async function openWeb(viewport, touch) {
  const ctx = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport,
    hasTouch: touch,
    isMobile: touch,
    deviceScaleFactor: touch ? 2 : 1,
    httpCredentials: { username: USER, password: PASSWORD, origin: standin.origin },
  });
  openContexts.add(ctx);
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: standin.origin });
  const pg = await ctx.newPage();
  pg.on('pageerror', (e) => pageErrors.push(`web: ${e.message}`));
  pg.on('console', (m) => pageLines.push(m.text()));
  await pg.goto(pageUrl(), { waitUntil: 'load' });
  await pg.locator('#tab-pm').waitFor({ state: 'attached' });
  // The page shows its "server isn't running" screen until its first snapshot arrives; wait for that to clear first.
  await until(async () => pg.locator('#down').evaluate((el) => el.classList.contains('hidden')), 'the web page is connected', 15000);
  return { ctx, page: pg };
}

// The card for one key on a page, found by its label (the label is on the card, the key never is).
const cardOf = (pg, key) => pg.locator('.copy-card', { hasText: key.label });
const stateOf = (card) => card.getAttribute('data-state');
const copyButton = (card) => card.locator('.copy-btn');
const electronClipboard = () => app.evaluate(({ clipboard }) => clipboard.readText());
const setElectronClipboard = (text) => app.evaluate(({ clipboard }, t) => clipboard.writeText(t), text);
const pageClipboard = (pg) => pg.evaluate(() => navigator.clipboard.readText());
const setPageClipboard = (pg, text) => pg.evaluate((t) => navigator.clipboard.writeText(t), text);

// The key is on none of a page's surfaces: its HTML, its visible text, its storage. Returns nothing; asserts.
async function assertNoKeyOn(pg, key, what) {
  const html = await pg.evaluate(() => document.documentElement.outerHTML);
  assert.equal(html.includes(key.marker), false, `${what}: the key is not in the page HTML`);
  const text = await pg.evaluate(() => document.body.innerText);
  assert.equal(text.includes(key.marker), false, `${what}: the key is not in the page text`);
  const storage = await pg.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
  assert.equal(storage.includes(key.marker), false, `${what}: the key is not in localStorage or sessionStorage`);
}

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-secretcopy-e2e-'));
  home = path.join(scratch, 'home');
  userData = path.join(scratch, 'userdata');
  tmuxSock = path.join(scratch, 'tmux.sock');
  // The keys live in their own folder, which the backend is told about (ANVIL_SECRETS_DIR). It sits beside the data folder, not inside it.
  keysDir = path.join(scratch, 'keys');
  fs.mkdirSync(keysDir, { mode: 0o700 });
  // The first run is done for these tests (no first-run screen over the page): a local file with the setup step done, read by this backend only.
  const localFile = path.join(scratch, "local.json");
  fs.writeFileSync(localFile, JSON.stringify({ settingsDefaults: { setup: { done: true } } }));
  // settings.js reads the local file from this process's environment, so the variable is set here and put back in after().
  savedLocalFile = process.env.ANVIL_LOCAL_FILE;
  process.env.ANVIL_LOCAL_FILE = localFile;
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('ANVIL_') && k !== 'TMUX') env[k] = v;
  backend = await startBackend({
    env: {
      ...env,
      ANVIL_HOME: home,
      ANVIL_LOCAL_FILE: localFile,
      ANVIL_PORT: '0',
      ANVIL_TOKEN: TOKEN,
      ANVIL_TMUX_SOCKET: tmuxSock,
      ANVIL_CLAUDE_BIN: FAKE_CLAUDE,
      ANVIL_WRAPPIT_PROJECTS: path.join(scratch, 'wrappit-projects.json'),
      ANVIL_CLAUDE_PROJECTS: path.join(scratch, 'claude-projects'),
      ANVIL_VOICE: 'off',
      ANVIL_USAGE: 'off',
      ANVIL_DOCS_SEED: 'off',
      ANVIL_MODELS: path.join(scratch, 'no-models'),
      ANVIL_GUEST_PORT: 'off',
      ANVIL_SECRETS_DIR: keysDir,
      ANVIL_TEST: '1',
    },
    log: (m) => backendLog.push(m),
  });
  backendPort = backend.ctx.config.port;

  // the owner's Electron app, pointed at the real backend. The GPU is off so no graphics card is touched.
  app = await _electron.launch({
    executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'),
    args: ['--disable-gpu', '--no-sandbox', path.join(ROOT, 'app/main.js')],
    env: {
      ...process.env, ANVIL_URL: backendUrl(), ANVIL_TOKEN: TOKEN, ANVIL_USER_DATA: userData, ANVIL_DISABLE_GPU: '1',
      CUDA_VISIBLE_DEVICES: '', __GLX_VENDOR_LIBRARY_NAME: 'mesa', LIBGL_ALWAYS_SOFTWARE: '1',
    },
  });
  page = await app.firstWindow();
  page.on('pageerror', (e) => pageErrors.push(`electron: ${e.message}`));
  page.on('console', (m) => pageLines.push(m.text()));
  await page.locator('#tab-pm').waitFor({ state: 'attached' });

  // The web app through the gateway, as a browser would reach it.
  const tls = makeCert();
  standin = await startStandIn(tls, () => gwPort);
  gw = await startGateway({
    webToken: WEB_TOKEN,
    proxySecret: PROXY_SECRET,
    ownerLogin: OWNER,
    backendUrl: backendUrl(),
    masterToken: TOKEN,
    whois: async (ip) => (ip === '127.0.0.1' ? OWNER : null),
    log: (m) => gwLog.push(String(m)),
    proxy: { host: '127.0.0.1', port: 0, allowFrom: ['127.0.0.1'], origin: standin.origin },
  });
  gwPort = gw.proxyAddress.port;
  browser = await chromium.launch({
    executablePath: chromePath(),
    headless: true,
    env: { ...process.env, CUDA_VISIBLE_DEVICES: '', __GLX_VENDOR_LIBRARY_NAME: 'mesa', LIBGL_ALWAYS_SOFTWARE: '1' },
    args: ['--disable-gpu', '--no-sandbox'],
  });
});

after(async () => {
  if (savedLocalFile === undefined) delete process.env.ANVIL_LOCAL_FILE; else process.env.ANVIL_LOCAL_FILE = savedLocalFile;
  for (const c of openContexts) await c.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (gw) await gw.close();
  if (standin) standin.close();
  if (app) await app.close().catch(() => {});
  if (backend) await backend.close();
  spawnSync('tmux', ['-S', tmuxSock, 'kill-server'], { stdio: 'ignore' });
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  if (tlsDir) fs.rmSync(tlsDir, { recursive: true, force: true });
});

// ---- the tests ------------------------------------------------------------------------------------

test('the Electron app shows the key card with its label and fingerprint, and the key is not on the page', async () => {
  const key = await handOver('deploy.pem', 'E2E deploy key');
  await page.locator('#tab-pm').click();
  const card = cardOf(page, key);
  await until(async () => (await card.count()) === 1, 'the key card shows in the Electron app');
  assert.match(await card.locator('.secret-label').innerText(), /E2E deploy key/);
  assert.equal(await card.locator('.copy-fp').innerText(), `fingerprint ${key.fingerprint}`, 'the card names the fingerprint');
  assert.equal(await stateOf(card), 'ready');
  assert.equal(await copyButton(card).innerText(), 'Copy');
  assert.equal((await card.innerText()).includes(key.marker), false, 'the card text has no key');
  await assertNoKeyOn(page, key, 'Electron card');
  await card.screenshot({ path: path.join(SHOTS, 'secretcopy-electron-ready.png'), animations: 'disabled' });
});

test('Copy in the Electron app puts the key on the clipboard and the card says Copied; Copy again copies it once more', async () => {
  const key = keys[0];
  const card = cardOf(page, key);
  await setElectronClipboard('');
  await copyButton(card).click();
  await until(async () => (await stateOf(card)) === 'done', 'the card says Copied');
  assert.equal(await electronClipboard(), key.value, 'the clipboard holds the key, without the line break at its end');
  assert.match(await card.locator('.copy-done').innerText(), /Copied/);
  assert.equal(await copyButton(card).innerText(), 'Copy again');
  await card.screenshot({ path: path.join(SHOTS, 'secretcopy-electron-copied.png'), animations: 'disabled' });
  await assertNoKeyOn(page, key, 'Electron card after the copy');

  await setElectronClipboard('');
  await copyButton(card).click();
  await until(async () => (await electronClipboard()) === key.value, 'Copy again puts the key on the clipboard');
  await until(async () => await copyButton(card).isEnabled(), 'the button is back after Copy again');
  assert.equal(await stateOf(card), 'done');
});

test('a desktop browser copies its own key; the card says Copied there, and the Electron card follows', async () => {
  const key = await handOver('browser.pem', 'E2E browser key');
  const desk = await openWeb(DESK, false);
  const pg = desk.page;
  await pg.locator('#tab-pm').click();
  const card = cardOf(pg, key);
  await card.waitFor({ state: 'visible' });
  assert.equal(await stateOf(card), 'ready');
  assert.equal(await pg.evaluate(() => typeof window.anvil.secretCopy), 'undefined', 'the browser has no desktop copy path');
  await card.screenshot({ path: path.join(SHOTS, 'secretcopy-desktop-ready.png'), animations: 'disabled' });
  await assertNoKeyOn(pg, key, 'desktop browser card');

  await setPageClipboard(pg, '');
  await copyButton(card).click();
  await until(async () => (await stateOf(card)) === 'done', 'the desktop card says Copied');
  assert.equal(await pageClipboard(pg), key.value, 'the browser clipboard holds the key');
  await card.screenshot({ path: path.join(SHOTS, 'secretcopy-desktop-copied.png'), animations: 'disabled' });
  await assertNoKeyOn(pg, key, 'desktop browser card after the copy');

  // The Electron app shows the same card as Copied, from the state message (no value in it).
  const electronCard = cardOf(page, key);
  await until(async () => (await stateOf(electronCard)) === 'done', 'the Electron card follows the browser copy');
  assert.match(await electronCard.locator('.copy-status').innerText(), /Copied/);

  await setPageClipboard(pg, '');
  await copyButton(card).click();
  await until(async () => (await pageClipboard(pg)) === key.value, 'Copy again works in the desktop browser');
  await until(async () => await copyButton(card).isEnabled(), 'the desktop button is back after Copy again');
  await desk.ctx.close();
  openContexts.delete(desk.ctx);
});

test('on a phone (390 px) the card fits and its button is a 40 px tap target; a copy works there too, and Electron follows', async () => {
  const key = await handOver('phone.pem', 'E2E phone key');
  const phone = await openWeb(PHONE, true);
  const pg = phone.page;
  await pg.locator('#tab-pm').click();
  const card = cardOf(pg, key);
  await card.waitFor({ state: 'visible' });
  const box = await card.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= PHONE.width + 0.5, `the card fits the 390 px screen (x ${box.x}, width ${box.width})`);
  const sideways = await pg.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(sideways <= 0, `no sideways scroll on the phone (${sideways}px)`);
  const tap = await copyButton(card).boundingBox();
  assert.ok(tap.height >= 39.5, `the Copy button is a 40 px tap target (height ${tap.height})`);
  await assertNoKeyOn(pg, key, 'phone card');
  await card.screenshot({ path: path.join(SHOTS, 'secretcopy-phone-ready.png'), animations: 'disabled' });

  await setPageClipboard(pg, '');
  await copyButton(card).tap();
  await until(async () => (await stateOf(card)) === 'done', 'the phone card says Copied');
  assert.equal(await pageClipboard(pg), key.value, 'the phone clipboard holds the key');
  await card.screenshot({ path: path.join(SHOTS, 'secretcopy-phone-copied.png'), animations: 'disabled' });
  await assertNoKeyOn(pg, key, 'phone card after the copy');

  const electronCard = cardOf(page, key);
  await until(async () => (await stateOf(electronCard)) === 'done', 'the Electron card follows the phone copy');

  await setPageClipboard(pg, '');
  await copyButton(card).tap();
  await until(async () => (await pageClipboard(pg)) === key.value, 'Copy again works on the phone');
  await phone.ctx.close();
  openContexts.delete(phone.ctx);
});

test('a key file that changed since it was handed over: the card says the file changed, with no button, and nothing is copied', async () => {
  const key = await handOver('changed.pem', 'E2E changed key');
  fs.writeFileSync(key.file, pemText('E2EMARK-replaced-' + crypto.randomBytes(6).toString('hex')), { mode: 0o600 });
  key.replaced = true; // the file no longer holds the key the PM handed over
  await page.locator('#tab-pm').click();
  const card = cardOf(page, key);
  await until(async () => (await card.count()) === 1, 'the changed key card shows');
  await setElectronClipboard('');
  await copyButton(card).click();
  await until(async () => (await stateOf(card)) === 'changed', 'the card says the file changed');
  assert.equal(await card.locator('.copy-status').innerText(), 'The file changed: ask the PM again');
  assert.equal(await copyButton(card).isVisible(), false, 'no button once the file changed');
  assert.equal(await electronClipboard(), '', 'nothing was copied');
  await assertNoKeyOn(page, key, 'changed card');
});

test('the key is in its file and nowhere else: not in the data folder, the logs, the replies, the snapshot, the console or the app profile', async () => {
  assert.equal(keys.length, 4, 'four keys were handed over in the tests before this one');
  const snapshot = await api('GET', '/api/state');
  for (const key of keys) {
    assert.deepEqual(filesWith(home, key.marker), [], `nothing under the data folder holds the key ${key.label}`);
    assert.deepEqual(filesWith(userData, key.marker), [], `nothing in the Electron profile holds the key ${key.label}`);
    assert.equal(backendLog.some((line) => String(line).includes(key.marker)), false, 'the backend log has no key');
    assert.equal(gwLog.some((line) => line.includes(key.marker)), false, 'the gateway log has no key');
    assert.equal(pageLines.some((line) => line.includes(key.marker)), false, 'the page console has no key');
    assert.equal(pageErrors.some((line) => line.includes(key.marker)), false, 'no page error has a key');
    assert.equal(snapshot.text.includes(key.marker), false, 'the state snapshot has no key');
    assert.equal(snapshot.text.includes(key.value), false, 'the state snapshot has no copy of the value');
    assert.equal(filesWith(keysDir, key.marker).length, key.replaced ? 0 : 1, `the key ${key.label} is in its file, once`);
  }
  // The grants are in the snapshot by id (the card's state), with no value.
  assert.ok(snapshot.body.secretCopies && keys.every((k) => k.id in snapshot.body.secretCopies), 'every grant is in the snapshot');
  for (const c of openContexts) await c.close().catch(() => {});
  openContexts.clear();
});
