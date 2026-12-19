'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Secret box end-to-end test (part of npm run e2e). Everything is real except the PM, which this test plays: it opens a box and
// waits with the PM's own token, as the secret_box tool does. The backend is server/index.js started in this process with a temp
// ANVIL_HOME. The owner's screens are the Electron app (pointed at that backend) and the web app at phone width (390x844) through the
// gateway (server/web.js) behind the nginx stand-in, the same chain guest.test.js uses. The test then looks for the pasted key
// everywhere it could have gone: the screen, the replies, the logs, the data folder and the Electron profile.
// Run: cd /opt/anvil && xvfb-run -a -s '-screen 0 1600x1000x24' node --test --test-concurrency=1 test/e2e/secretbox.test.js
// Screenshots go to /tmp/anvil-e2e/secretbox-*.png.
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
const TOKEN = 'secretbox-e2e-' + crypto.randomBytes(16).toString('hex');
const WEB_TOKEN = crypto.randomBytes(32).toString('hex');
const PROXY_SECRET = crypto.randomBytes(32).toString('hex');
const OWNER = 'owner@example.test';

let savedLocalFile;
let scratch, home, userData, secretDir, tmuxSock, backend, backendPort, gw, gwPort = 0, standin, tlsDir, browser, app, page;
const backendLog = [];
const gwLog = [];
const pageErrors = [];
const openContexts = new Set();
// What the tests share, in order: the markers written into each key, and the answers the PM's waits gave.
const w = { markers: [], answers: {} };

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
const shot = (pg, name) => pg.screenshot({ path: path.join(SHOTS, name), animations: 'disabled' });
const pageUrl = () => `${standin.origin}/anvil/app/renderer/`;
const backendUrl = () => `http://127.0.0.1:${backendPort}`;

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
// The PM's side: the calls the secret_box tool makes, with the PM's own token.
const pmOpen = (body) => api('POST', '/api/pm/secret', body, backend.ctx.pmToken);
const pmWait = (id) => api('GET', `/api/pm/secret/${id}/wait`, undefined, backend.ctx.pmToken);

// A fake private key: a PEM with six base64 lines, one of them carrying the marker, so every run has a string nothing else has.
function pemText(marker) {
  const body = Array.from({ length: 6 }, () => crypto.randomBytes(48).toString('base64'));
  body[2] = marker + body[2].slice(0, 24);
  return ['-----BEGIN ' + 'PRIVATE KEY-----', ...body, '-----END ' + 'PRIVATE KEY-----'].join('\n') + '\n';
}
// The count the box shows under the text: lines and characters, the way the page counts them.
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const countText = (text) => {
  const trimmed = text.replace(/\s+$/, '');
  return `${plural(trimmed === '' ? 0 : trimmed.split(/\r\n|\r|\n/).length, 'line', 'lines')} · ${plural(Array.from(text).length, 'character', 'characters')}`;
};
const fp = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 8);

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

// Makes a self-signed certificate for 127.0.0.1 in a temp folder, with openssl. Returns the key and cert.
function makeCert() {
  tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-secretbox-tls-'));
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
    const deny = (line) => socket.end(`HTTP/1.1 ${line}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    if (req.headers.authorization !== BASIC) return deny('401 Unauthorized');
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

// the owner's web page in its own browser context at the given size: Basic auth for the stand-in, the test CA trusted.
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
  const pg = await ctx.newPage();
  pg.on('pageerror', (e) => pageErrors.push(`web: ${e.message}`));
  await pg.goto(pageUrl(), { waitUntil: 'load' });
  await pg.locator('#tab-pm').waitFor({ state: 'attached' });
  return { ctx, page: pg };
}

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-secretbox-e2e-'));
  home = path.join(scratch, 'home');
  userData = path.join(scratch, 'userdata');
  tmuxSock = path.join(scratch, 'tmux.sock');
  // The key files go in a fresh folder under the home folder (removed in after()): the secret box writes only under /root, /home and /etc.
  secretDir = fs.mkdtempSync(path.join(os.homedir(), 'anvil-secretbox-e2e-'));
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
  await page.locator('#tab-pm').waitFor({ state: 'attached' });

  // The web app through the gateway, as a phone would reach it.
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
  if (secretDir) fs.rmSync(secretDir, { recursive: true, force: true });
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  if (tlsDir) fs.rmSync(tlsDir, { recursive: true, force: true });
});

// ---- the tests ------------------------------------------------------------------------------------

test('the Electron app shows the box the PM opens; a pasted key never shows; Save writes it, and the PM gets only the fingerprint', async () => {
  const marker = 'E2EMARK-' + crypto.randomBytes(10).toString('hex');
  w.markers.push(marker);
  const key = pemText(marker);
  const file = path.join(secretDir, 'app-key.pem');
  const opened = await pmOpen({ path: file, label: 'E2E origin private key', mode: '600' });
  assert.equal(opened.status, 200, opened.text);
  const waiting = pmWait(opened.body.id);

  const card = page.locator('.secret-card');
  await until(async () => (await card.count()) === 1, 'the box card shows in the Electron app');
  assert.match(await card.locator('.secret-label').innerText(), /E2E origin private key/);
  assert.equal(await card.locator('.secret-path code').innerText(), file, 'the card names the file');
  await shot(page, 'secretbox-electron-open.png');

  // the owner pastes the key. The box keeps the text, the counts show, and the text itself is not on the screen.
  const ta = page.locator('.secret-text');
  await ta.click();
  await page.keyboard.insertText(key);
  assert.equal(await ta.inputValue(), key, 'the box holds what was pasted');
  assert.equal(await page.locator('.secret-count').innerText(), countText(key));
  assert.equal(await ta.evaluate((el) => getComputedStyle(el).color), 'rgba(0, 0, 0, 0)', 'the text is transparent');
  assert.equal(await ta.evaluate((el) => getComputedStyle(el).caretColor) !== 'rgba(0, 0, 0, 0)', true, 'the caret still shows');
  assert.equal((await page.evaluate(() => document.body.innerText)).includes(marker), false, 'the key is not in the page text');
  assert.equal(await ta.evaluate((el) => el.spellcheck), false, 'no spell check on the box');
  await shot(page, 'secretbox-electron-typed.png');

  await page.locator('.secret-save').click();
  await until(async () => (await card.count()) === 0, 'the card goes after the save');
  await until(async () => (await page.locator('#toasts').innerText()).includes(`Saved to ${file} (${key.length} bytes, fp ${fp(key)})`), 'the toast names the file, the size and the fingerprint');

  // The PM's wait gets the bytes and the fingerprint, never the text.
  const answer = await waiting;
  w.answers.electron = answer.body;
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, { ok: true, path: file, bytes: Buffer.byteLength(key), fingerprint: fp(key), backup: null });
  assert.equal(fs.readFileSync(file, 'utf8'), key, 'the file holds the key, byte for byte');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the file is mode 600');
  assert.equal(await page.locator('.secret-text').count(), 0, 'no paste box is left on the screen');
});

test('a box still open comes back after the app reloads (it is in the snapshot), and Cancel closes it for the PM', async () => {
  const file = path.join(secretDir, 'cancel-me.key');
  const opened = await pmOpen({ path: file, label: 'E2E cancel me' });
  assert.equal(opened.status, 200, opened.text);
  const waiting = pmWait(opened.body.id);
  await page.reload({ waitUntil: 'load' });
  await page.locator('#tab-pm').waitFor({ state: 'attached' });
  const card = page.locator('.secret-card');
  await until(async () => (await card.count()) === 1, 'the open box is back after the reload');
  assert.match(await card.locator('.secret-label').innerText(), /E2E cancel me/);
  await page.locator('.secret-text').click();
  await page.keyboard.insertText('typed then cancelled');
  await page.locator('.secret-cancel').click();
  await until(async () => (await card.count()) === 0, 'the card goes after Cancel');
  const answer = await waiting;
  assert.deepEqual(answer.body, { ok: false, reason: 'cancelled' });
  assert.equal(fs.existsSync(file), false, 'nothing was written');
  assert.equal(await page.locator('.secret-text').count(), 0);
});

test('on a phone (390 px) the box fits the screen; saving there writes the file and closes the box in the Electron app too', async () => {
  const marker = 'E2EMARK-' + crypto.randomBytes(10).toString('hex');
  w.markers.push(marker);
  const key = pemText(marker);
  const file = path.join(secretDir, 'phone.key');
  const opened = await pmOpen({ path: file, label: 'E2E phone key' });
  assert.equal(opened.status, 200, opened.text);
  const waiting = pmWait(opened.body.id);

  const phone = await openWeb(PHONE, true);
  const pg = phone.page;
  await pg.locator('#tab-pm').click();
  const pc = pg.locator('.secret-card');
  await pc.waitFor({ state: 'visible' });
  const r = await pc.boundingBox();
  assert.ok(r.x >= 0 && r.x + r.width <= PHONE.width + 0.5, `the card fits the 390 px screen (x ${r.x}, width ${r.width})`);
  const sideways = await pg.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(sideways <= 0, `no sideways scroll on the phone (${sideways}px)`);

  // The Electron app got the same box.
  await until(async () => (await page.locator('.secret-card').count()) === 1, 'the Electron app shows the phone\'s box too');

  await pg.locator('.secret-text').click();
  await pg.keyboard.insertText(key);
  assert.equal(await pg.locator('.secret-text').evaluate((el) => getComputedStyle(el).color), 'rgba(0, 0, 0, 0)');
  assert.equal((await pg.evaluate(() => document.body.innerText)).includes(marker), false, 'the key is not on the phone screen');
  await shot(pg, 'secretbox-phone-typed.png');

  await pg.locator('.secret-save').click();
  await until(async () => (await pc.count()) === 0, 'the phone card goes after the save');
  await until(async () => (await page.locator('.secret-card').count()) === 0, 'the Electron card goes too, from the close message');
  const answer = await waiting;
  w.answers.phone = answer.body;
  assert.deepEqual(answer.body, { ok: true, path: file, bytes: Buffer.byteLength(key), fingerprint: fp(key), backup: null });
  assert.equal(fs.readFileSync(file, 'utf8'), key);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  await shot(pg, 'secretbox-phone-saved.png');
});

test('the key is in its file and nowhere else: not in the data folder, the logs, the replies, the snapshot or the app profile', async () => {
  assert.ok(w.markers.length === 2, 'two keys were made in the tests before this one');
  const snapshot = await api('GET', '/api/state');
  assert.deepEqual(snapshot.body.secretBoxes, [], 'no box is left open');
  for (const marker of w.markers) {
    assert.deepEqual(filesWith(home, marker), [], 'nothing under the data folder holds the key');
    assert.deepEqual(filesWith(userData, marker), [], 'nothing in the Electron profile holds the key');
    assert.equal(backendLog.some((line) => String(line).includes(marker)), false, 'the backend log has no key');
    assert.equal(gwLog.some((line) => line.includes(marker)), false, 'the gateway log has no key');
    assert.equal(JSON.stringify(w.answers).includes(marker), false, 'the PM answers have no key');
    assert.equal(snapshot.text.includes(marker), false, 'the state snapshot has no key');
  }
  // The keys are in their own files, and only there.
  const files = fs.readdirSync(secretDir).sort();
  assert.deepEqual(files, ['app-key.pem', 'phone.key'], 'the two keys are in their files');
  for (const marker of w.markers) assert.equal(filesWith(secretDir, marker).length, 1, 'the key is in exactly one file');
  for (const c of openContexts) await c.close().catch(() => {});
  openContexts.clear();
});
