'use strict';
// The browser chain for the Studio modes test (studio.test.js) and its screenshot script (studio-shots.js), the one
// docs.test.js and web.test.js use:
//   Chromium -> nginx stand-in (https, /anvil/ only, Basic auth, proxy secret) -> the real gateway, server/web.js
//            -> the mock backend (test/e2e/mock-backend.js), on ephemeral ports. Never the live Anvil.
// start({ args }) resolves with { mock, open(label, viewport, { init }), errors, close() }. open() gives a page in its own browser
// context, once the first snapshot has drawn the project list; init is a script the page runs first. args are more Chromium
// flags (the 3D test asks for SwiftShader's WebGL).
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
const { create } = require('./mock-backend');
const { start: startGateway } = require('../../server/web.js');

const USER = 'owner';
const OWNER = 'owner@example.test';

// A throwaway certificate for the stand-in, for 127.0.0.1 only.
function makeCert(dir) {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert,
  ], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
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

// Stands in for nginx: /anvil/ only, Basic auth on every request and upgrade, the /anvil prefix stripped, and the proxy secret
// set (overwriting anything the client sent). Websocket upgrades are piped through as raw sockets.
function startStandIn(tls, basic, secret, getGatewayPort) {
  const realm = { 'WWW-Authenticate': 'Basic realm="Lars"' };
  const sockets = new Set();
  const inner = (raw) => (raw.split('?')[0].startsWith('/anvil/') ? raw.slice('/anvil'.length) : null);

  const server = https.createServer(tls, (req, res) => {
    if (req.headers.authorization !== basic) {
      res.writeHead(401, { ...realm, 'Content-Type': 'text/plain' });
      return res.end('authorization required');
    }
    const target = inner(req.url);
    if (target === null) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('not found');
    }
    const headers = { ...req.headers, host: `127.0.0.1:${getGatewayPort()}`, 'x-anvil-proxy-secret': secret };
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
    if (req.headers.authorization !== basic) return deny('401 Unauthorized', 'WWW-Authenticate: Basic realm="Lars"\r\n');
    const target = inner(req.url);
    if (target === null) return deny('404 Not Found');
    const up = net.connect(getGatewayPort(), '127.0.0.1', () => {
      let out = `${req.method} ${target} HTTP/1.1\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (/^(host|x-anvil-proxy-secret)$/i.test(req.rawHeaders[i])) continue;
        out += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      }
      out += `Host: 127.0.0.1:${getGatewayPort()}\r\nX-Anvil-Proxy-Secret: ${secret}\r\n\r\n`;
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
        origin: `https://127.0.0.1:${port}`,
        close: () => {
          for (const s of sockets) s.destroy();
          server.close();
        },
      });
    });
  });
}

async function start({ args = [] } = {}) {
  const password = crypto.randomBytes(12).toString('hex');
  const basic = 'Basic ' + Buffer.from(`${USER}:${password}`).toString('base64');
  const token = 'studio-e2e-' + crypto.randomBytes(16).toString('hex');
  const webToken = crypto.randomBytes(32).toString('hex');
  const secret = crypto.randomBytes(32).toString('hex');
  const tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-studio-e2e-tls-'));
  // Every JavaScript error in any page, labelled with the page it came from.
  const errors = [];
  const contexts = new Set();
  let gwPort = 0;

  const mock = await create({ token }).listen();
  const standin = await startStandIn(makeCert(tlsDir), basic, secret, () => gwPort);
  // The gateway's proxy origin is the stand-in's own origin, so the browser's Origin header passes the gate.
  const gw = await startGateway({
    webToken,
    proxySecret: secret,
    ownerLogin: OWNER,
    backendUrl: mock.url,
    masterToken: token,
    whois: async (ip) => (ip === '127.0.0.1' ? OWNER : null),
    log: () => {},
    proxy: { host: '127.0.0.1', port: 0, allowFrom: ['127.0.0.1'], origin: standin.origin },
  });
  gwPort = gw.proxyAddress.port;
  const browser = await chromium.launch({
    executablePath: chromePath(),
    headless: true,
    // Software rendering only: no GPU process, and no CUDA or GL device is picked up.
    env: { ...process.env, CUDA_VISIBLE_DEVICES: '', __GLX_VENDOR_LIBRARY_NAME: 'mesa', LIBGL_ALWAYS_SOFTWARE: '1' },
    args: ['--disable-gpu', '--no-sandbox', ...args],
  });

  // One page of the web client in its own browser context, at a viewport size. It waits until the snapshot has arrived.
  async function open(label, viewport, { init } = {}) {
    const ctx = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport,
      httpCredentials: { username: USER, password, origin: standin.origin },
    });
    contexts.add(ctx);
    if (init) await ctx.addInitScript(init);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
    await page.goto(`${standin.origin}/anvil/app/renderer/`, { waitUntil: 'load' });
    await page.locator('#project-list .proj').first().waitFor({ state: 'attached' });
    return { ctx, page };
  }

  async function close() {
    for (const c of contexts) await c.close().catch(() => {});
    await browser.close().catch(() => {});
    await gw.close();
    standin.close();
    await mock.close();
    fs.rmSync(tlsDir, { recursive: true, force: true });
  }

  return { mock, open, errors, close };
}

module.exports = { start };
