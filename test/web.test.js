'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Web gateway tests: the two listeners (TCP behind nginx, unix socket behind tailscale serve), their gates,
// the static allowlist, the page injection, the /api relay, the raw file route (Range and ?token=), the websocket
// relay, the config checks, and the guest route (/g/, on the proxy listener only, against a fake guest server).
// Runs a fake backend and the real gateway in-process, with a temp folder for the unix sockets.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { WebSocket, WebSocketServer } = require('ws');
const { start, loadConfig, streamVerdict, outsideOn } = require('../server/web.js');

const REPO = path.resolve(__dirname, '..');
const OWNER = 'owner@example.test';
const STRANGER = 'stranger@example.test';
const PROXY_ORIGIN = 'https://site.example.test';
const TS_ORIGIN = 'https://device.example.test:11460';
const WEB_TOKEN = crypto.randomBytes(32).toString('hex');
const PROXY_SECRET = crypto.randomBytes(32).toString('hex');
const MASTER = `master-${crypto.randomBytes(16).toString('hex')}`;
const BASIC = `Basic ${Buffer.from('owner:not-a-real-password').toString('base64')}`;
const PROXY_GOOD = { 'X-Anvil-Proxy-Secret': PROXY_SECRET, Authorization: BASIC };
const TS_GOOD = { 'Tailscale-User-Login': OWNER, 'X-Forwarded-For': '100.64.1.2' };
const API_GOOD = { 'X-Anvil-Token': WEB_TOKEN };

const S = {}; // state shared by the tests, in order
// IP -> login, used by the injected whois. Tests change it for a while and put it back.
const WHO = new Map([
  ['127.0.0.1', OWNER],
  ['100.64.1.2', OWNER],
  ['100.64.7.7', STRANGER],
]);
const whois = async (ip) => WHO.get(ip) || null;

// Free TCP port on 127.0.0.1 (closed again right away).
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// Fake backend: records every HTTP and websocket request it gets, answers with JSON, and echoes websocket messages.
function startBackend() {
  S.seen = { http: [], ws: [], closes: [] };
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      S.seen.http.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: req.url }));
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  srv.on('upgrade', (req, socket, head) => {
    S.seen.ws.push({ url: req.url, headers: req.headers });
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data, binary) => ws.send(data, { binary }));
      ws.on('close', (code) => S.seen.closes.push(code));
    });
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      S.backend = srv;
      S.backendPort = srv.address().port;
      resolve();
    });
  });
}

// Config for the real gateway. Tests override single fields.
function config(extra = {}) {
  return {
    webToken: WEB_TOKEN,
    proxySecret: PROXY_SECRET,
    ownerLogin: OWNER,
    backendUrl: `http://127.0.0.1:${S.backendPort}`,
    masterToken: MASTER,
    repoDir: REPO,
    whois,
    log: (line) => S.logs.push(line),
    proxy: { host: '127.0.0.1', port: 0, allowFrom: ['127.0.0.1'], origin: PROXY_ORIGIN },
    tailscale: { socket: path.join(S.dir, 'ts.sock'), origin: TS_ORIGIN },
    ...extra,
  };
}

// One HTTP request to a listener. target is { port } for the TCP listener or { socketPath } for the unix one.
// Resolves { status, headers, body }.
function request(target, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ ...target, host: '127.0.0.1', method, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// The TCP (proxy) target and the unix socket (tailscale) target of the main gateway.
const proxyAt = () => ({ port: S.proxyPort });
const tsAt = () => ({ socketPath: S.tsSock });

// Opens a websocket to a gateway. Resolves { open: true, ws } or { open: false, status } when it was refused.
function wsOpen(url, opts = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, opts);
    ws.on('open', () => resolve({ open: true, ws }));
    ws.on('unexpected-response', (req, res) => {
      res.resume();
      resolve({ open: false, status: res.statusCode });
    });
    ws.on('error', (err) => resolve({ open: false, error: err.message }));
  });
}

// Resolves with the next message { data, binary } of an open websocket.
function nextMessage(ws) {
  return new Promise((resolve) => ws.once('message', (data, binary) => resolve({ data, binary })));
}

// Resolves with the close { code, reason } of a websocket.
function nextClose(ws) {
  return new Promise((resolve) => ws.once('close', (code, reason) => resolve({ code, reason: String(reason) })));
}

// The websocket URL for a listener's path. The unix socket uses the ws+unix form.
function wsUrl(target, p, query = '') {
  if (target.socketPath) return `ws+unix:${target.socketPath}:${p}${query ? `?${query}` : ''}`;
  return `ws://127.0.0.1:${target.port}${p}${query ? `?${query}` : ''}`;
}

// Starts one more gateway for a single test. The gateway is closed in after().
async function startExtra(extra) {
  const handle = await start(config(extra));
  S.extra.push(handle);
  return handle;
}

before(async () => {
  S.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-web-test-'));
  S.logs = [];
  S.extra = [];
  await startBackend();
  const main = await start(config(process.platform === 'win32' ? { tailscale: null } : {}));
  S.main = main;
  S.proxyPort = main.proxyAddress.port;
  S.tsSock = main.tailscalePath;
});

after(async () => {
  for (const h of S.extra) await h.close();
  if (S.main) await S.main.close();
  if (S.backend) {
    S.backend.closeAllConnections();
    await new Promise((resolve) => S.backend.close(() => resolve()));
  }
  fs.rmSync(S.dir, { recursive: true, force: true });
});

test('loadConfig fills the defaults and reads the master token file', () => {
  const masterFile = path.join(S.dir, 'client-token');
  fs.writeFileSync(masterFile, `${MASTER}\n`);
  const file = path.join(S.dir, 'web.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      webToken: WEB_TOKEN,
      proxySecret: PROXY_SECRET,
      ownerLogin: OWNER,
      masterTokenFile: masterFile,
      proxy: { host: '10.20.30.40', port: 11462, allowFrom: ['10.20.30.41'] },
      tailscale: { socket: '/run/anvil-web/ts.sock' },
    }),
  );
  const cfg = loadConfig({ ANVIL_WEB_CONFIG: file });
  assert.equal(cfg.masterToken, MASTER);
  assert.equal(cfg.backendUrl, 'http://127.0.0.1:11460');
  // No site address is assumed: without one set, the origins stay null and the gates refuse.
  assert.equal(cfg.proxy.origin, null);
  assert.equal(cfg.tailscale.origin, null);
  const set = loadConfig({ ANVIL_WEB_CONFIG: file, ANVIL_PROXY_ORIGIN: PROXY_ORIGIN, ANVIL_TAILSCALE_ORIGIN: TS_ORIGIN });
  assert.equal(set.proxy.origin, PROXY_ORIGIN);
  assert.equal(set.tailscale.origin, TS_ORIGIN);
});

test('loadConfig ignores test-only settings written into the config file', () => {
  const masterFile = path.join(S.dir, 'client-token-2');
  fs.writeFileSync(masterFile, `${MASTER}\n`);
  const file = path.join(S.dir, 'web-hooks.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      webToken: WEB_TOKEN,
      proxySecret: PROXY_SECRET,
      ownerLogin: OWNER,
      masterToken: 'from-the-file-itself',
      masterTokenFile: masterFile,
      repoDir: '/tmp',
      pingMs: 5,
      tailscale: { socket: path.join(S.dir, 'hooks.sock') },
    }),
  );
  const cfg = loadConfig({ ANVIL_WEB_CONFIG: file });
  assert.equal(cfg.masterToken, MASTER);
  assert.equal(cfg.repoDir, undefined);
  assert.equal(cfg.pingMs, undefined);
});

test('loadConfig and start refuse unsafe configs', async () => {
  const bad = [
    { proxy: { host: '0.0.0.0', port: 0, allowFrom: [] } },
    { proxy: { host: '::', port: 0, allowFrom: [] } },
    { proxy: { host: '', port: 0, allowFrom: [] } },
    { proxy: { host: '127.0.0.1 127.0.0.2', port: 0, allowFrom: [] } },
    { webToken: 'short' },
    { proxySecret: 'short' },
    { masterToken: '' },
    { proxy: null, tailscale: null },
  ];
  for (const extra of bad) {
    await assert.rejects(start(config(extra)), 'start should refuse ' + JSON.stringify(Object.keys(extra)));
  }
  // The same checks for the config file.
  const file = path.join(S.dir, 'bad.json');
  fs.writeFileSync(file, JSON.stringify({ webToken: WEB_TOKEN, proxySecret: PROXY_SECRET, ownerLogin: OWNER, masterTokenFile: file, proxy: { host: '0.0.0.0', port: 11462, allowFrom: [] } }));
  assert.throws(() => loadConfig({ ANVIL_WEB_CONFIG: file }), /proxy\.host/);
  fs.writeFileSync(file, JSON.stringify({ webToken: 'x'.repeat(40), proxySecret: 'short', ownerLogin: OWNER, masterTokenFile: file, tailscale: { socket: '/tmp/x' } }));
  assert.throws(() => loadConfig({ ANVIL_WEB_CONFIG: file }), /proxySecret/);
});

test('proxy gate denies a missing or wrong secret, a missing Basic login, and a wrong owner', async () => {
  const noSecret = await request(proxyAt(), 'GET', '/', { headers: { Authorization: BASIC } });
  assert.equal(noSecret.status, 403);
  assert.equal(noSecret.body, 'forbidden');
  const wrongSecret = await request(proxyAt(), 'GET', '/', { headers: { 'X-Anvil-Proxy-Secret': 'x'.repeat(64), Authorization: BASIC } });
  assert.equal(wrongSecret.status, 403);
  const noBasic = await request(proxyAt(), 'GET', '/', { headers: { 'X-Anvil-Proxy-Secret': PROXY_SECRET } });
  assert.equal(noBasic.status, 403);
  const bearer = await request(proxyAt(), 'GET', '/', { headers: { 'X-Anvil-Proxy-Secret': PROXY_SECRET, Authorization: 'Bearer x' } });
  assert.equal(bearer.status, 403);

  WHO.set('127.0.0.1', STRANGER);
  try {
    const mismatch = await request(proxyAt(), 'GET', '/', { headers: PROXY_GOOD });
    assert.equal(mismatch.status, 403);
  } finally {
    WHO.set('127.0.0.1', OWNER);
  }
});

test('proxy gate refuses everything when no site address is set (ANVIL_PROXY_ORIGIN)', async () => {
  const none = await startExtra({ proxy: { host: '127.0.0.1', port: 0, allowFrom: ['127.0.0.1'], origin: null }, tailscale: null });
  const res = await request({ port: none.proxyAddress.port }, 'GET', '/', { headers: PROXY_GOOD });
  assert.equal(res.status, 403);
  assert.ok(S.logs.some((l) => l.includes('denied proxy no-proxy-origin GET /')));
});

test('proxy gate denies a source address that is not allowed', async () => {
  const other = await startExtra({ proxy: { host: '127.0.0.1', port: 0, allowFrom: ['10.9.9.9'], origin: PROXY_ORIGIN }, tailscale: null });
  const res = await request({ port: other.proxyAddress.port }, 'GET', '/', { headers: PROXY_GOOD });
  assert.equal(res.status, 403);
  assert.ok(S.logs.some((l) => l.includes('denied proxy source GET /')));
});

test('tailscale gate denies a missing or wrong login, Funnel traffic, and a wrong owner', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const noLogin = await request(tsAt(), 'GET', '/', { headers: { 'X-Forwarded-For': '100.64.1.2' } });
  assert.equal(noLogin.status, 403);
  const wrongLogin = await request(tsAt(), 'GET', '/', { headers: { 'Tailscale-User-Login': STRANGER, 'X-Forwarded-For': '100.64.1.2' } });
  assert.equal(wrongLogin.status, 403);
  const funnel = await request(tsAt(), 'GET', '/', { headers: { ...TS_GOOD, 'Tailscale-Funnel-Request': 'true' } });
  assert.equal(funnel.status, 403);
  const noForwarded = await request(tsAt(), 'GET', '/', { headers: { 'Tailscale-User-Login': OWNER } });
  assert.equal(noForwarded.status, 403);
  const mismatch = await request(tsAt(), 'GET', '/', { headers: { 'Tailscale-User-Login': OWNER, 'X-Forwarded-For': '100.64.7.7' } });
  assert.equal(mismatch.status, 403);
});

test('both listeners let the owner in, and GET / redirects with a relative Location', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const viaProxy = await request(proxyAt(), 'GET', '/', { headers: PROXY_GOOD });
  assert.equal(viaProxy.status, 302);
  assert.equal(viaProxy.headers.location, 'app/renderer/');
  const viaTs = await request(tsAt(), 'GET', '/', { headers: TS_GOOD });
  assert.equal(viaTs.status, 302);
  assert.equal(viaTs.headers.location, 'app/renderer/');
});

test('index.html gets the web token meta and the rewritten CSP for its own listener', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const onProxy = await request(proxyAt(), 'GET', '/app/renderer/', { headers: PROXY_GOOD });
  assert.equal(onProxy.status, 200);
  assert.match(onProxy.headers['content-type'], /^text\/html/);
  const meta = /<meta name="anvil-web" content="([^"]*)">/.exec(onProxy.body);
  assert.ok(meta, 'meta tag is there');
  const json = JSON.parse(meta[1].replace(/&quot;/g, '"'));
  assert.equal(json.token, WEB_TOKEN);
  assert.ok(onProxy.body.includes("connect-src 'self' wss://site.example.test"));
  assert.ok(!onProxy.body.includes('connect-src ws://127.0.0.1:*'));

  const onTs = await request(tsAt(), 'GET', '/app/renderer/index.html', { headers: TS_GOOD });
  assert.equal(onTs.status, 200);
  assert.ok(onTs.body.includes("connect-src 'self' wss://device.example.test:11460"));
});

test('iterations.html gets the web token meta like index.html, and an Iteration Viewer picture takes the web token in its query', async () => {
  const page = await request(proxyAt(), 'GET', '/app/renderer/iterations.html', { headers: PROXY_GOOD });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html/);
  assert.equal(page.headers['cache-control'], 'no-store', 'the page is never stored');
  const meta = /<meta name="anvil-web" content="([^"]*)">/.exec(page.body);
  assert.ok(meta, 'meta tag is there');
  assert.equal(JSON.parse(meta[1].replace(/&quot;/g, '"')).token, WEB_TOKEN);
  assert.ok(page.body.includes("connect-src 'self' wss://site.example.test"));
  assert.ok(!page.body.includes('connect-src ws://127.0.0.1:*'));

  // The picture is a raw route: the web token in ?token= is checked by the gateway, and the backend gets the master token and
  // a query with no token in it.
  const pic = await request(proxyAt(), 'GET', `/api/iterations/canyon/image?file=after1.png&v=1-2&token=${WEB_TOKEN}`, { headers: PROXY_GOOD });
  assert.equal(pic.status, 200);
  const seen = S.seen.http[S.seen.http.length - 1];
  assert.equal(seen.url, '/api/iterations/canyon/image?file=after1.png&v=1-2');
  assert.equal(seen.headers.authorization, `Bearer ${MASTER}`);
  const wrong = await request(proxyAt(), 'GET', '/api/iterations/canyon/image?file=after1.png&token=not-the-token', { headers: PROXY_GOOD });
  assert.equal(wrong.status, 401, 'a wrong web token is refused at the gateway');
  // Not a raw route for POST: it needs the web token in the header, as every other /api call does.
  const post = await request(proxyAt(), 'POST', `/api/iterations/canyon/remove?token=${WEB_TOKEN}`, { headers: PROXY_GOOD, body: '{}' });
  assert.ok(post.status === 401 || post.status === 403, 'the query token is only for the raw routes: a POST with it alone is refused');
});

test('allowlisted static files are served and everything else is a 404', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const util = await request(proxyAt(), 'GET', '/app/renderer/util.js', { headers: PROXY_GOOD });
  assert.equal(util.status, 200);
  assert.match(util.headers['content-type'], /^text\/javascript/);
  assert.equal(util.body, fs.readFileSync(path.join(REPO, 'app/renderer/util.js'), 'utf8'));

  const css = await request(tsAt(), 'GET', '/app/renderer/app.css', { headers: TS_GOOD });
  assert.equal(css.status, 200);
  assert.match(css.headers['content-type'], /^text\/css/);

  const icon = await request(tsAt(), 'GET', '/app/icon.png', { headers: TS_GOOD });
  assert.equal(icon.status, 200);
  assert.equal(icon.headers['content-type'], 'image/png');

  for (const p of ['/node_modules/@xterm/xterm/css/xterm.css', '/node_modules/@xterm/xterm/lib/xterm.js', '/node_modules/@xterm/addon-fit/lib/addon-fit.js']) {
    const r = await request(proxyAt(), 'GET', p, { headers: PROXY_GOOD });
    assert.equal(r.status, 200, p);
  }

  const denied = [
    '/app/main.js',
    '/app/preload.js',
    '/app/tools/',
    '/server/index.js',
    '/test/core.test.js',
    '/package.json',
    '/SPEC.md',
    '/node_modules/ws/package.json',
    '/node_modules/@xterm/xterm/package.json',
    '/app/renderer/.hidden',
    '/app/renderer/../../package.json',
    '/app/renderer/..%2f..%2fpackage.json',
    '/app/renderer/%2e%2e/%2e%2e/package.json',
    '/app/renderer/%2E%2E%5C..%5Cpackage.json',
    '/app/renderer/%5C..%5Cserver%5Cindex.js',
    '/app/renderer/%252e%252e/package.json',
    '/app/renderer/%E0%A4%A',
    '/hook',
    '/api/../hook',
    '/api/%2e%2e/hook',
  ];
  for (const p of denied) {
    const r = await request(proxyAt(), 'GET', p, { headers: PROXY_GOOD });
    assert.equal(r.status, 404, p);
  }
  // The renderer folder is read-only: a POST to a static file is a 404 too.
  const post = await request(proxyAt(), 'POST', '/app/renderer/util.js', { headers: { ...PROXY_GOOD, Origin: PROXY_ORIGIN } });
  assert.equal(post.status, 404);
  // A /hook reached through /api with the right token is still refused by the route rule.
  const hookViaApi = await request(proxyAt(), 'POST', '/api/../hook', { headers: { ...PROXY_GOOD, ...API_GOOD, Origin: PROXY_ORIGIN } });
  assert.equal(hookViaApi.status, 404);
  assert.ok(!S.seen.http.some((r) => r.url === '/hook'), 'the backend never saw /hook');
});

test('/api needs the web token, and a good call reaches the backend with only the master token', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const none = await request(proxyAt(), 'GET', '/api/state', { headers: PROXY_GOOD });
  assert.equal(none.status, 401);
  assert.deepEqual(JSON.parse(none.body), { error: 'unauthorized' });
  const wrong = await request(tsAt(), 'GET', '/api/state', { headers: { ...TS_GOOD, 'X-Anvil-Token': 'nope' } });
  assert.equal(wrong.status, 401);

  const ok = await request(proxyAt(), 'GET', '/api/projects?x=1', { headers: { ...PROXY_GOOD, ...API_GOOD } });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).ok, true);
  const seen = S.seen.http.find((r) => r.url === '/api/projects?x=1');
  assert.ok(seen, 'backend got the request with the query');
  assert.equal(seen.method, 'GET');
  assert.equal(seen.headers.authorization, `Bearer ${MASTER}`);
  for (const h of ['x-anvil-token', 'x-anvil-proxy-secret', 'tailscale-user-login', 'x-forwarded-for', 'origin', 'tailscale-funnel-request']) {
    assert.equal(seen.headers[h], undefined, `backend must not see ${h}`);
  }
  assert.ok(!String(seen.headers.authorization).includes('Basic'));
});

test('/api relays a JSON body with its Content-Type, and refuses bodies over 1 MB', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const body = JSON.stringify({ project: 'demo', text: 'hi' });
  const res = await request(tsAt(), 'POST', '/api/projects/todos', {
    headers: { ...TS_GOOD, ...API_GOOD, Origin: TS_ORIGIN, 'Content-Type': 'application/json' },
    body,
  });
  assert.equal(res.status, 200);
  const seen = S.seen.http.find((r) => r.url === '/api/projects/todos');
  assert.equal(seen.method, 'POST');
  assert.equal(seen.headers['content-type'], 'application/json');
  assert.equal(seen.body, body);

  const big = Buffer.alloc(2 * 1024 * 1024, 97);
  const sentBefore = S.seen.http.length;
  const tooBig = await request(proxyAt(), 'POST', '/api/projects/todos', {
    headers: { ...PROXY_GOOD, ...API_GOOD, Origin: PROXY_ORIGIN, 'Content-Type': 'application/json' },
    body: big,
  }).then((r) => r.status, (e) => e.code);
  // The gateway may answer 413 or drop the connection while the client is still sending.
  assert.ok(tooBig === 413 || tooBig === 'ECONNRESET' || tooBig === 'EPIPE', `got ${tooBig}`);
  assert.equal(S.seen.http.length, sentBefore, 'the backend did not get the big body');
});

test('/api/pm/images may carry up to 8 MB; every other /api body still stops at 1 MB', async () => {
  const pic = Buffer.alloc(2 * 1024 * 1024, 97);
  const up = await request(proxyAt(), 'POST', '/api/pm/images?x=1', {
    headers: { ...PROXY_GOOD, ...API_GOOD, Origin: PROXY_ORIGIN, 'Content-Type': 'application/json' },
    body: pic,
  });
  assert.equal(up.status, 200);
  const seen = S.seen.http.find((r) => r.url === '/api/pm/images?x=1');
  assert.ok(seen, 'backend got the 2 MB upload');
  assert.equal(seen.body.length, pic.length);

  const sentBefore = S.seen.http.length;
  // 9 MB is over the image limit; the gateway answers 413 or drops the connection while the client is still sending.
  const tooBig = await request(proxyAt(), 'POST', '/api/pm/images', {
    headers: { ...PROXY_GOOD, ...API_GOOD, Origin: PROXY_ORIGIN, 'Content-Type': 'application/json' },
    body: Buffer.alloc(9 * 1024 * 1024, 97),
  }).then((r) => r.status, (e) => e.code);
  assert.ok(tooBig === 413 || tooBig === 'ECONNRESET' || tooBig === 'EPIPE', `got ${tooBig}`);

  // The same 2 MB on any other route is over the 1 MB limit.
  const elsewhere = await request(proxyAt(), 'POST', '/api/pm/send', {
    headers: { ...PROXY_GOOD, ...API_GOOD, Origin: PROXY_ORIGIN, 'Content-Type': 'application/json' },
    body: pic,
  }).then((r) => r.status, (e) => e.code);
  assert.ok(elsewhere === 413 || elsewhere === 'ECONNRESET' || elsewhere === 'EPIPE', `got ${elsewhere}`);
  assert.ok(!S.seen.http.slice(sentBefore).some((r) => r.url === '/api/pm/send' || r.url === '/api/pm/images'), 'the refused bodies did not reach the backend');
});

test('/api answers 502 when the backend is down', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const dead = await freePort();
  const sock = path.join(S.dir, 'dead.sock');
  await startExtra({ backendUrl: `http://127.0.0.1:${dead}`, proxy: null, tailscale: { socket: sock, origin: TS_ORIGIN } });
  const res = await request({ socketPath: sock }, 'GET', '/api/state', { headers: { ...TS_GOOD, ...API_GOOD } });
  assert.equal(res.status, 502);
  assert.deepEqual(JSON.parse(res.body), { error: 'backend unreachable' });
});

test('POST and other unsafe methods need the right Origin', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const headers = { ...PROXY_GOOD, ...API_GOOD, 'Content-Type': 'application/json' };
  const missing = await request(proxyAt(), 'POST', '/api/state', { headers, body: '{}' });
  assert.equal(missing.status, 403);
  const wrong = await request(proxyAt(), 'POST', '/api/state', { headers: { ...headers, Origin: 'https://evil.example' }, body: '{}' });
  assert.equal(wrong.status, 403);
  const right = await request(proxyAt(), 'POST', '/api/state', { headers: { ...headers, Origin: PROXY_ORIGIN }, body: '{}' });
  assert.equal(right.status, 200);

  const tsMissing = await request(tsAt(), 'PUT', '/api/settings', { headers: { ...TS_GOOD, ...API_GOOD, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(tsMissing.status, 403);
  const tsRight = await request(tsAt(), 'PUT', '/api/settings', {
    headers: { ...TS_GOOD, ...API_GOOD, Origin: TS_ORIGIN, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(tsRight.status, 200);
});

test('a GET from another site is refused, and the same site is let in', async () => {
  const cross = await request(proxyAt(), 'GET', '/app/renderer/util.js', { headers: { ...PROXY_GOOD, 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(cross.status, 403);
  const same = await request(proxyAt(), 'GET', '/app/renderer/util.js', { headers: { ...PROXY_GOOD, 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(same.status, 200);
});

test('every response carries no-store and the other security headers', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const replies = [
    await request(proxyAt(), 'GET', '/', { headers: PROXY_GOOD }),
    await request(tsAt(), 'GET', '/app/renderer/', { headers: TS_GOOD }),
    await request(tsAt(), 'GET', '/api/state', { headers: TS_GOOD }),
    await request(proxyAt(), 'GET', '/hook', { headers: PROXY_GOOD }),
    await request(proxyAt(), 'GET', '/', { headers: { 'X-Anvil-Proxy-Secret': 'bad' } }),
  ];
  for (const r of replies) {
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['referrer-policy'], 'no-referrer');
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.equal(r.headers['content-security-policy'], "frame-ancestors 'none'");
  }
});

test('the logs name the gate and the path, and never a token, a secret or a query string', async () => {
  const marker = 'QUERYMARKER123';
  await request(proxyAt(), 'GET', `/api/state?token=${marker}`, { headers: { 'X-Anvil-Proxy-Secret': 'bad' } });
  assert.ok(S.logs.some((l) => l.startsWith('[anvil-web] denied proxy secret GET /api/state')));
  for (const line of S.logs) {
    for (const secret of [WEB_TOKEN, PROXY_SECRET, MASTER, marker]) {
      assert.ok(!line.includes(secret), 'a log line leaked a secret');
    }
  }
});

test('websocket: a wrong token, a wrong origin, or a missing secret is refused', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const noSecret = await wsOpen(wsUrl(proxyAt(), '/ws', `token=${WEB_TOKEN}`), { headers: { Authorization: BASIC, Origin: PROXY_ORIGIN } });
  assert.equal(noSecret.status, 403);
  const wrongOrigin = await wsOpen(wsUrl(proxyAt(), '/ws', `token=${WEB_TOKEN}`), { headers: { ...PROXY_GOOD, Origin: 'https://evil.example' } });
  assert.equal(wrongOrigin.status, 403);
  const noOrigin = await wsOpen(wsUrl(tsAt(), '/ws', `token=${WEB_TOKEN}`), { headers: TS_GOOD });
  assert.equal(noOrigin.status, 403);
  const wrongToken = await wsOpen(wsUrl(proxyAt(), '/ws', 'token=nope'), { headers: { ...PROXY_GOOD, Origin: PROXY_ORIGIN } });
  assert.equal(wrongToken.status, 401);
  const noToken = await wsOpen(wsUrl(tsAt(), '/term/abc'), { headers: { ...TS_GOOD, Origin: TS_ORIGIN } });
  assert.equal(noToken.status, 401);
  const badRoute = await wsOpen(wsUrl(tsAt(), '/hook', `token=${WEB_TOKEN}`), { headers: { ...TS_GOOD, Origin: TS_ORIGIN } });
  assert.equal(badRoute.status, 404);
});

test('websocket: a good connection relays text and binary both ways and the backend sees the master token', async () => {
  const opened = await wsOpen(wsUrl(proxyAt(), '/term/abc.1', `token=${WEB_TOKEN}&cols=80`), {
    headers: { ...PROXY_GOOD, Origin: PROXY_ORIGIN },
  });
  assert.equal(opened.open, true, 'the socket opened');
  const { ws } = opened;

  const text = nextMessage(ws);
  ws.send('hello');
  const echoedText = await text;
  assert.equal(echoedText.binary, false);
  assert.equal(echoedText.data.toString(), 'hello');

  const bin = nextMessage(ws);
  ws.send(Buffer.from([0, 1, 2, 255]), { binary: true });
  const echoedBin = await bin;
  assert.equal(echoedBin.binary, true);
  assert.deepEqual([...echoedBin.data], [0, 1, 2, 255]);

  const up = S.seen.ws.find((r) => r.url.startsWith('/term/abc.1'));
  assert.ok(up, 'backend got the upgrade');
  assert.ok(up.url.includes(`token=${MASTER}`), 'backend got the master token');
  assert.ok(!up.url.includes(WEB_TOKEN), 'the web token did not reach the backend');
  assert.ok(up.url.includes('cols=80'), 'the rest of the query is kept');
  assert.equal(up.headers.authorization, undefined);
  assert.equal(up.headers['x-anvil-proxy-secret'], undefined);

  const closed = nextClose(ws);
  ws.close(4001, 'bye');
  assert.equal((await closed).code, 4001);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(S.seen.closes.includes(4001), 'the backend saw the close code');
});

test('websocket over the tailscale socket relays too', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const opened = await wsOpen(wsUrl(tsAt(), '/ws', `token=${WEB_TOKEN}`), { headers: { ...TS_GOOD, Origin: TS_ORIGIN } });
  assert.equal(opened.open, true);
  const { ws } = opened;
  const msg = nextMessage(ws);
  ws.send('ping-ts');
  assert.equal((await msg).data.toString(), 'ping-ts');
  const closed = nextClose(ws);
  ws.close(1000);
  await closed;
});

test('websocket: a failed backend closes the browser socket with 1011', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const dead = await freePort();
  const sock = path.join(S.dir, 'dead-ws.sock');
  await startExtra({ backendUrl: `http://127.0.0.1:${dead}`, proxy: null, tailscale: { socket: sock, origin: TS_ORIGIN } });
  const opened = await wsOpen(wsUrl({ socketPath: sock }, '/ws', `token=${WEB_TOKEN}`), { headers: { ...TS_GOOD, Origin: TS_ORIGIN } });
  assert.equal(opened.open, true);
  assert.equal((await nextClose(opened.ws)).code, 1011);
  // The refused connection is logged with its error code, and the URL (with the master token in it) is not.
  assert.ok(S.logs.some((l) => /^\[anvil-web\] upstream failed \/ws #\d+ .*ECONNREFUSED/.test(l)), 'the upstream error is logged');
  await waitFor(() => S.logs.some((l) => /^\[anvil-web\] ws close \/ws #\d+ by=backend code=1006 /.test(l)));
  assert.ok(!S.logs.some((l) => l.includes(MASTER)), 'no log line has the master token');
});

test('websocket: a silent browser is dropped after two ping rounds, and a live one is kept', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const sock = path.join(S.dir, 'ping.sock');
  await startExtra({ pingMs: 100, proxy: null, tailscale: { socket: sock, origin: TS_ORIGIN } });
  const target = { socketPath: sock };
  const silent = await wsOpen(wsUrl(target, '/ws', `token=${WEB_TOKEN}`), { headers: { ...TS_GOOD, Origin: TS_ORIGIN }, autoPong: false });
  assert.equal(silent.open, true);
  const droppedAt = Date.now();
  const closed = await nextClose(silent.ws);
  assert.ok(Date.now() - droppedAt < 2000, 'dropped within a couple of seconds');
  assert.equal(closed.code, 1006);
  // The drop is logged as a ping miss on each round, then a ping timeout, and the close says the ping dropped it.
  assert.ok(S.logs.some((l) => /^\[anvil-web\] ws ping-miss \/ws #\d+ missed=1 queued=0$/.test(l)), 'the first miss is logged');
  assert.ok(S.logs.some((l) => /^\[anvil-web\] ws ping-timeout \/ws #\d+$/.test(l)), 'the timeout is logged');
  // The server's close event comes a moment after the client's, so the close line is waited for.
  await waitFor(() => S.logs.some((l) => /^\[anvil-web\] ws close \/ws #\d+ by=ping code=1006 reason= dur=\d+\.\d queued=\d+ dropped=0$/.test(l)));

  const alive = await wsOpen(wsUrl(target, '/ws', `token=${WEB_TOKEN}`), { headers: { ...TS_GOOD, Origin: TS_ORIGIN } });
  assert.equal(alive.open, true);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(alive.ws.readyState, WebSocket.OPEN, 'still open after several ping rounds');
  alive.ws.close(1000);
});

test('the unix socket is owner-only (0600)', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, () => {
  const mode = fs.statSync(S.tsSock).mode & 0o777;
  assert.equal(mode, 0o600);
});

// Fake backend for the raw route: a 1000-byte file that answers Range like the real backend, and needs the master token.
// Its requests are kept in S.rawSeen. It is closed with the other extra gateways in after().
const RAW_BODY = Buffer.from(Array.from({ length: 1000 }, (_, i) => 97 + (i % 26)));
const RAW_PATH = '/api/pm/files/file-0123456789ab/raw';
async function startRawBackend() {
  S.rawSeen = [];
  const srv = http.createServer((req, res) => {
    S.rawSeen.push({ method: req.method, url: req.url, headers: req.headers });
    if (req.headers.authorization !== `Bearer ${MASTER}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unauthorized' }));
    }
    const common = { 'Accept-Ranges': 'bytes', ETag: '"copy-1"', 'Content-Type': 'audio/mpeg', 'X-Content-Type-Options': 'nosniff' };
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    if (!m) {
      res.writeHead(200, { ...common, 'Content-Length': RAW_BODY.length });
      return res.end(req.method === 'HEAD' ? undefined : RAW_BODY);
    }
    const start = Number(m[1]);
    if (start >= RAW_BODY.length) {
      const text = JSON.stringify({ error: 'range not satisfiable' });
      res.writeHead(416, { 'Content-Type': 'application/json', 'Content-Range': `bytes */${RAW_BODY.length}`, 'Content-Length': Buffer.byteLength(text) });
      return res.end(text);
    }
    const end = m[2] === '' ? RAW_BODY.length - 1 : Math.min(Number(m[2]), RAW_BODY.length - 1);
    res.writeHead(206, { ...common, 'Content-Range': `bytes ${start}-${end}/${RAW_BODY.length}`, 'Content-Length': end - start + 1 });
    res.end(RAW_BODY.subarray(start, end + 1));
  });
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  S.extra.push({
    close: () =>
      new Promise((resolve) => {
        srv.closeAllConnections();
        srv.close(() => resolve());
      }),
  });
  return srv.address().port;
}

test('raw route: a Range comes back 206 through the gateway, with the file headers, and the backend gets the master token only', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const port = await startRawBackend();
  const sock = path.join(S.dir, 'raw.sock');
  await startExtra({ backendUrl: `http://127.0.0.1:${port}`, proxy: null, tailscale: { socket: sock, origin: TS_ORIGIN } });
  const ok = await request({ socketPath: sock }, 'GET', `${RAW_PATH}?token=${WEB_TOKEN}`, { headers: { ...TS_GOOD, Range: 'bytes=10-19', 'If-Range': '"copy-1"' } });
  assert.equal(ok.status, 206);
  assert.equal(ok.headers.etag, '"copy-1"', 'the browser gets the ETag, so it can go on later');
  assert.equal(ok.headers['content-range'], 'bytes 10-19/1000');
  assert.equal(ok.headers['content-length'], '10');
  assert.equal(ok.headers['accept-ranges'], 'bytes');
  assert.equal(ok.headers['content-type'], 'audio/mpeg');
  assert.equal(ok.headers['x-content-type-options'], 'nosniff');
  assert.equal(ok.body, RAW_BODY.subarray(10, 20).toString('utf8'));

  const seen = S.rawSeen.find((r) => r.method === 'GET' && r.headers.range === 'bytes=10-19');
  assert.ok(seen, 'the backend got the Range header');
  assert.equal(seen.headers['if-range'], '"copy-1"', 'and the If-Range header');
  assert.equal(seen.url, RAW_PATH, 'the query, and so the web token, is not sent on');
  assert.equal(seen.headers.authorization, `Bearer ${MASTER}`);
});

test('raw route: a wrong, missing or header-only web token is 401, and the backend is never asked', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const port = await startRawBackend();
  const sock = path.join(S.dir, 'raw-auth.sock');
  await startExtra({ backendUrl: `http://127.0.0.1:${port}`, proxy: null, tailscale: { socket: sock, origin: TS_ORIGIN } });
  const before = S.rawSeen.length;
  const wrong = await request({ socketPath: sock }, 'GET', `${RAW_PATH}?token=nope`, { headers: TS_GOOD });
  assert.equal(wrong.status, 401);
  assert.deepEqual(JSON.parse(wrong.body), { error: 'unauthorized' });
  const missing = await request({ socketPath: sock }, 'GET', RAW_PATH, { headers: TS_GOOD });
  assert.equal(missing.status, 401);
  const header = await request({ socketPath: sock }, 'GET', RAW_PATH, { headers: { ...TS_GOOD, ...API_GOOD } });
  assert.equal(header.status, 401, 'the raw route reads the token from the query only');
  assert.equal(S.rawSeen.length, before, 'nothing reached the backend');

  // The other /api paths still take the header only, even with the token in the query.
  const state = await request({ socketPath: sock }, 'GET', `/api/state?token=${WEB_TOKEN}`, { headers: TS_GOOD });
  assert.equal(state.status, 401);
});

test('raw route: a range past the end is 416 with bytes */size, and HEAD gives the headers with no body', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const port = await startRawBackend();
  const sock = path.join(S.dir, 'raw-416.sock');
  await startExtra({ backendUrl: `http://127.0.0.1:${port}`, proxy: null, tailscale: { socket: sock, origin: TS_ORIGIN } });
  const far = await request({ socketPath: sock }, 'GET', `${RAW_PATH}?token=${WEB_TOKEN}`, { headers: { ...TS_GOOD, Range: 'bytes=5000-' } });
  assert.equal(far.status, 416);
  assert.equal(far.headers['content-range'], 'bytes */1000');
  assert.equal(far.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(far.body), { error: 'range not satisfiable' });

  const head = await request({ socketPath: sock }, 'HEAD', `${RAW_PATH}?token=${WEB_TOKEN}`, { headers: TS_GOOD });
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], '1000');
  assert.equal(head.body, '');
});

test('/api: a doc picture (JSON, up to 28 MB) and a doc video (the raw file, up to 51 MB) go through; the video keeps its type and bytes', async () => {
  const headers = { ...PROXY_GOOD, ...API_GOOD, Origin: PROXY_ORIGIN };
  // 9 MB of JSON is past the 1 MB default, and is fine for a doc picture upload.
  const json = JSON.stringify({ type: 'image/gif', data: 'A'.repeat(9 * 1024 * 1024) });
  const pic = await request(proxyAt(), 'POST', '/api/docs/doc-111111111111/assets', { headers: { ...headers, 'Content-Type': 'application/json' }, body: json });
  assert.equal(pic.status, 200);
  const seenPic = S.seen.http.find((r) => r.url === '/api/docs/doc-111111111111/assets');
  assert.equal(seenPic.body.length, json.length, 'the backend got the whole picture');

  // A 2 MB video, as its raw bytes: the backend gets the same bytes and the video's Content-Type.
  const video = Buffer.alloc(2 * 1024 * 1024, 97);
  const vid = await request(proxyAt(), 'POST', '/api/docs/doc-111111111111/video', { headers: { ...headers, 'Content-Type': 'video/mp4' }, body: video });
  assert.equal(vid.status, 200);
  const seenVid = S.seen.http.find((r) => r.url === '/api/docs/doc-111111111111/video');
  assert.equal(seenVid.headers['content-type'], 'video/mp4');
  assert.equal(seenVid.body.length, video.length);

  // 52 MB is over the video limit: the gateway refuses it (or drops the connection while it is still being sent).
  const sentBefore = S.seen.http.length;
  const tooBig = await request(proxyAt(), 'POST', '/api/docs/doc-111111111111/video', {
    headers: { ...headers, 'Content-Type': 'video/mp4' },
    body: Buffer.alloc(52 * 1024 * 1024, 97),
  }).then((r) => r.status, (e) => e.code);
  assert.ok(tooBig === 413 || tooBig === 'ECONNRESET' || tooBig === 'EPIPE', `got ${tooBig}`);
  assert.ok(!S.seen.http.slice(sentBefore).some((r) => r.url === '/api/docs/doc-111111111111/video'), 'the refused video did not reach the backend');
});

test('raw route: a doc picture or video, and a folder file with its name in the query, stream through the gateway with the token from ?token= only', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const port = await startRawBackend();
  const sock = path.join(S.dir, 'raw-docs.sock');
  await startExtra({ backendUrl: `http://127.0.0.1:${port}`, proxy: null, tailscale: { socket: sock, origin: TS_ORIGIN } });
  const folder = '/api/docs/doc-111111111111/folders/f-12345678/raw';
  const ranged = await request({ socketPath: sock }, 'GET', `${folder}?name=sub%2Fclip.mp4&token=${WEB_TOKEN}`, { headers: { ...TS_GOOD, Range: 'bytes=10-19' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers['content-range'], 'bytes 10-19/1000');
  assert.equal(ranged.headers['accept-ranges'], 'bytes');
  const seen = S.rawSeen.find((r) => r.url.startsWith(folder) && r.headers.range === 'bytes=10-19');
  assert.ok(seen, 'the backend got the Range');
  assert.equal(seen.url, `${folder}?name=sub%2Fclip.mp4`, 'the name goes on, the token does not');
  assert.equal(seen.headers.authorization, `Bearer ${MASTER}`);

  const asset = '/api/docs/doc-111111111111/assets/asset-222222222222/raw';
  const head = await request({ socketPath: sock }, 'HEAD', `${asset}?token=${WEB_TOKEN}`, { headers: TS_GOOD });
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], '1000');
  assert.equal(head.body, '');
  const seenAsset = S.rawSeen.find((r) => r.url.startsWith(asset));
  assert.equal(seenAsset.url, asset, 'no query is left when only the token was sent');

  const header = await request({ socketPath: sock }, 'GET', asset, { headers: { ...TS_GOOD, ...API_GOOD } });
  assert.equal(header.status, 401, 'the raw routes read the token from the query only');
  const wrong = await request({ socketPath: sock }, 'GET', `${folder}?name=a.png&token=nope`, { headers: TS_GOOD });
  assert.equal(wrong.status, 401);
});

// ---- The guest route (/g/) on the proxy listener ----
// The guest server (server/guest.js) runs on the PC. A fake one stands in for it here: it records every request in
// S.guestSeen and answers 200 JSON. /g/api/hang never answers, for the timeout and browser-gone tests. Set-Cookie,
// X-Powered-By and Cross-Origin-Resource-Policy are on every answer, so the response allowlist can be checked.
const GUEST_ORIGIN = 'https://guest.example.test';
const GUEST_BEARER = `Bearer ${crypto.randomBytes(24).toString('base64url')}`;
// The guest gate needs the proxy secret and nothing else: no Basic login, no owner.
const GUEST_GOOD = { 'X-Anvil-Proxy-Secret': PROXY_SECRET };
// The request headers the guest server may get, as Node writes them (lower case). Host and Connection are added by the client libraries.
const GUEST_UP_HEADERS = ['host', 'connection', 'authorization', 'content-type', 'content-length', 'accept', 'user-agent', 'x-real-ip'];

// Starts the fake guest server once, and records its port in S.guestUpstreamPort.
async function startGuestUpstream() {
  if (S.guestUpstreamPort) return;
  S.guestSeen = [];
  S.guestHangAborted = false;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      S.guestSeen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      if (req.url.startsWith('/g/api/hang')) {
        res.on('close', () => {
          if (!res.writableFinished) S.guestHangAborted = true;
        });
        return;
      }
      const text = JSON.stringify({ ok: true, url: req.url });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(text),
        'Set-Cookie': 'sid=from-the-guest-server',
        'X-Powered-By': 'Express',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cache-Control': 'no-store',
      });
      res.end(text);
    });
  });
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  S.guestUpstreamPort = srv.address().port;
  S.extra.push({
    close: () =>
      new Promise((resolve) => {
        srv.closeAllConnections();
        srv.close(() => resolve());
      }),
  });
}

// A gateway with the guest route on, pointed at the fake guest server. It has a proxy listener only, unless extra says otherwise.
async function startGuest(extra = {}) {
  await startGuestUpstream();
  return startExtra({ guest: { port: S.guestUpstreamPort, origin: GUEST_ORIGIN }, tailscale: null, ...extra });
}

// The proxy port of one shared guest-enabled gateway, started on first use.
async function guestPort() {
  if (!S.guestProxyPort) S.guestProxyPort = (await startGuest()).proxyAddress.port;
  return S.guestProxyPort;
}

// Waits until check() is true, for up to two seconds.
async function waitFor(check) {
  const until = Date.now() + 2000;
  while (!check() && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  assert.ok(check(), 'the condition came true in time');
}

test('guest config: the port and origin are filled in, and the checks refuse a bad guest block', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, () => {
  const masterFile = path.join(S.dir, 'client-token-guest');
  fs.writeFileSync(masterFile, `${MASTER}\n`);
  const base = {
    webToken: WEB_TOKEN,
    proxySecret: PROXY_SECRET,
    ownerLogin: OWNER,
    masterTokenFile: masterFile,
    proxy: { host: '127.0.0.1', port: 0, allowFrom: ['127.0.0.1'] },
  };
  const file = path.join(S.dir, 'web-guest.json');
  const load = (guest, extra = {}) => {
    fs.writeFileSync(file, JSON.stringify({ ...base, ...extra, guest }));
    return loadConfig({ ANVIL_WEB_CONFIG: file });
  };
  assert.equal(load(undefined).guest, undefined, 'no guest key means no guest route');
  assert.deepEqual(load({ origin: 'https://guest.example.test/' }).guest, { port: 11461, origin: 'https://guest.example.test' });
  assert.equal(load({ origin: GUEST_ORIGIN, port: 11470 }).guest.port, 11470);
  // Only with a proxy listener.
  assert.throws(() => load({ origin: GUEST_ORIGIN }, { proxy: null, tailscale: { socket: '/run/x.sock' } }), /guest needs the proxy listener/);
  assert.throws(() => load({}), /guest\.origin is missing/);
  assert.throws(() => load({ origin: '' }), /guest\.origin is missing/);
  assert.throws(() => load({ origin: 'not a web address' }), /guest\.origin must be a web address/);
  for (const port of [0, 65536, 1.5, '11461']) {
    assert.throws(() => load({ origin: GUEST_ORIGIN, port }), /guest\.port must be a port number/, `port ${port}`);
  }
  // start() refuses it too, with no listener opened.
  return assert.rejects(start(config({ proxy: null, guest: { origin: GUEST_ORIGIN } })), /guest needs the proxy listener/);
});

test('guest route: with no guest config, /g is a 404 even with the proxy secret and the owner login', async () => {
  for (const p of ['/g', '/g/', '/g/guest.js', '/g/api/docs']) {
    const r = await request(proxyAt(), 'GET', p, { headers: PROXY_GOOD });
    assert.equal(r.status, 404, p);
  }
  const api = await request(proxyAt(), 'GET', '/g/api/docs', { headers: { ...PROXY_GOOD, ...API_GOOD } });
  assert.equal(api.status, 404);
});

test('guest route: the tailscale listener never serves /g, even to the owner', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const sock = path.join(S.dir, 'guest-ts.sock');
  const g = await startGuest({ tailscale: { socket: sock, origin: TS_ORIGIN } });
  const before = S.guestSeen.length;
  const page = await request({ socketPath: sock }, 'GET', '/g/', { headers: TS_GOOD });
  assert.equal(page.status, 404);
  const api = await request({ socketPath: sock }, 'GET', '/g/api/docs', { headers: { ...TS_GOOD, ...API_GOOD } });
  assert.equal(api.status, 404);
  assert.equal(S.guestSeen.length, before, 'the guest server never saw them');
  // The proxy listener of the same gateway still serves the guest page.
  const ok = await request({ port: g.proxyAddress.port }, 'GET', '/g/', { headers: GUEST_GOOD });
  assert.equal(ok.status, 200);
});

test('guest gate: the source address must be allowed, and the proxy secret must match', async () => {
  const other = await startGuest({ proxy: { host: '127.0.0.1', port: 0, allowFrom: ['10.9.9.9'], origin: PROXY_ORIGIN } });
  const wrongSource = await request({ port: other.proxyAddress.port }, 'GET', '/g/', { headers: GUEST_GOOD });
  assert.equal(wrongSource.status, 403);
  assert.ok(S.logs.some((l) => l.includes('denied proxy guest source GET /g/')));

  const port = await guestPort();
  const noSecret = await request({ port }, 'GET', '/g/', { headers: {} });
  assert.equal(noSecret.status, 403);
  assert.equal(noSecret.body, 'forbidden');
  const wrongSecret = await request({ port }, 'GET', '/g/', { headers: { 'X-Anvil-Proxy-Secret': 'x'.repeat(64) } });
  assert.equal(wrongSecret.status, 403);
  const basicOnly = await request({ port }, 'GET', '/g/', { headers: { Authorization: BASIC } });
  assert.equal(basicOnly.status, 403, 'the owner login does not stand in for the proxy secret');
});

test('guest gate: no Basic login and no owner is needed, so a request with only the proxy secret reaches the guest server', async () => {
  const port = await guestPort();
  // Even when the owner is not the whois login of the source, the guest request goes through.
  WHO.set('127.0.0.1', STRANGER);
  try {
    const r = await request({ port }, 'GET', '/g/api/docs?x=1', { headers: GUEST_GOOD });
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).url, '/g/api/docs?x=1');
  } finally {
    WHO.set('127.0.0.1', OWNER);
  }
  assert.ok(S.guestSeen.some((s) => s.url === '/g/api/docs?x=1'));
});

test('guest gate: an Origin header must be the guest site exactly', async () => {
  const port = await guestPort();
  const withOrigin = (origin) => ({ ...GUEST_GOOD, Origin: origin });
  assert.equal((await request({ port }, 'GET', '/g/', { headers: withOrigin('https://evil.example') })).status, 403);
  assert.equal((await request({ port }, 'GET', '/g/', { headers: withOrigin(`${GUEST_ORIGIN}/`) })).status, 403, 'a trailing slash is not the same origin');
  assert.equal((await request({ port }, 'GET', '/g/', { headers: withOrigin('http://guest.example.test') })).status, 403);
  assert.equal((await request({ port }, 'GET', '/g/', { headers: withOrigin(GUEST_ORIGIN) })).status, 200);
  assert.equal((await request({ port }, 'GET', '/g/', { headers: GUEST_GOOD })).status, 200, 'no Origin is fine');
});

test('guest pages: GET and HEAD for /g/, /g/guest.js and /g/guest.css reach the guest server', async () => {
  const port = await guestPort();
  for (const p of ['/g/', '/g/guest.js', '/g/guest.css']) {
    const r = await request({ port }, 'GET', p, { headers: GUEST_GOOD });
    assert.equal(r.status, 200, p);
    assert.ok(S.guestSeen.some((s) => s.method === 'GET' && s.url === p), p);
  }
  const head = await request({ port }, 'HEAD', '/g/', { headers: GUEST_GOOD });
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  assert.ok(S.guestSeen.some((s) => s.method === 'HEAD' && s.url === '/g/'));
});

test('guest API: GET, DELETE and POST under /g/api/ are relayed, with the query and the POST body kept', async () => {
  const port = await guestPort();
  const get = await request({ port }, 'GET', '/g/api/docs/abc?since=10&x=%20', { headers: GUEST_GOOD });
  assert.equal(get.status, 200);
  assert.ok(S.guestSeen.some((s) => s.method === 'GET' && s.url === '/g/api/docs/abc?since=10&x=%20'));
  const del = await request({ port }, 'DELETE', '/g/api/notes/n-1', { headers: GUEST_GOOD });
  assert.equal(del.status, 200);
  assert.ok(S.guestSeen.some((s) => s.method === 'DELETE' && s.url === '/g/api/notes/n-1'));
  const post = await request({ port }, 'POST', '/g/api/notes', {
    headers: { ...GUEST_GOOD, 'Content-Type': 'application/json' },
    body: '{"t":"hi"}',
  });
  assert.equal(post.status, 200);
  const seen = S.guestSeen.find((s) => s.method === 'POST' && s.url === '/g/api/notes');
  assert.equal(seen.body.toString('utf8'), '{"t":"hi"}');
  assert.equal(seen.headers['content-type'], 'application/json');
  // The longest allowed path (200 characters) and the longest allowed query (300 characters after the ?) both pass.
  const longPath = await request({ port }, 'GET', `/g/api/${'a'.repeat(200)}`, { headers: GUEST_GOOD });
  assert.equal(longPath.status, 200);
  const longQuery = await request({ port }, 'GET', `/g/api/docs?${'q'.repeat(300)}`, { headers: GUEST_GOOD });
  assert.equal(longQuery.status, 200);
});

test('guest API: only the allowed methods and paths reach the guest server; everything else is refused', async () => {
  const port = await guestPort();
  const before = S.guestSeen.length;
  const refused = [
    ['PUT', '/g/api/docs'],
    ['PATCH', '/g/api/docs'],
    ['HEAD', '/g/api/docs'],
    ['OPTIONS', '/g/api/docs'],
    ['PUT', '/g/guest.js'],
    ['POST', '/g/'],
    ['DELETE', '/g/guest.css'],
    ['GET', '/g/other'],
    ['GET', '/g'],
    ['GET', '/g/api/'],
    ['GET', '/g/../api/docs'],
    ['GET', '/g/api/../docs'],
    ['GET', '/g/api/./docs'],
    ['GET', '/g/api/..%2fdocs'],
    ['GET', '/g/api/%2e%2e/docs'],
    ['GET', '/g/api/%2E%2E%2Fdocs'],
    ['GET', '/g/%2e%2e/api/docs'],
    ['GET', '/g/api/a%5cb'],
    ['GET', '/g/api/a\\b'],
    ['GET', '/g/api/%252e%252e/docs'],
    ['GET', '/g/api/x%00y'],
    ['GET', `/g/api/${'a'.repeat(201)}`],
    ['GET', `/g/api/docs?${'q'.repeat(301)}`],
  ];
  for (const [method, p] of refused) {
    const r = await request({ port }, method, p, { headers: GUEST_GOOD });
    assert.equal(r.status, 403, `${method} ${p}`);
  }
  const notAllowed = await request({ port }, 'PUT', '/g/api/docs', { headers: GUEST_GOOD });
  assert.deepEqual(JSON.parse(notAllowed.body), { error: 'not allowed' });
  assert.equal(S.guestSeen.length, before, 'the guest server never saw any of them');
});

test('guest API: a path that only starts like /g is not the guest route, and gets the normal gate', async () => {
  const port = await guestPort();
  const before = S.guestSeen.length;
  for (const p of ['/gx', '/gx/api/docs', '/g%2fapi/docs']) {
    const r = await request({ port }, 'GET', p, { headers: GUEST_GOOD });
    assert.equal(r.status, 403, p);
  }
  assert.equal(S.guestSeen.length, before);
});

test('guest listener: other paths still need the full gate, with the owner login and the web token', async () => {
  const port = await guestPort();
  const before = S.guestSeen.length;
  const app = await request({ port }, 'GET', '/app/renderer/', { headers: GUEST_GOOD });
  assert.equal(app.status, 403);
  const api = await request({ port }, 'GET', '/api/docs', { headers: { ...GUEST_GOOD, ...API_GOOD } });
  assert.equal(api.status, 403);
  assert.equal(S.guestSeen.length, before);
  // With the owner's login, the normal routes still work, and they reach the main backend.
  const ok = await request({ port }, 'GET', '/api/projects', { headers: { ...PROXY_GOOD, ...API_GOOD } });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).url, '/api/projects');
});

test('guest relay: the guest server gets only the allowed headers, and the secrets and the forwarding headers stay here', async () => {
  const port = await guestPort();
  const before = S.guestSeen.length;
  const r = await request({ port }, 'GET', '/g/api/docs?x=1', {
    headers: {
      ...GUEST_GOOD,
      Cookie: 'sid=abc',
      'X-Anvil-Token': WEB_TOKEN,
      'X-Forwarded-For': '1.2.3.4',
      'X-Forwarded-Host': 'evil.example',
      Forwarded: 'for=9.9.9.9',
      'CF-Connecting-IP': '5.6.7.8',
      'CF-Ray': 'abc123',
      'X-Anvil-Client': 'pm-app',
      'X-Anvil-Client-Ip': '5.6.7.8',
      'Tailscale-User-Login': OWNER,
      Origin: GUEST_ORIGIN,
      Authorization: BASIC,
      'X-Real-IP': 'garbage',
      'User-Agent': 'TestAgent/1.0',
      Accept: 'application/json',
      'X-Something-Else': 'x',
    },
  });
  assert.equal(r.status, 200);
  const seen = S.guestSeen.slice(before).find((s) => s.url === '/g/api/docs?x=1');
  assert.ok(seen, 'the guest server got the request with its query');
  for (const name of Object.keys(seen.headers)) {
    assert.ok(GUEST_UP_HEADERS.includes(name), `unexpected header ${name}`);
  }
  for (const h of ['cookie', 'x-anvil-token', 'x-anvil-proxy-secret', 'x-forwarded-for', 'x-forwarded-host', 'forwarded', 'cf-connecting-ip', 'cf-ray', 'x-anvil-client', 'x-anvil-client-ip', 'tailscale-user-login', 'origin', 'x-something-else', 'x-real-ip', 'authorization']) {
    assert.equal(seen.headers[h], undefined, h);
  }
  assert.equal(seen.headers.host, `127.0.0.1:${S.guestUpstreamPort}`, 'the Host is the guest server\'s own');
  assert.equal(seen.headers['user-agent'], 'TestAgent/1.0');
  assert.equal(seen.headers.accept, 'application/json');
  const dump = JSON.stringify(seen.headers);
  for (const secret of [WEB_TOKEN, MASTER, PROXY_SECRET, BASIC.slice(6)]) {
    assert.ok(!dump.includes(secret), 'a secret went up to the guest server');
  }
});

test('guest relay: a bearer token of the guest shape passes through, and any other Authorization is dropped', async () => {
  const port = await guestPort();
  const ok = await request({ port }, 'GET', '/g/api/me', { headers: { ...GUEST_GOOD, Authorization: GUEST_BEARER } });
  assert.equal(ok.status, 200);
  assert.equal(S.guestSeen.at(-1).headers.authorization, GUEST_BEARER);
  const edge = `Bearer ${'a'.repeat(200)}`;
  const longOk = await request({ port }, 'GET', '/g/api/me', { headers: { ...GUEST_GOOD, Authorization: edge } });
  assert.equal(longOk.status, 200);
  assert.equal(S.guestSeen.at(-1).headers.authorization, edge, 'a 200-character token is the longest that passes');
  const bad = ['Bearer short', `Bearer ${'a'.repeat(201)}`, `Bearer ${'a'.repeat(19)}`, `Bearer ${'a'.repeat(19)}!`, BASIC];
  for (const auth of bad) {
    const r = await request({ port }, 'GET', '/g/api/me', { headers: { ...GUEST_GOOD, Authorization: auth } });
    assert.equal(r.status, 200);
    assert.equal(S.guestSeen.at(-1).headers.authorization, undefined, `dropped: ${auth.slice(0, 12)}`);
  }
  // The user agent is cut to 200 characters.
  await request({ port }, 'GET', '/g/api/me', { headers: { ...GUEST_GOOD, 'User-Agent': 'u'.repeat(300) } });
  assert.equal(S.guestSeen.at(-1).headers['user-agent'].length, 200);
});

test('guest relay: X-Real-IP goes up only when it is an IP address', async () => {
  const port = await guestPort();
  const send = async (value) => {
    await request({ port }, 'GET', '/g/api/me', { headers: { ...GUEST_GOOD, 'X-Real-IP': value } });
    return S.guestSeen.at(-1).headers['x-real-ip'];
  };
  assert.equal(await send('203.0.113.9'), '203.0.113.9');
  assert.equal(await send('2001:db8::1'), '2001:db8::1');
  assert.equal(await send('garbage'), undefined);
  assert.equal(await send('203.0.113.9, 10.0.0.1'), undefined, 'a list is not one address');
  assert.equal(await send('999.1.1.1'), undefined);
  const none = await request({ port }, 'GET', '/g/api/me', { headers: GUEST_GOOD });
  assert.equal(none.status, 200);
  assert.equal(S.guestSeen.at(-1).headers['x-real-ip'], undefined);
});

test('guest relay: the answer carries only the allowed headers, so Set-Cookie and X-Powered-By from the guest server are dropped', async () => {
  const port = await guestPort();
  const r = await request({ port }, 'GET', '/g/api/docs', { headers: GUEST_GOOD });
  assert.equal(r.status, 200);
  assert.equal(r.headers['set-cookie'], undefined);
  assert.equal(r.headers['x-powered-by'], undefined);
  assert.equal(r.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['x-frame-options'], 'DENY');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['content-security-policy'], "frame-ancestors 'none'", 'the gateway keeps its own frame rule');
  assert.match(r.headers['content-type'], /^application\/json/);
  assert.equal(r.headers['content-length'], String(Buffer.byteLength(r.body)));
});

test('guest relay: a POST body up to 16 KB goes through; a bigger one is 413 and the guest server never sees it', async () => {
  const port = await guestPort();
  const ok = await request({ port }, 'POST', '/g/api/notes', {
    headers: { ...GUEST_GOOD, 'Content-Type': 'application/json' },
    body: Buffer.alloc(16 * 1024, 97),
  });
  assert.equal(ok.status, 200);
  const seen = S.guestSeen.find((s) => s.method === 'POST' && s.url === '/g/api/notes' && s.body.length === 16 * 1024);
  assert.ok(seen, 'the 16 KB body went up');
  assert.equal(seen.headers['content-length'], String(16 * 1024));

  const sentBefore = S.guestSeen.length;
  // The gateway answers 413 or drops the connection while the client is still sending.
  const big = await request({ port }, 'POST', '/g/api/notes', {
    headers: { ...GUEST_GOOD, 'Content-Type': 'application/json' },
    body: Buffer.alloc(16 * 1024 + 1, 97),
  }).then((r) => r.status, (e) => e.code);
  assert.ok(big === 413 || big === 'ECONNRESET' || big === 'EPIPE', `got ${big}`);
  assert.equal(S.guestSeen.length, sentBefore, 'the refused body did not reach the guest server');
});

test('guest relay: a guest server that is down gives 502 with no detail', async () => {
  const dead = await freePort();
  const down = await startGuest({ guest: { port: dead, origin: GUEST_ORIGIN } });
  const r = await request({ port: down.proxyAddress.port }, 'GET', '/g/api/docs', { headers: GUEST_GOOD });
  assert.equal(r.status, 502);
  assert.equal(r.body, '{"error":"guest server unreachable"}');
  assert.ok(S.logs.some((l) => l.includes('guest unreachable GET /g/api/docs')));
});

test('guest relay: a guest request that stalls past the upstream timeout gets 504, and the guest request is stopped', async () => {
  const slow = await startGuest({ guestTimeoutMs: 300 });
  S.guestHangAborted = false;
  const r = await request({ port: slow.proxyAddress.port }, 'GET', '/g/api/hang', { headers: GUEST_GOOD });
  assert.equal(r.status, 504);
  assert.deepEqual(JSON.parse(r.body), { error: 'guest server timeout' });
  await waitFor(() => S.guestHangAborted);
});

test('guest relay: the browser going away stops the guest request', async () => {
  const port = await guestPort();
  S.guestHangAborted = false;
  const before = S.guestSeen.length;
  const req = http.request({ port, host: '127.0.0.1', method: 'GET', path: '/g/api/hang', headers: GUEST_GOOD });
  req.on('error', () => {});
  req.end();
  await waitFor(() => S.guestSeen.length > before);
  req.destroy();
  await waitFor(() => S.guestHangAborted);
});

test('guest websocket: an upgrade under /g is refused, with or without the owner login', async () => {
  const port = await guestPort();
  const before = S.guestSeen.length;
  const plain = await wsOpen(wsUrl({ port }, '/g/api/x'), { headers: GUEST_GOOD });
  assert.equal(plain.open, false);
  assert.equal(plain.status, 404);
  const full = await wsOpen(wsUrl({ port }, '/g/api/x'), { headers: { ...PROXY_GOOD, Origin: GUEST_ORIGIN } });
  assert.equal(full.open, false);
  assert.equal(full.status, 404);
  assert.equal(S.guestSeen.length, before, 'the guest server never saw an upgrade');
});

test('guest logs: the method and the path only, never the bearer token, the query string or a secret', async () => {
  const port = await guestPort();
  const marker = 'GUESTQUERYMARK42';
  await request({ port }, 'GET', `/g/api/docs?token=${marker}`, { headers: { ...GUEST_GOOD, Authorization: GUEST_BEARER } });
  await request({ port }, 'PUT', `/g/api/x?token=${marker}`, { headers: { ...GUEST_GOOD, Authorization: GUEST_BEARER } });
  assert.ok(S.logs.some((l) => l.includes('denied guest route PUT /g/api/x')));
  for (const line of S.logs) {
    for (const secret of [GUEST_BEARER.slice(7), marker, PROXY_SECRET, WEB_TOKEN, MASTER]) {
      assert.ok(!line.includes(secret), 'a log line leaked a secret');
    }
  }
});

// ---- the stream backpressure rule (streamVerdict), a pure function: no sockets ---

const MB_VIDEO = 256 * 1024;
const MB_AUDIO = 512 * 1024;
// A binary video frame as the stream backend sends it: type 0x02, then 1 for a key frame, then the picture.
const videoFrame = (key) => Buffer.from([0x02, key ? 1 : 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3]);
const audioFrame = () => Buffer.from([0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 9]);
const jpegFrame = () => Buffer.from('{"t":"frame","data":"AAAA","w":10,"h":10}');
const newState = () => ({ needKey: false, dropped: 0 });

test('streamVerdict: a video frame is dropped above the video limit, and counted', () => {
  const state = newState();
  assert.equal(streamVerdict(videoFrame(true), true, MB_VIDEO + 1, state), 'drop');
  assert.equal(state.dropped, 1);
  assert.equal(state.needKey, true, 'the next key frame is waited for');
});

test('streamVerdict: a video frame is sent while the queue is at or under the video limit', () => {
  const state = newState();
  assert.equal(streamVerdict(videoFrame(false), true, MB_VIDEO, state), 'send');
  assert.equal(streamVerdict(videoFrame(true), true, 0, state), 'send');
  assert.equal(state.dropped, 0);
  assert.equal(state.needKey, false);
});

test('streamVerdict: while waiting for a key frame, a non-key frame is dropped even with room in the queue', () => {
  const state = { needKey: true, dropped: 0 };
  assert.equal(streamVerdict(videoFrame(false), true, 0, state), 'drop');
  assert.equal(state.dropped, 1);
  assert.equal(state.needKey, true);
});

test('streamVerdict: a key frame resumes the video once the queue has room, and not before', () => {
  const state = { needKey: true, dropped: 3 };
  assert.equal(streamVerdict(videoFrame(true), true, MB_VIDEO + 1, state), 'drop', 'a key frame over the limit waits');
  assert.equal(state.needKey, true);
  assert.equal(streamVerdict(videoFrame(true), true, MB_VIDEO, state), 'send', 'a key frame under the limit is sent');
  assert.equal(state.needKey, false);
  assert.equal(streamVerdict(videoFrame(false), true, 0, state), 'send', 'the frames after it flow again');
  assert.equal(state.dropped, 4);
});

test('streamVerdict: audio is dropped only above the audio limit, which is higher than the video one', () => {
  const state = newState();
  assert.equal(streamVerdict(audioFrame(), true, MB_VIDEO + 1, state), 'send', 'audio is not held to the video limit');
  assert.equal(streamVerdict(audioFrame(), true, MB_AUDIO, state), 'send');
  assert.equal(streamVerdict(audioFrame(), true, MB_AUDIO + 1, state), 'drop');
  assert.equal(state.dropped, 0, 'audio drops are not counted as video');
  assert.equal(state.needKey, false, 'an audio drop does not wait for a key frame');
});

test('streamVerdict: a JPEG picture is held above the video limit, and sent under it', () => {
  const state = newState();
  assert.equal(streamVerdict(jpegFrame(), false, MB_VIDEO + 1, state), 'hold');
  assert.equal(streamVerdict(jpegFrame(), false, MB_VIDEO, state), 'send');
  assert.equal(streamVerdict(Buffer.from(jpegFrame().toString()), false, MB_VIDEO * 4, state), 'hold', 'a text picture as a string too');
  assert.equal(state.dropped, 0, 'a held picture is not a dropped video frame');
});

test('streamVerdict: control messages and other text are always sent, whatever the queue', () => {
  const state = { needKey: true, dropped: 0 };
  const huge = MB_AUDIO * 8;
  assert.equal(streamVerdict(Buffer.from('{"t":"session","id":"x"}'), false, huge, state), 'send');
  assert.equal(streamVerdict(Buffer.from('{"t":"frames"}'), false, huge, state), 'send', 'a text message that only looks like a picture is sent');
  assert.equal(streamVerdict(Buffer.from('{"t":"audio","state":"on"}'), false, huge, state), 'send');
  assert.equal(streamVerdict(Buffer.from([0x00, 1, 2]), true, huge, state), 'send', 'an unknown binary type is sent');
  assert.equal(state.needKey, true, 'control messages do not touch the key frame wait');
});

test('a refused route is logged by name, and an unknown route on the tailscale socket is a 404', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const opened = await wsOpen(wsUrl(tsAt(), '/nope', `token=${WEB_TOKEN}`), { headers: { ...TS_GOOD, Origin: TS_ORIGIN } });
  assert.equal(opened.open, false);
  assert.equal(opened.status, 404);
  assert.ok(S.logs.some((l) => l === '[anvil-web] denied tailscale route GET /nope'), 'the refusal is logged with the path only');
  assert.ok(!S.logs.some((l) => l.includes(WEB_TOKEN)), 'no log line has the web token');
});

test('stream websocket: the relay passes text and video and audio frames both ways when the browser has room', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const opened = await wsOpen(wsUrl(tsAt(), '/stream', `token=${WEB_TOKEN}`), { headers: { ...TS_GOOD, Origin: TS_ORIGIN } });
  assert.equal(opened.open, true);
  const { ws } = opened;
  const text = nextMessage(ws);
  ws.send('{"t":"open"}');
  assert.equal((await text).data.toString(), '{"t":"open"}');
  const video = nextMessage(ws);
  ws.send(videoFrame(true), { binary: true });
  const got = await video;
  assert.equal(got.binary, true);
  assert.deepEqual(got.data, videoFrame(true));
  const audio = nextMessage(ws);
  ws.send(audioFrame(), { binary: true });
  assert.deepEqual((await audio).data, audioFrame());
  const closed = nextClose(ws);
  ws.close(1000);
  await closed;
  assert.ok(S.logs.some((l) => /^\[anvil-web\] ws open \/stream tailscale #\d+$/.test(l)), 'the open is logged with the route and the listener');
});

// ---- Caching, packing and websocket compression ----

// Like request(), but the body stays bytes, for packed answers.
function requestBytes(target, method, p, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ ...target, host: '127.0.0.1', method, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

// The hash the gateway puts in ETags and ?v= values, for a body it is given.
const hashText = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);

test('static files: a strong ETag, a 304 on a matching If-None-Match, and HEAD works', async () => {
  const first = await request(proxyAt(), 'GET', '/app/renderer/util.js', { headers: PROXY_GOOD });
  assert.equal(first.status, 200);
  assert.match(first.headers.etag, /^"[0-9a-f]{32}"$/);
  assert.equal(first.headers['cache-control'], 'private, no-cache');
  assert.equal(first.headers.vary, 'Accept-Encoding');
  assert.equal(first.headers['x-content-type-options'], 'nosniff');
  const again = await request(proxyAt(), 'GET', '/app/renderer/util.js', { headers: { ...PROXY_GOOD, 'If-None-Match': first.headers.etag } });
  assert.equal(again.status, 304);
  assert.equal(again.body, '');
  assert.equal(again.headers.etag, first.headers.etag);
  assert.equal(again.headers['cache-control'], 'private, no-cache');
  assert.equal(again.headers['x-content-type-options'], 'nosniff');
  const weak = await request(proxyAt(), 'GET', '/app/renderer/util.js', { headers: { ...PROXY_GOOD, 'If-None-Match': `W/${first.headers.etag}` } });
  assert.equal(weak.status, 304);
  const list = await request(proxyAt(), 'GET', '/app/renderer/util.js', { headers: { ...PROXY_GOOD, 'If-None-Match': `"nope", ${first.headers.etag}` } });
  assert.equal(list.status, 304);
  const other = await request(proxyAt(), 'GET', '/app/renderer/util.js', { headers: { ...PROXY_GOOD, 'If-None-Match': '"nope"' } });
  assert.equal(other.status, 200);
  assert.equal(other.body, fs.readFileSync(path.join(REPO, 'app/renderer/util.js'), 'utf8'));

  const head = await requestBytes(proxyAt(), 'HEAD', '/app/renderer/util.js', { headers: PROXY_GOOD });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers.etag, first.headers.etag);
  assert.equal(head.headers['content-length'], String(fs.statSync(path.join(REPO, 'app/renderer/util.js')).size));
  const headNotModified = await requestBytes(proxyAt(), 'HEAD', '/app/renderer/util.js', { headers: { ...PROXY_GOOD, 'If-None-Match': first.headers.etag } });
  assert.equal(headNotModified.status, 304);
});

test('static files: br is preferred, gzip is used when br is not taken, and q=0 is not taken', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const raw = fs.readFileSync(path.join(REPO, 'app/renderer/util.js'));
  const viaBr = await requestBytes(proxyAt(), 'GET', '/app/renderer/util.js', { headers: { ...PROXY_GOOD, 'Accept-Encoding': 'gzip, br' } });
  assert.equal(viaBr.headers['content-encoding'], 'br');
  assert.equal(viaBr.headers.vary, 'Accept-Encoding');
  assert.ok(viaBr.body.length < raw.length, 'the packed copy is smaller');
  assert.deepEqual(zlib.brotliDecompressSync(viaBr.body), raw);
  assert.match(viaBr.headers.etag, /^"[0-9a-f]{32}-br"$/, 'a packed copy has its own ETag');

  const viaGzip = await requestBytes(proxyAt(), 'GET', '/app/renderer/util.js', { headers: { ...PROXY_GOOD, 'Accept-Encoding': 'gzip' } });
  assert.equal(viaGzip.headers['content-encoding'], 'gzip');
  assert.deepEqual(zlib.gunzipSync(viaGzip.body), raw);

  const qZero = await requestBytes(proxyAt(), 'GET', '/app/renderer/util.js', { headers: { ...PROXY_GOOD, 'Accept-Encoding': 'br;q=0, gzip' } });
  assert.equal(qZero.headers['content-encoding'], 'gzip');

  const none = await requestBytes(proxyAt(), 'GET', '/app/renderer/util.js', { headers: PROXY_GOOD });
  assert.equal(none.headers['content-encoding'], undefined);
  assert.deepEqual(none.body, raw);

  // Text types that are not already packed: a font and an SVG. The PNG and the other binary files are not packed.
  const font = fs.readFileSync(path.join(REPO, 'app/renderer/fonts/Manrope.ttf'));
  const ttf = await requestBytes(proxyAt(), 'GET', '/app/renderer/fonts/Manrope.ttf', { headers: { ...PROXY_GOOD, 'Accept-Encoding': 'br' } });
  assert.equal(ttf.headers['content-encoding'], 'br');
  assert.deepEqual(zlib.brotliDecompressSync(ttf.body), font);
  const svg = await requestBytes(tsAt(), 'GET', '/app/renderer/empty-anvil.svg', { headers: { ...TS_GOOD, 'Accept-Encoding': 'gzip' } });
  assert.equal(svg.headers['content-encoding'], 'gzip');
  const png = await requestBytes(proxyAt(), 'GET', '/app/icon.png', { headers: { ...PROXY_GOOD, 'Accept-Encoding': 'gzip, br' } });
  assert.equal(png.status, 200);
  assert.equal(png.headers['content-encoding'], undefined);
  assert.deepEqual(png.body, fs.readFileSync(path.join(REPO, 'app/icon.png')));

  // A packed copy is revalidated with its own ETag.
  const again = await requestBytes(proxyAt(), 'GET', '/app/renderer/util.js', { headers: { ...PROXY_GOOD, 'Accept-Encoding': 'br', 'If-None-Match': viaBr.headers.etag } });
  assert.equal(again.status, 304);
});

test('static files: ?v= with the current hash is immutable; a stale or missing one is revalidated, never public', async () => {
  const plain = await request(proxyAt(), 'GET', '/app/renderer/util.js', { headers: PROXY_GOOD });
  const hash = plain.headers.etag.slice(1, -1);
  const fresh = await request(proxyAt(), 'GET', `/app/renderer/util.js?v=${hash}`, { headers: PROXY_GOOD });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers['cache-control'], 'private, max-age=31536000, immutable');
  const packedFresh = await requestBytes(proxyAt(), 'GET', `/app/renderer/util.js?v=${hash}`, { headers: { ...PROXY_GOOD, 'Accept-Encoding': 'br' } });
  assert.equal(packedFresh.headers['cache-control'], 'private, max-age=31536000, immutable');

  const stale = await request(proxyAt(), 'GET', `/app/renderer/util.js?v=${'0'.repeat(32)}`, { headers: PROXY_GOOD });
  assert.equal(stale.status, 200, 'a stale ?v still gets the file, not an error');
  assert.equal(stale.headers['cache-control'], 'private, no-cache');
  assert.equal(stale.body, plain.body);
  const bare = await request(proxyAt(), 'GET', '/app/renderer/util.js', { headers: PROXY_GOOD });
  assert.equal(bare.headers['cache-control'], 'private, no-cache');
  for (const r of [fresh, stale, bare, packedFresh]) {
    assert.ok(!/public/.test(r.headers['cache-control']), 'never public');
  }
});

test('the page is never stored, is packed when the browser takes it, and its local links carry ?v= hashes', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const page = await request(tsAt(), 'GET', '/app/renderer/', { headers: TS_GOOD });
  assert.equal(page.status, 200);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(page.body, /<script src="util\.js\?v=[0-9a-f]{32}"><\/script>/);
  assert.match(page.body, /<link rel="stylesheet" href="app\.css\?v=[0-9a-f]{32}">/);
  assert.match(page.body, /<link rel="anvil-lazy" data-name="xterm" data-label="the terminal" href="\.\.\/\.\.\/node_modules\/@xterm\/xterm\/lib\/xterm\.js\?v=[0-9a-f]{32}">/);
  assert.ok(!page.body.includes('src="util.js"'), 'no bare local link is left');
  assert.ok(page.body.includes(WEB_TOKEN), 'the meta still carries the web token');
  assert.ok(page.body.includes(`connect-src 'self' wss://${new URL(TS_ORIGIN).host}`), 'the websocket rule is still rewritten');

  const packed = await requestBytes(tsAt(), 'GET', '/app/renderer/', { headers: { ...TS_GOOD, 'Accept-Encoding': 'br' } });
  assert.equal(packed.headers['content-encoding'], 'br');
  assert.equal(packed.headers['cache-control'], 'no-store');
  assert.equal(packed.headers['x-frame-options'], 'DENY');
  assert.equal(zlib.brotliDecompressSync(packed.body).toString('utf8'), page.body);

  // A stylesheet's own links are versioned too: the xterm sheet and the fonts.
  const css = await request(tsAt(), 'GET', '/app/renderer/app.css', { headers: TS_GOOD });
  assert.match(css.body, /url\("fonts\/Manrope\.ttf\?v=[0-9a-f]{32}"\)/);
  assert.match(css.body, /url\("paper\.png\?v=[0-9a-f]{32}"\)/);
  const chat = await request(tsAt(), 'GET', '/app/renderer/chat.css', { headers: TS_GOOD });
  assert.ok(chat.body.includes('url("data:image/svg+xml'), 'data: links are left alone');
  const cssHash = css.headers.etag.slice(1, -1);
  const cssFresh = await request(tsAt(), 'GET', `/app/renderer/app.css?v=${cssHash}`, { headers: TS_GOOD });
  assert.equal(cssFresh.headers['cache-control'], 'private, max-age=31536000, immutable');
});

test('edited files are served new at once, and a changed font changes its stylesheet URL', async () => {
  const repo = path.join(S.dir, 'live-repo');
  const renderer = path.join(repo, 'app/renderer');
  fs.mkdirSync(path.join(renderer, 'fonts'), { recursive: true });
  fs.writeFileSync(path.join(renderer, 'index.html'), '<!DOCTYPE html><html><head></head><body><script src="live.js"></script><link rel="stylesheet" href="live.css"><link rel="anvil-lazy" href="late.js"></body></html>');
  fs.writeFileSync(path.join(renderer, 'late.js'), 'lazy');
  fs.writeFileSync(path.join(renderer, 'live.js'), 'one');
  fs.writeFileSync(path.join(renderer, 'live.css'), '@font-face { src: url("fonts/a.ttf"); }');
  fs.writeFileSync(path.join(renderer, 'fonts/a.ttf'), 'font-1');
  const handle = await startExtra({ repoDir: repo, tailscale: null });
  const port = handle.proxyAddress.port;
  const get = (p) => request({ port }, 'GET', p, { headers: PROXY_GOOD });
  const jsHashIn = (html) => /live\.js\?v=([0-9a-f]{32})/.exec(html)[1];
  const cssHashIn = (html) => /live\.css\?v=([0-9a-f]{32})/.exec(html)[1];

  const page1 = await get('/app/renderer/');
  const js1 = jsHashIn(page1.body);
  const css1 = cssHashIn(page1.body);
  assert.match(page1.body, /<link rel="anvil-lazy" href="late\.js\?v=[0-9a-f]{32}">/, 'a lazy link is versioned too');
  const js = await get(`/app/renderer/live.js?v=${js1}`);
  assert.equal(js.body, 'one');
  assert.equal(js.headers['cache-control'], 'private, max-age=31536000, immutable');

  // A new size and a new time: the next request is the new file, and the old ?v= is no longer immutable.
  fs.writeFileSync(path.join(renderer, 'live.js'), 'two two');
  const jsNew = await get(`/app/renderer/live.js?v=${js1}`);
  assert.equal(jsNew.body, 'two two');
  assert.equal(jsNew.headers['cache-control'], 'private, no-cache');
  assert.notEqual(jsNew.headers.etag, js.headers.etag);
  const page2 = await get('/app/renderer/');
  assert.notEqual(jsHashIn(page2.body), js1, 'the page points at the new script');

  // A font change changes the font's hash, which changes the stylesheet's own URL and ETag.
  fs.writeFileSync(path.join(renderer, 'fonts/a.ttf'), 'font-2-longer');
  const css = await get('/app/renderer/live.css');
  assert.ok(css.body.includes(`fonts/a.ttf?v=${hashText('font-2-longer')}`), 'the stylesheet points at the new font');
  assert.equal(css.headers.etag, `"${hashText(css.body)}"`, 'the ETag is the hash of the rewritten body');
  const page3 = await get('/app/renderer/');
  assert.equal(cssHashIn(page3.body), css.headers.etag.slice(1, -1), 'the page points at the new stylesheet URL');
  assert.notEqual(cssHashIn(page3.body), css1, 'the stylesheet URL changed with the font');
});

test('the page preloads each local body script, with the same URL, just before the CSP meta', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const page = await request(tsAt(), 'GET', '/app/renderer/', { headers: TS_GOOD });
  const srcs = [...page.body.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
  assert.ok(srcs.length > 30, 'the real page has its scripts');
  assert.ok(srcs.every((s) => /^[\w.-]+\.js\?v=[0-9a-f]{32}$/.test(s)), 'each script is a local file with a ?v= hash');
  const preloads = [...page.body.matchAll(/<link rel="preload" as="script" href="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(preloads, srcs, 'one preload per script, with the same URL, in the same order');

  const csp = page.body.indexOf('http-equiv="Content-Security-Policy"');
  assert.ok(page.body.indexOf('<meta charset="utf-8">') < page.body.indexOf('<link rel="preload"'), 'charset stays before the preloads');
  assert.ok(page.body.lastIndexOf('<link rel="preload"') < csp, 'every preload is before the CSP meta');
  assert.ok(!page.body.includes('rel="preload" as="script" href="../'), 'no preload for the lazy terminal libraries');
  assert.ok(!preloads.some((h) => h.startsWith('doc-editor.js')), 'no preload for the lazy document editor');
  assert.ok(page.body.includes('<link rel="anvil-lazy" data-name="xterm" '), 'the lazy links are still there');
});

test('preloads: only local scripts in the body that are allowed files get one, and only when the page has a CSP meta', async () => {
  const repo = path.join(S.dir, 'preload-repo');
  const renderer = path.join(repo, 'app/renderer');
  fs.mkdirSync(renderer, { recursive: true });
  for (const f of ['early.js', 'a.js', 'b.js', 'late.js']) fs.writeFileSync(path.join(renderer, f), f);
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'">`;
  const body = '<script src="a.js"></script><script src="https://example.com/x.js"></script><script src="missing.js"></script><link rel="anvil-lazy" href="late.js"><script src="b.js"></script>';
  fs.writeFileSync(path.join(renderer, 'index.html'), `<!DOCTYPE html><html><head><meta charset="utf-8"><script src="early.js"></script>${csp}</head><body>${body}</body></html>`);
  const handle = await startExtra({ repoDir: repo, tailscale: null });
  const get = (p) => request({ port: handle.proxyAddress.port }, 'GET', p, { headers: PROXY_GOOD });

  const page = await get('/app/renderer/');
  const preloads = [...page.body.matchAll(/<link rel="preload" as="script" href="([^"]+)">/g)].map((m) => m[1]);
  assert.equal(preloads.length, 2, 'only a.js and b.js: no head script, no outside URL, no missing file, no lazy link');
  assert.match(preloads[0], /^a\.js\?v=[0-9a-f]{32}$/);
  assert.match(preloads[1], /^b\.js\?v=[0-9a-f]{32}$/);
  assert.ok(page.body.indexOf('<link rel="preload"') > page.body.indexOf('<meta charset="utf-8">'));
  assert.ok(page.body.indexOf('<link rel="preload"') < page.body.indexOf('http-equiv="Content-Security-Policy"'));

  // A page with no CSP meta gets no preload links at all.
  fs.writeFileSync(path.join(renderer, 'index.html'), `<!DOCTYPE html><html><head></head><body>${body}</body></html>`);
  const plain = await get('/app/renderer/');
  assert.ok(!plain.body.includes('rel="preload"'), 'no CSP meta, no preloads');
  assert.match(plain.body, /<script src="a\.js\?v=[0-9a-f]{32}"><\/script>/, 'the scripts are still versioned');
});

test('/api: a JSON answer of 1 KB or more is packed and stays no-store; a short one is sent as it was', async () => {
  const pad = 'x'.repeat(3000);
  const headers = { ...PROXY_GOOD, ...API_GOOD };
  const big = await requestBytes(proxyAt(), 'GET', `/api/projects?pad=${pad}`, { headers: { ...headers, 'Accept-Encoding': 'gzip, br' } });
  assert.equal(big.status, 200);
  assert.equal(big.headers['content-encoding'], 'br');
  assert.equal(big.headers['cache-control'], 'no-store');
  assert.equal(big.headers['x-content-type-options'], 'nosniff');
  assert.match(big.headers['content-type'], /^application\/json/);
  const json = JSON.parse(zlib.brotliDecompressSync(big.body).toString('utf8'));
  assert.ok(json.url.includes(pad), 'the whole answer comes back');

  const gz = await requestBytes(proxyAt(), 'GET', `/api/projects?pad=${pad}`, { headers: { ...headers, 'Accept-Encoding': 'gzip' } });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.ok(JSON.parse(zlib.gunzipSync(gz.body).toString('utf8')).url.includes(pad));

  const plain = await requestBytes(proxyAt(), 'GET', `/api/projects?pad=${pad}`, { headers });
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.ok(JSON.parse(plain.body.toString('utf8')).url.includes(pad));

  const short = await requestBytes(proxyAt(), 'GET', '/api/projects?x=1', { headers: { ...headers, 'Accept-Encoding': 'br' } });
  assert.equal(short.headers['content-encoding'], undefined, 'under 1 KB is not packed');
  assert.equal(short.headers['cache-control'], 'no-store');
  assert.equal(JSON.parse(short.body.toString('utf8')).url, '/api/projects?x=1');
});

test('guest: an answer under /g/ is not packed and keeps its headers, even when the browser takes br', async () => {
  const port = await guestPort();
  const r = await requestBytes({ port }, 'GET', '/g/api/docs/abc', { headers: { ...GUEST_GOOD, 'Accept-Encoding': 'gzip, br' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-encoding'], undefined);
  assert.equal(r.headers.vary, undefined);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(JSON.parse(r.body.toString('utf8')).url, '/g/api/docs/abc');
});

test('websocket: /ws and /term/* negotiate permessage-deflate from the browser, and /stream and /audio do not', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  for (const route of ['/ws', '/term/abc.2']) {
    const opened = await wsOpen(wsUrl(proxyAt(), route, `token=${WEB_TOKEN}`), { headers: { ...PROXY_GOOD, Origin: PROXY_ORIGIN }, perMessageDeflate: true });
    assert.equal(opened.open, true, route);
    assert.match(opened.ws.extensions, /permessage-deflate/, `${route} takes deflate`);
    // A message over the 1 KB threshold goes out packed and comes back whole, both ways.
    const big = 'abc'.repeat(10000);
    const echoed = nextMessage(opened.ws);
    opened.ws.send(big);
    assert.equal((await echoed).data.toString(), big);
    const closed = nextClose(opened.ws);
    opened.ws.close(1000);
    await closed;
  }
  for (const route of ['/stream', '/audio']) {
    const opened = await wsOpen(wsUrl(tsAt(), route, `token=${WEB_TOKEN}`), { headers: { ...TS_GOOD, Origin: TS_ORIGIN }, perMessageDeflate: true });
    assert.equal(opened.open, true, route);
    assert.equal(opened.ws.extensions, '', `${route} stays uncompressed`);
    const closed = nextClose(opened.ws);
    opened.ws.close(1000);
    await closed;
  }
});

test('gate: a refused request gets its 403 even with If-None-Match, and a 304 never skips the gate', { skip: process.platform === 'win32' && 'Tailscale requires a Unix domain socket' }, async () => {
  const first = await request(proxyAt(), 'GET', '/app/renderer/util.js', { headers: PROXY_GOOD });
  const etag = first.headers.etag;
  const noSecret = await request(proxyAt(), 'GET', '/app/renderer/util.js', { headers: { Authorization: BASIC, 'If-None-Match': etag } });
  assert.equal(noSecret.status, 403);
  assert.equal(noSecret.body, 'forbidden');
  assert.equal(noSecret.headers['cache-control'], 'no-store');
  const stranger = await request(tsAt(), 'GET', '/app/renderer/util.js', { headers: { 'Tailscale-User-Login': STRANGER, 'X-Forwarded-For': '100.64.7.7', 'If-None-Match': etag } });
  assert.equal(stranger.status, 403);
  const funnel = await request(tsAt(), 'GET', '/app/renderer/util.js', { headers: { ...TS_GOOD, 'Tailscale-Funnel-Request': 'true', 'If-None-Match': etag } });
  assert.equal(funnel.status, 403);
  const allowed = await request(tsAt(), 'GET', '/app/renderer/util.js', { headers: { ...TS_GOOD, 'If-None-Match': etag } });
  assert.equal(allowed.status, 304, 'the owner on the tailscale listener still gets the 304');
});

// A small backend for the outside switch: answers GET /api/settings with the given status and body, and keeps the requests.
function settingsBackend(status, body) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization });
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body);
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${srv.address().port}`,
        seen,
        close: () => new Promise((done) => {
          srv.close(done);
          srv.closeAllConnections();
        }),
      });
    });
  });
}

// An error the way fs gives one, for a settings file this user cannot read.
function fsError(code) {
  return Object.assign(new Error(`${code}: test`), { code });
}

test('outsideOn: the saved switch is read from the local file and the data folder, true and false', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-web-outside-'));
  try {
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    const localFile = path.join(dir, 'local.json');
    const env = { ANVIL_HOME: home, ANVIL_LOCAL_FILE: localFile };
    const cfg = { backendUrl: 'http://127.0.0.1:1', masterToken: MASTER };
    const noBackend = async () => assert.fail('the backend is not asked when the file can be read');
    fs.writeFileSync(localFile, JSON.stringify({ settingsDefaults: { permissions: { outside: true } } }));
    assert.equal(await outsideOn(env, cfg, { fetchSettings: noBackend }), true);
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ permissions: { outside: false } }));
    assert.equal(await outsideOn(env, cfg, { fetchSettings: noBackend }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('outsideOn: an unreadable settings file asks the backend with the master token, and its answer is the switch', async () => {
  const unreadable = () => { throw fsError('EACCES'); };
  const on = await settingsBackend(200, JSON.stringify({ permissions: { outside: true } }));
  try {
    assert.equal(await outsideOn({}, { backendUrl: on.url, masterToken: MASTER }, { readSaved: unreadable }), true);
    assert.deepEqual(on.seen.at(-1), { url: '/api/settings', authorization: `Bearer ${MASTER}` });
  } finally {
    await on.close();
  }
  const off = await settingsBackend(200, JSON.stringify({ permissions: { outside: false }, ui: {} }));
  try {
    assert.equal(await outsideOn({}, { backendUrl: off.url, masterToken: MASTER }, { readSaved: () => { throw fsError('EPERM'); } }), false);
  } finally {
    await off.close();
  }
});

test('outsideOn: a 401, bad JSON, no switch or an unreachable backend throws, so the gateway does not start', async () => {
  const unreadable = () => { throw fsError('EACCES'); };
  const cases = [
    { status: 401, body: '{"error":"no"}' },
    { status: 200, body: 'not json' },
    { status: 200, body: '{"permissions":{}}' },
  ];
  for (const c of cases) {
    const backend = await settingsBackend(c.status, c.body);
    try {
      await assert.rejects(outsideOn({}, { backendUrl: backend.url, masterToken: MASTER }, { readSaved: unreadable }));
    } finally {
      await backend.close();
    }
  }
  const closed = await freePort();
  await assert.rejects(outsideOn({}, { backendUrl: `http://127.0.0.1:${closed}`, masterToken: MASTER }, { readSaved: unreadable }));
});

test('outsideOn: another read error throws without asking the backend', async () => {
  let asked = 0;
  const fetchSettings = async () => { asked += 1; return { status: 200, text: '{"permissions":{"outside":true}}' }; };
  await assert.rejects(outsideOn({}, { backendUrl: 'http://127.0.0.1:1', masterToken: MASTER }, { readSaved: () => { throw fsError('EINVAL'); }, fetchSettings }), /EINVAL/);
  assert.equal(asked, 0, 'the backend is never asked');
});
