'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Streamed web tabs (server/stream.js and its wiring in server/index.js). Covers: the address rules, the home-network rule,
// the input rate limit, the frame check against local servers, what gets logged, the /stream websocket and
// /api/web/embeddable on a real backend, and a real headless Chrome: a picture arrives, a click, typed text, a key, copy and
// paste reach the page, the browser has its flags and a private profile folder, and it stops when nothing is left. The Chrome
// tests are skipped when the Chrome binary is missing (ANVIL_STREAM_CHROME, default /usr/bin/google-chrome). As root the browser
// runs as the anvil-stream user (scripts/setup-stream-user.sh makes it): the tests that check that skip without the user.
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { execFileSync, spawn, spawnSync } = require('child_process');
const { WebSocket, WebSocketServer } = require('ws');
const stream = require('../server/stream');
const audio = require('../server/stream-audio');
const REPO_DIR = path.join(__dirname, '..');
const video = require('../server/stream-video');
const config = require('../server/config');
const { ALL_ON } = require('./fixtures/all-on-permissions');

const CHROME = process.env.ANVIL_STREAM_CHROME || '/usr/bin/google-chrome';
const SKIP_CHROME = fs.existsSync(CHROME) ? false : `no Chrome at ${CHROME}`;
// The browser's user. As root it is needed; without root the browser runs as this user, which the old tests cover.
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const STREAM_USER = stream.STREAM_USER;
const NO_USER = IS_ROOT && spawnSync('id', ['-u', STREAM_USER]).status !== 0;
const SKIP_USER = NO_USER ? `no ${STREAM_USER} user here (run scripts/setup-stream-user.sh)` : false;
const SKIP_CHROME_RUN = SKIP_CHROME || SKIP_USER;
const SKIP_ROOT = IS_ROOT ? SKIP_CHROME || SKIP_USER : 'not root: the browser runs as anvil-stream only when Anvil runs as root';
const STUB = path.join(__dirname, 'fake', 'wrappit-stub.js');
const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js');
const TOKEN = 'testtoken';

const tmpRoots = [];
function tmp(name) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), name));
  tmpRoots.push(d);
  return d;
}
after(() => {
  for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Polls fn until it is truthy, or fails with a message after the time limit.
async function until(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(60);
  }
  assert.fail(`timed out waiting for: ${what}${last instanceof Error ? ` (${last.message})` : ''}`);
}

// A plain HTTP server on 127.0.0.1 with a handler (req, res, hits). Resolves { port, url(path), hits, close }.
function serve(handler) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    handler(req, res);
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({
        port,
        url: (p = '/') => `http://127.0.0.1:${port}${p}`,
        hits,
        close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(() => r()); }),
      });
    });
  });
}

// The page a streamed tab shows in the Chrome tests: a button that sets text on click, and a text box. It refuses frames.
const DENY_PAGE = `<!doctype html><title>Denied page</title><body style="margin:0;background:#c33">
<button id="go" style="position:absolute;left:100px;top:100px;width:200px;height:60px" onclick="document.getElementById('out').textContent='clicked'">Go</button>
<div id="out" style="position:absolute;left:100px;top:300px">none</div>
<input id="name" style="position:absolute;left:100px;top:200px;width:200px">
</body>`;
function denyPage() {
  return serve((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' });
    res.end(DENY_PAGE);
  });
}

// A fake websocket for attach(): it records what is sent and what it is closed with, and can be fed messages.
function fakeWs() {
  const ws = new EventEmitter();
  Object.assign(ws, {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    closed: null,
    send(data) {
      this.sent.push(JSON.parse(String(data)));
    },
    close(code, reason) {
      if (this.closed) return;
      this.closed = { code, reason };
      this.readyState = 3;
      this.emit('close', code, reason);
    },
    // A ping is answered with a pong only when answerPings is set (a socket that is alive); terminate drops the socket.
    answerPings: false,
    ping() {
      if (this.answerPings) setImmediate(() => this.emit('pong'));
    },
    terminate() {
      this.close(1006, '');
    },
  });
  return ws;
}

// The backend side of the streamed socket, for the Chrome tests: an HTTP server whose upgrades go to stream.attach.
function streamServer(s, meta = { lan: false }) {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 256 * 1024 });
  const srv = http.createServer((req, res) => res.end());
  srv.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => s.attach(ws, {}, meta)));
  return new Promise((resolve) => {
    // Sockets still open at the end are terminated: an upgraded socket keeps the server from closing otherwise.
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(); srv.closeAllConnections(); srv.close(() => r()); }) }));
  });
}

// A client on the streamed socket: every message it gets is kept, and closed resolves with the close code.
function client(port, path = '/') {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  const msgs = [];
  const frames = [];
  const closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: String(reason) })));
  ws.on('message', (data) => {
    const m = JSON.parse(String(data));
    if (m.t === 'frame') frames.push(m);
    else msgs.push(m);
  });
  ws.on('error', () => {});
  const opened = new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return {
    ws,
    msgs,
    frames,
    closed,
    opened,
    send: (obj) => ws.send(JSON.stringify(obj)),
  };
}

// A click at a point: move, press and release. The optional extra fields (such as the picture size, pw and ph) go on each message.
function clickAt(c, x, y, extra = {}) {
  c.send({ t: 'mouse', kind: 'move', x, y, button: 'left', clicks: 1, ...extra });
  c.send({ t: 'mouse', kind: 'down', x, y, button: 'left', clicks: 1, ...extra });
  c.send({ t: 'mouse', kind: 'up', x, y, button: 'left', clicks: 1, ...extra });
}

// ---- address and host rules (no Chrome) -----------------------------------------------------------------------

test('checkUrl: only http and https, no login, and the home network is refused unless it is allowed', () => {
  const ok = ['https://example.com/a?b=1', 'http://example.org/', 'https://172.32.0.1/'];
  for (const u of ok) assert.ok(stream.checkUrl(u).url, `allowed: ${u}`);
  for (const u of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi', 'chrome://settings', 'view-source:http://example.com/', 'ftp://example.com/', 'nope']) {
    assert.ok(stream.checkUrl(u).error, `refused: ${u}`);
    assert.equal(stream.checkUrl(u).url, undefined);
  }
  assert.ok(stream.checkUrl('https://user:pw@example.com/').error, 'a login in the address is refused');
  for (const u of ['http://127.0.0.1:8080/', 'http://localhost/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://2130706433/', 'http://10.1.2.3/', 'http://172.16.0.1/', 'http://192.168.1.1/', 'http://169.254.169.254/latest', 'http://100.64.0.1/', 'http://printer.local/']) {
    assert.ok(stream.checkUrl(u).error, `home network refused: ${u}`);
    assert.ok(stream.checkUrl(u, true).url, `home network allowed when allowLocal: ${u}`);
  }
});

test('hostBlocked: loopback, private, link-local, CGNAT, metadata and local IPv6 are blocked; public addresses are not', () => {
  for (const h of ['0.0.0.0', '127.5.5.5', '10.255.0.1', '172.31.0.1', '192.168.0.1', '169.254.1.1', '100.127.0.1', '224.0.0.1', 'localhost', 'a.localhost', 'nas.local', 'metadata.google.internal', '::', '::1', 'fe80::1', 'fd12::1', 'fec0::1', 'ff02::1', '::ffff:10.0.0.1']) {
    assert.equal(stream.hostBlocked(h), true, `blocked: ${h}`);
  }
  for (const h of ['8.8.8.8', '172.15.0.1', '172.32.0.1', '100.63.0.1', 'example.com', '2606:4700:4700::1111', '[2606:4700:4700::1111]']) {
    assert.equal(stream.hostBlocked(h), false, `allowed: ${h}`);
  }
});

test('isHomeLan: a direct connection from loopback or the LAN is home; anything the gateway relayed, or a public address, is not', () => {
  const req = (remote, headers = {}) => ({ headers, socket: { remoteAddress: remote } });
  assert.equal(stream.isHomeLan(req('127.0.0.1')), true);
  assert.equal(stream.isHomeLan(req('::ffff:192.168.1.5')), true);
  assert.equal(stream.isHomeLan(req('10.20.0.4')), true);
  assert.equal(stream.isHomeLan(req('::1')), true);
  // The gateway sets X-Anvil-Client on every request it relays, so those are not from the LAN, whatever the address.
  assert.equal(stream.isHomeLan(req('127.0.0.1', { 'x-anvil-client': 'phone' })), false);
  assert.equal(stream.isHomeLan(req('127.0.0.1', { 'x-anvil-client': 'browser' })), false);
  assert.equal(stream.isHomeLan(req('100.64.1.2')), false);
  assert.equal(stream.isHomeLan(req('8.8.8.8')), false);
});

test('the input rate limit: a burst of 400, then 200 a second, and everything over that is refused', () => {
  let now = 1000;
  const bucket = new stream.TokenBucket(200, 400, () => now);
  let taken = 0;
  for (let i = 0; i < 1000; i++) if (bucket.take()) taken++;
  assert.equal(taken, 400, 'the burst');
  now += 1000;
  taken = 0;
  for (let i = 0; i < 1000; i++) if (bucket.take()) taken++;
  assert.equal(taken, 200, 'one second later, 200 more');
  now += 10 * 60 * 1000;
  taken = 0;
  for (let i = 0; i < 1000; i++) if (bucket.take()) taken++;
  assert.equal(taken, 400, 'a long pause fills the bucket to its burst and no more');
});

test('clampSize keeps the viewport between 320 x 240 and 2560 x 1600, and uses a default when the size is missing', () => {
  assert.deepEqual(stream.clampSize(10, 10), { w: 320, h: 240 });
  assert.deepEqual(stream.clampSize(99999, 99999), { w: 2560, h: 1600 });
  assert.deepEqual(stream.clampSize(1024.4, 768.6), { w: 1024, h: 769 });
  assert.deepEqual(stream.clampSize(undefined, 'x'), { w: 1280, h: 800 });
});

test('mapPoint: a point in the picture space it names lands at the same spot of the viewport, scaled when the picture is another size, clamped to the viewport, and only clamped without a picture size', () => {
  // The same size: the point does not move (the fast engine's usual case).
  assert.deepEqual(stream.mapPoint(150, 130, 1280, 800, 1280, 800), { x: 150, y: 130 });
  // A picture 1500 wide over a 1280 viewport: 750 is 640, and 367 of 734 rows is 400 of 800.
  assert.deepEqual(stream.mapPoint(750, 367, 1500, 734, 1280, 800), { x: 640, y: 400 });
  assert.deepEqual(stream.mapPoint(1480, 20, 1500, 734, 1280, 800), { x: 1263, y: 22 });
  // A picture 3000 by 1468 over a 1500 by 734 viewport: 2960, 40 is 1480, 20 on the page.
  assert.deepEqual(stream.mapPoint(2960, 40, 3000, 1468, 1500, 734), { x: 1480, y: 20 });
  // Clamped: past the last pixel of the viewport, or before the first, it is that pixel or 0.
  assert.deepEqual(stream.mapPoint(1500, 734, 1500, 734, 1280, 800), { x: 1279, y: 799 });
  assert.deepEqual(stream.mapPoint(-5, 99999, 1500, 734, 1280, 800), { x: 0, y: 799 });
  // No picture size (missing, or zero): the point is only clamped to the viewport, as coord does it, so older apps still work.
  assert.deepEqual(stream.mapPoint(1480, 20, undefined, undefined, 1500, 734), { x: 1480, y: 20 });
  assert.deepEqual(stream.mapPoint(1480, 20, 0, 0, 1500, 734), { x: 1480, y: 20 });
  assert.deepEqual(stream.mapPoint(9000, -3, undefined, undefined, 1280, 800), { x: 1280, y: 0 });
  assert.deepEqual(stream.mapPoint('12', null, '3000', 1468, 1500, 734), { x: 12, y: 0 }, 'a picture size that is not a number is not used');
});

test('jpegSize: the size comes from the frame header of a JPEG, past other segments and fill bytes; anything that is not a JPEG gives null', () => {
  // A header by hand: SOI, an APP0 segment, a fill byte, a DQT segment, then SOF0 for 1500 wide and 734 high.
  const seg = (m, body) => Buffer.concat([Buffer.from([0xff, m, 0, body.length + 2]), Buffer.from(body)]);
  const sof = Buffer.from([0xff, 0xc0, 0, 17, 8, 0x02, 0xde, 0x05, 0xdc, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  const hand = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]), Buffer.from([0xff, 0xff]), seg(0xdb, [0, 1, 2, 3]), sof]);
  assert.deepEqual(stream.jpegSize(hand), { w: 1500, h: 734 });
  // SOF2 (progressive) counts too.
  const progressive = Buffer.from(hand);
  progressive[hand.indexOf(Buffer.from([0xff, 0xc0]))] = 0xff;
  progressive[hand.indexOf(Buffer.from([0xff, 0xc0])) + 1] = 0xc2;
  assert.deepEqual(stream.jpegSize(progressive), { w: 1500, h: 734 });
  // Not JPEGs, or cut short before the frame header: null.
  assert.equal(stream.jpegSize(Buffer.from('not a jpeg at all')), null);
  assert.equal(stream.jpegSize(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])), null, 'a PNG is not a JPEG');
  assert.equal(stream.jpegSize(hand.subarray(0, 20)), null, 'a JPEG cut before its frame header');
  assert.equal(stream.jpegSize(null), null);
});

test('jpegSize: a real JPEG made by ffmpeg has the size it was made at', { skip: spawnSync('sh', ['-c', 'command -v ffmpeg']).status === 0 ? false : 'no ffmpeg here' }, () => {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=1500x734', '-frames:v', '1', '-f', 'mjpeg', 'pipe:1'], { maxBuffer: 1 << 24 });
  assert.equal(r.status, 0, r.stderr && String(r.stderr));
  assert.deepEqual(stream.jpegSize(r.stdout), { w: 1500, h: 734 });
});

test('refusalOf: X-Frame-Options DENY or SAMEORIGIN, and CSP frame-ancestors other than *, refuse; nothing else does', () => {
  assert.equal(stream.refusalOf({ 'x-frame-options': 'DENY' }), 'x-frame-options');
  assert.equal(stream.refusalOf({ 'x-frame-options': ' sameorigin ' }), 'x-frame-options');
  assert.equal(stream.refusalOf({ 'content-security-policy': "default-src 'self'; frame-ancestors 'none'" }), 'frame-ancestors');
  assert.equal(stream.refusalOf({ 'content-security-policy': "frame-ancestors 'self' https://a.example" }), 'frame-ancestors');
  assert.equal(stream.refusalOf({ 'content-security-policy': ['img-src *', 'frame-ancestors'] }), 'frame-ancestors');
  assert.equal(stream.refusalOf({ 'content-security-policy': 'frame-ancestors *' }), null);
  assert.equal(stream.refusalOf({ 'content-security-policy': "script-src 'self'" }), null);
  assert.equal(stream.refusalOf({ 'x-frame-options': 'ALLOW-FROM https://a.example' }), null);
  assert.equal(stream.refusalOf({}), null);
});

test('frame check against local servers: refusals, redirects, a HEAD that is refused, a slow server, and the home-network rule', async (t) => {
  const site = await serve((req, res) => {
    const h = {};
    const routes = {
      '/deny': () => { h['X-Frame-Options'] = 'DENY'; },
      '/same': () => { h['X-Frame-Options'] = 'SAMEORIGIN'; },
      '/none': () => { h['Content-Security-Policy'] = "frame-ancestors 'none'"; },
      '/self': () => { h['Content-Security-Policy'] = "frame-ancestors 'self'"; },
      '/star': () => { h['Content-Security-Policy'] = 'frame-ancestors *'; },
      '/open': () => {},
    };
    if (req.url === '/redir') {
      res.writeHead(302, { Location: '/deny' });
      return res.end();
    }
    if (req.url === '/loop') {
      res.writeHead(302, { Location: '/loop' });
      return res.end();
    }
    if (req.url === '/slow') {
      setTimeout(() => { res.writeHead(200, { 'X-Frame-Options': 'DENY' }); res.end('late'); }, 1500);
      return undefined;
    }
    if (req.url === '/head405') {
      if (req.method === 'HEAD') { res.writeHead(405); return res.end(); }
      res.writeHead(200, { 'X-Frame-Options': 'DENY' });
      return res.end('x');
    }
    if (!routes[req.url]) { res.writeHead(404); return res.end(); }
    routes[req.url]();
    res.writeHead(200, h);
    return res.end('page');
  });
  t.after(() => site.close());
  const check = (p, local = true, ms) => stream.frameVerdict(site.url(p), local, ms);
  assert.deepEqual(await check('/deny'), { embeddable: false, reason: 'x-frame-options' });
  assert.deepEqual(await check('/same'), { embeddable: false, reason: 'x-frame-options' });
  assert.deepEqual(await check('/none'), { embeddable: false, reason: 'frame-ancestors' });
  assert.deepEqual(await check('/self'), { embeddable: false, reason: 'frame-ancestors' });
  assert.deepEqual(await check('/star'), { embeddable: true });
  assert.deepEqual(await check('/open'), { embeddable: true });
  assert.deepEqual(await check('/redir'), { embeddable: false, reason: 'x-frame-options' }, 'a redirect is followed');
  assert.deepEqual(await check('/head405'), { embeddable: false, reason: 'x-frame-options' }, 'a HEAD refused with 405 falls back to GET');
  assert.deepEqual(await check('/loop'), { embeddable: true }, 'more than three redirects gives up and lets the frame try');
  assert.deepEqual(await check('/slow', true, 300), { embeddable: true }, 'the time limit gives up and lets the frame try');
  assert.deepEqual(await check('/404'), { embeddable: true }, 'a missing page has no refusal');
  // Without the home-network rule the local server is not asked at all, and the answer is to let the frame try.
  const before = site.hits.length;
  assert.deepEqual(await check('/deny', false), { embeddable: true });
  assert.equal(site.hits.length, before, 'a blocked address is not fetched');
  assert.deepEqual(await stream.frameVerdict('ftp://example.com/', true), { embeddable: true }, 'a non-web address is not checked');
});

// ---- logs and the socket rules (no Chrome) --------------------------------------------------------------------

test('logs never carry typed text, pasted text, key names, or the query string of an address', async () => {
  const logs = [];
  const s = stream.create({ config: { home: tmp('anvil-stream-log-'), streamAllowLocal: false }, log: (m) => logs.push(m) });
  const ws = fakeWs();
  s.attach(ws, {}, { lan: false });
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'text', text: 'TYPEDSECRET' })));
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'paste', text: 'PASTEDSECRET' })));
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'key', kind: 'down', key: 'KEYSECRET', code: 'KeyS', mods: 0 })));
  ws.emit('message', Buffer.from('not json at all'));
  // A refused address: the answer is the reason, and the log keeps no part of the address.
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'open', url: 'http://127.0.0.1:9/?q=QUERYSECRET', w: 800, h: 600, q: 'med' })));
  await until(() => ws.closed, 'the refused socket closes');
  assert.equal(ws.closed.code, 4002);
  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0].t, 'err');
  const all = logs.join('\n');
  for (const secret of ['TYPEDSECRET', 'PASTEDSECRET', 'KEYSECRET', 'QUERYSECRET']) assert.ok(!all.includes(secret), `log has ${secret}`);
  await s.shutdown();
});

test('an address with a bad scheme or a home-network host is refused with words, and the socket closes with 4002', async () => {
  const s = stream.create({ config: { home: tmp('anvil-stream-refuse-'), streamAllowLocal: false }, log: () => {} });
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'http://192.168.0.10/']) {
    const ws = fakeWs();
    s.attach(ws, {}, { lan: false });
    ws.emit('message', Buffer.from(JSON.stringify({ t: 'open', url, w: 800, h: 600 })));
    await until(() => ws.closed, `refused ${url}`);
    assert.equal(ws.closed.code, 4002, url);
    assert.match(ws.sent[0].msg, /streamed|cannot/i, url);
  }
  // A typed message before any open does nothing at all: nothing is sent and nothing is closed.
  const idle = fakeWs();
  s.attach(idle, {}, { lan: false });
  idle.emit('message', Buffer.from(JSON.stringify({ t: 'text', text: 'hi' })));
  idle.emit('message', Buffer.from(JSON.stringify({ t: 'mouse', kind: 'down', x: 1, y: 1 })));
  await sleep(50);
  assert.equal(idle.sent.length, 0);
  assert.equal(idle.closed, null);
  idle.close(1000, '');
  await s.shutdown();
});

test('input that goes past the rate limit is dropped, and a flood closes the socket with 4003', async () => {
  const s = stream.create({ config: { home: tmp('anvil-stream-flood-'), streamAllowLocal: false }, log: () => {} });
  const ws = fakeWs();
  s.attach(ws, {}, { lan: false });
  const msg = Buffer.from(JSON.stringify({ t: 'wheel', x: 1, y: 1, dx: 0, dy: 0 }));
  for (let i = 0; i < 1600 && !ws.closed; i++) ws.emit('message', msg);
  assert.ok(ws.closed, 'the flood closes the socket');
  assert.equal(ws.closed.code, 4003);
  await s.shutdown();
});

test('a browser that cannot start gives the tab a message and closes it with 4002', { timeout: 60000 }, async () => {
  const s = stream.create({ config: { home: tmp('anvil-stream-nobrowser-'), streamAllowLocal: true, streamChrome: '/nonexistent/chrome-for-anvil' }, log: () => {} });
  const ws = fakeWs();
  s.attach(ws, {}, { lan: false });
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'open', url: 'http://127.0.0.1:9/', w: 800, h: 600 })));
  await until(() => ws.closed, 'the tab closes', 40000);
  assert.equal(ws.closed.code, 4002);
  assert.ok(ws.sent.some((m) => m.t === 'err'), 'the app is told why');
  assert.equal(s.status().running, false);
  assert.equal(s.status().tabs, 0);
  await s.shutdown();
});

// ---- the real Chrome (skipped when there is none) -------------------------------------------------------------

test('a DENY page is streamed: a picture arrives, a click, typed text, a key, copy and paste reach the page, and the browser keeps its flags and a private profile', { skip: SKIP_CHROME_RUN, timeout: 120000 }, async (t) => {
  const home = tmp('anvil-stream-home-');
  const logs = [];
  const s = stream.create({ config: { home, streamAllowLocal: true, streamChrome: CHROME }, log: (m) => logs.push(m) }, { idleMs: 60000, browserIdleMs: 2000 });
  const page = await denyPage();
  const front = await streamServer(s);
  t.after(async () => {
    await s.shutdown();
    await page.close();
    await front.close();
  });
  const c = client(front.port);
  await c.opened;
  c.send({ t: 'open', url: `${page.url('/')}?q=SECRETQUERY`, w: 800, h: 600, q: 'med' });
  // The first picture: a JPEG (FF D8 FF) of the viewport size.
  await until(() => c.frames.length > 0, 'the first picture');
  const first = Buffer.from(c.frames[0].data, 'base64');
  assert.deepEqual([...first.subarray(0, 3)], [0xff, 0xd8, 0xff], 'a JPEG');
  assert.equal(c.frames[0].w, 800);
  assert.equal(c.frames[0].h, 600);
  await until(() => s.evalForTest("document.readyState === 'complete' && !!document.getElementById('go')"), 'the page is loaded');

  // A click on the button sets the text.
  clickAt(c, 150, 130);
  await until(() => s.evalForTest("document.getElementById('out').textContent").then((v) => v === 'clicked'), 'the click reached the button');

  // A click in the text box, then typed text, a key, and a paste.
  clickAt(c, 150, 210);
  await sleep(200);
  c.send({ t: 'text', text: 'Hello' });
  await until(() => s.evalForTest("document.getElementById('name').value").then((v) => v === 'Hello'), 'typed text reached the box');
  c.send({ t: 'key', kind: 'down', key: 'Backspace', code: 'Backspace', mods: 0 });
  c.send({ t: 'key', kind: 'up', key: 'Backspace', code: 'Backspace', mods: 0 });
  await until(() => s.evalForTest("document.getElementById('name').value").then((v) => v === 'Hell'), 'Backspace reached the box');
  c.send({ t: 'paste', text: ' world' });
  await until(() => s.evalForTest("document.getElementById('name').value").then((v) => v === 'Hell world'), 'pasted text reached the box');

  // Copy: the selected text comes back to the app.
  await s.evalForTest("(() => { const r = document.createRange(); r.selectNodeContents(document.getElementById('out')); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); return 1; })()");
  c.send({ t: 'copy' });
  const clip = await until(() => c.msgs.find((m) => m.t === 'clip'), 'the copied text');
  assert.equal(clip.text, 'clicked');

  // A page that is not allowed is refused with words, and the page stays where it was.
  c.send({ t: 'nav', url: 'file:///etc/passwd' });
  await until(() => c.msgs.some((m) => m.t === 'err'), 'the refusal');

  // The browser: the headless flags, and its profile folder is private.
  const st = s.status();
  assert.equal(st.running, true);
  assert.ok(st.args.includes('--disable-gpu'));
  assert.ok(st.args.includes(`--user-data-dir=${path.join(home, 'stream-profile')}`));
  assert.equal(fs.statSync(path.join(home, 'stream-profile')).mode & 0o777, 0o700);
  // Nothing typed, pasted, pressed or copied, and no address query, is in the log.
  const all = logs.join('\n');
  for (const secret of ['Hello', 'world', 'SECRETQUERY', 'clicked', 'file:///']) assert.ok(!all.includes(secret), `log has ${secret}`);

  // The app closes its Anvil tab: the page is closed, and the browser stops after its short wait.
  c.send({ t: 'close' });
  await c.closed;
  await until(() => s.status().tabs === 0, 'the tab is closed');
  await until(() => !s.status().running, 'the browser stops after nothing is open', 20000);
});

// ---- the browser as its own user (root, and the anvil-stream user, needed) -------------------------------------------

// The processes in one browser's systemd unit, from its cgroup.
function unitPids(unit) {
  const cg = execFileSync('systemctl', ['show', '-p', 'ControlGroup', '--value', unit], { encoding: 'utf8' }).trim();
  return fs.readFileSync(path.join('/sys/fs/cgroup', cg, 'cgroup.procs'), 'utf8').split('\n').filter(Boolean).map(Number);
}
// The same, once the list stands still for half a second: a starting browser has helpers that end at once, and one of those could
// be gone before it is looked at.
async function settledPids(unit) {
  let last = '';
  let since = Date.now();
  await until(() => {
    const now = unitPids(unit).join();
    if (now !== last) { last = now; since = Date.now(); }
    return Date.now() - since > 500;
  }, 'the processes of the browser stand still');
  return last.split(',').map(Number);
}
// One field of /proc/<pid>/status (Uid's first number is the real uid).
function procField(pid, key) {
  const m = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
  return m ? m[1].trim() : '';
}
// The inode numbers of the TCP sockets that are listening on this machine (state 0A is LISTEN).
function listeningInodes() {
  const out = new Set();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    for (const line of fs.readFileSync(f, 'utf8').split('\n').slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length > 9 && c[3] === '0A') out.add(c[9]);
    }
  }
  return out;
}
// The inode numbers of the sockets one process holds open.
function socketsOf(pid) {
  const out = [];
  let fds = [];
  try {
    fds = fs.readdirSync(`/proc/${pid}/fd`);
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ESRCH') throw e;
    // the process ended meanwhile, so it holds nothing
  }
  for (const fd of fds) {
    try {
      const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
      if (m) out.push(m[1]);
    } catch (e) {
      // closed while it was read
    }
  }
  return out;
}
const idOf = (flag) => Number(execFileSync('id', [flag, STREAM_USER], { encoding: 'utf8' }).trim());
const mainPidOf = (unit) => Number(execFileSync('systemctl', ['show', '-p', 'MainPID', '--value', unit], { encoding: 'utf8' }).trim());
const nsOf = (pid) => fs.readlinkSync(`/proc/${pid}/ns/user`);

test('the browser runs as anvil-stream with its sandbox on: every process is that user, renderers have no new privileges and a seccomp filter, and no TCP port is open', { skip: SKIP_CHROME || SKIP_ROOT, timeout: 120000 }, async (t) => {
  const home = tmp('anvil-stream-user-');
  const s = stream.create({ config: { home, streamAllowLocal: true, streamChrome: CHROME }, log: () => {} }, { idleMs: 60000, browserIdleMs: 2000 });
  const page = await denyPage();
  const front = await streamServer(s);
  t.after(async () => {
    await s.shutdown();
    await page.close();
    await front.close();
  });
  const c = client(front.port);
  await c.opened;
  c.send({ t: 'open', url: page.url('/'), w: 640, h: 480, q: 'low' });
  await until(() => c.frames.length > 0, 'a picture');

  // The command line: the pipe for DevTools, no port, and the sandbox is not switched off.
  const st = s.status();
  assert.ok(st.unit, 'the browser runs in its own systemd unit');
  assert.ok(st.args.includes('--remote-debugging-pipe'));
  assert.ok(!st.args.some((a) => a.startsWith('--remote-debugging-port')), 'no DevTools port');
  assert.ok(!st.args.includes('--no-sandbox'), 'the sandbox is on');
  const main = mainPidOf(st.unit);
  assert.ok(main > 0, 'the browser has a main process');
  assert.ok(!fs.readFileSync(`/proc/${main}/cmdline`, 'utf8').includes('--no-sandbox'), 'the main process has no --no-sandbox');

  // Every process of the browser runs as the user, with no more privileges than that.
  const uid = idOf('-u');
  const pids = await settledPids(st.unit);
  assert.ok(pids.includes(main));
  for (const p of pids) {
    assert.equal(procField(p, 'Uid').split(/\s+/)[0], String(uid), `pid ${p} runs as ${STREAM_USER}`);
    assert.equal(procField(p, 'NoNewPrivs'), '1', `pid ${p} has no new privileges`);
  }
  // The renderers (the pages) are in a user namespace of their own, under a seccomp filter.
  const renderers = pids.filter((p) => fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('--type=renderer'));
  assert.ok(renderers.length > 0, 'a renderer is running');
  for (const r of renderers) {
    assert.equal(procField(r, 'Seccomp'), '2', `renderer ${r} has a seccomp filter`);
    assert.notEqual(nsOf(r), nsOf(main), `renderer ${r} is in its own user namespace`);
  }

  // The profile and home folders belong to the user and are private to it.
  for (const dir of [path.join(home, 'stream-profile'), path.join(home, 'stream-home')]) {
    const info = fs.statSync(dir);
    assert.equal(info.uid, uid, `${dir} belongs to ${STREAM_USER}`);
    assert.equal(info.mode & 0o777, 0o700, `${dir} is mode 700`);
  }

  // No TCP listener belongs to any process of the browser.
  const listening = listeningInodes();
  for (const p of unitPids(st.unit)) {
    for (const ino of socketsOf(p)) assert.ok(!listening.has(ino), `pid ${p} holds no listening TCP socket`);
  }
  c.ws.close();
  await c.closed;
});

test('the browser cannot see /root, /home, /opt/anvil or the rest of the data folder: a file under /root cannot be read from it', { skip: SKIP_CHROME || SKIP_ROOT, timeout: 120000 }, async (t) => {
  const home = tmp('anvil-stream-view-');
  const s = stream.create({ config: { home, streamAllowLocal: true, streamChrome: CHROME }, log: () => {} }, { idleMs: 60000, browserIdleMs: 2000 });
  const page = await denyPage();
  const front = await streamServer(s);
  // A secret under the home folder (mode 600), and a readable file beside it (mode 644). Both are removed at the end.
  const rootDir = fs.mkdtempSync(path.join(os.homedir(), 'anvil-stream-test-'));
  const secret = path.join(rootDir, 'secret.txt');
  const shared = path.join(rootDir, 'shared.txt');
  fs.writeFileSync(secret, 'ROOT-SECRET', { mode: 0o600 });
  fs.chmodSync(secret, 0o600);
  fs.writeFileSync(shared, 'ROOT-SHARED', { mode: 0o644 });
  fs.chmodSync(shared, 0o644);
  t.after(async () => {
    await s.shutdown();
    await page.close();
    await front.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  const c = client(front.port);
  await c.opened;
  c.send({ t: 'open', url: page.url('/'), w: 640, h: 480, q: 'low' });
  await until(() => c.frames.length > 0, 'a picture');
  const main = mainPidOf(s.status().unit);
  const uid = idOf('-u');
  const gid = idOf('-g');

  // The host itself: the user cannot read either file.
  assert.equal(fs.readFileSync(secret, 'utf8'), 'ROOT-SECRET', 'the file is there for root');
  for (const f of [secret, shared]) {
    const r = spawnSync('setpriv', [`--reuid=${uid}`, `--regid=${gid}`, '--clear-groups', 'cat', f], { encoding: 'utf8' });
    assert.notEqual(r.status, 0, `${STREAM_USER} cannot read ${f}`);
  }
  // Inside the browser's own view of the files: neither is there, even for root in that view.
  for (const f of [secret, shared]) {
    assert.equal(fs.existsSync(`/proc/${main}/root${f}`), false, `the browser cannot see ${f}`);
    const r = spawnSync('nsenter', ['--mount', `--target=${main}`, '--', 'cat', f], { encoding: 'utf8' });
    assert.notEqual(r.status, 0, `cat from the browser's view of ${f} fails`);
  }
  assert.deepEqual(fs.readdirSync(`/proc/${main}/root${os.homedir()}`), [], 'the home folder is empty in the browser\'s view');
  // /opt/anvil is hidden, but the browser program is still there (its own folder is shown read-only).
  assert.equal(fs.existsSync(`/proc/${main}/root${path.join(REPO_DIR, 'package.json')}`), false, 'the Anvil code is hidden');
  assert.equal(fs.existsSync(`/proc/${main}/root${'/opt/google/chrome'}`), true, 'the browser program is shown');
  // The data folder shows only the browser's own two folders.
  assert.deepEqual(fs.readdirSync(`/proc/${main}/root${home}`).sort(), ['stream-home', 'stream-profile'], 'the data folder shows only the browser folders');
  c.ws.close();
  await c.closed;
});

test('the 8-tab cap: a 9th streamed tab is refused with words, and a tab that closes frees its slot', { skip: SKIP_CHROME_RUN, timeout: 120000 }, async (t) => {
  const s = stream.create({ config: { home: tmp('anvil-stream-cap-'), streamAllowLocal: true, streamChrome: CHROME }, log: () => {} }, { idleMs: 60000, browserIdleMs: 2000 });
  const page = await denyPage();
  const front = await streamServer(s);
  t.after(async () => {
    await s.shutdown();
    await page.close();
    await front.close();
  });
  const open = async () => {
    const c = client(front.port);
    await c.opened;
    c.send({ t: 'open', url: page.url('/'), w: 400, h: 300, q: 'low' });
    return c;
  };
  const tabs = [];
  for (let i = 0; i < 8; i++) tabs.push(await open());
  await until(() => s.status().tabs === 8, 'eight tabs are open');

  const ninth = await open();
  const closed = await ninth.closed;
  assert.equal(closed.code, 4002, 'the ninth tab is refused');
  const err = ninth.msgs.find((m) => m.t === 'err');
  assert.ok(err && /8 streamed tabs are open/.test(err.msg), 'the app is told why');
  assert.equal(s.status().tabs, 8, 'still eight tabs');

  // One tab closes: its slot is free, and the next tab opens and streams.
  tabs[0].send({ t: 'close' });
  await until(() => s.status().tabs === 7, 'a closed tab frees its slot');
  const again = await open();
  await until(() => again.frames.length > 0, 'the tab that took the slot streams');
  assert.equal(s.status().tabs, 8);
  for (const c of [...tabs.slice(1), again]) c.ws.close();
});

test('without the browser user, root refuses to start the browser: the tab is closed with words and nothing runs', { skip: IS_ROOT ? false : SKIP_ROOT, timeout: 60000 }, async () => {
  const logs = [];
  const s = stream.create({ config: { home: tmp('anvil-stream-nouser-'), streamAllowLocal: true, streamChrome: CHROME }, log: (m) => logs.push(m) }, { streamUser: 'anvil-stream-no-such-user' });
  const ws = fakeWs();
  s.attach(ws, {}, { lan: false });
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'open', url: 'http://127.0.0.1:9/', w: 800, h: 600, q: 'med' })));
  await until(() => ws.closed, 'the tab closes');
  assert.equal(ws.closed.code, 4002);
  assert.ok(logs.some((m) => /is not set up/.test(m)), 'the log says the user is missing');
  assert.equal(s.status().running, false);
  await s.shutdown();
});

// ---- sessions: a dropped socket detaches its tab, a new socket resumes it, pings, hidden tabs, explicit close ---------------

// A page that counts up (a new number every 100 ms, so pictures keep coming) and is long enough to scroll. loadId is set once
// per load, so a reload shows up as a new one.
const COUNT_PAGE = `<!doctype html><title>Counting page</title><body style="margin:0;height:3000px;background:#135;color:#fff">
<div id="n" style="position:fixed;left:10px;top:10px;font:40px sans-serif">0</div>
<script>window.loadId = Math.random(); window.count = 0;
setInterval(() => { window.count += 1; document.getElementById('n').textContent = window.count; }, 100);</script>
</body>`;

describe('sessions: detach, resume, takeover, pings, hidden tabs and the explicit close', () => {
  // A stream service with the counting page on a local server, and the socket server in front of it.
  async function rig(t, opts = {}) {
    const s = stream.create({ config: { home: tmp('anvil-stream-session-'), streamAllowLocal: true, streamChrome: CHROME }, log: () => {} }, { browserIdleMs: 2000, detachMs: 60000, ...opts });
    const page = await serve((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(COUNT_PAGE);
    });
    const front = await streamServer(s);
    t.after(async () => {
      await s.shutdown();
      await page.close();
      await front.close();
    });
    return { s, page, front };
  }
  // Opens the counting page on a new socket, and waits for its session id and its first picture.
  async function openPage(r) {
    const c = client(r.front.port);
    await c.opened;
    c.send({ t: 'open', url: r.page.url('/'), w: 640, h: 480, q: 'low' });
    const sid = (await until(() => c.msgs.find((m) => m.t === 'session'), 'the session id')).sid;
    await until(() => c.frames.length > 0, 'a picture');
    return { c, sid };
  }
  // A new socket that asks to resume a session. Resolves with the socket and the answer (t: 'resume').
  async function resumeWith(r, sid) {
    const d = client(r.front.port);
    await d.opened;
    d.send({ t: 'open', url: r.page.url('/'), w: 640, h: 480, q: 'low', resume: sid });
    const answer = await until(() => d.msgs.find((m) => m.t === 'resume'), 'the resume answer');
    return { d, answer };
  }

  test('a dropped socket detaches the tab: the page keeps counting, and a new socket resumes it with no reload', { skip: SKIP_CHROME_RUN, timeout: 120000 }, async (t) => {
    const r = await rig(t);
    const { s } = r;
    const { c, sid } = await openPage(r);
    assert.match(sid, /^[0-9a-f]{32}$/, 'a session id of 16 random bytes, in hex');
    await until(() => s.evalForTest('window.count > 3'), 'the page is counting');
    await s.evalForTest('window.scrollTo(0, 400)');
    const [loadId, scrollY] = await s.evalForTest('[window.loadId, window.scrollY]');
    // The socket drops (it is not a close from the app): the tab is detached, and the page is not closed.
    c.ws.close();
    await c.closed;
    await until(() => s.status().detached === 1, 'the tab is detached');
    assert.equal(s.status().tabs, 1, 'the page is still open');
    const at = await s.evalForTest('window.count');
    await until(async () => (await s.evalForTest('window.count')) > at + 3, 'the page keeps counting with no app');
    // A new socket resumes the session: the same page (no reload), scrolled where it was, and a fresh picture.
    const { d, answer } = await resumeWith(r, sid);
    assert.equal(answer.ok, true);
    await until(() => d.frames.length > 0, 'a fresh picture after the resume');
    const [loadAfter, scrollAfter, n] = await s.evalForTest('[window.loadId, window.scrollY, window.count]');
    assert.equal(loadAfter, loadId, 'no reload');
    assert.equal(scrollAfter, scrollY, 'the scroll is kept');
    assert.ok(n > at, 'the counter goes on from where it was');
    assert.equal(s.status().detached, 0);
    d.send({ t: 'close' });
    await d.closed;
  });

  test('a second socket that resumes a live session takes it over: the old socket closes with 4004 and the page stays', { skip: SKIP_CHROME_RUN, timeout: 120000 }, async (t) => {
    const r = await rig(t);
    const { c, sid } = await openPage(r);
    const { d, answer } = await resumeWith(r, sid);
    assert.equal(answer.ok, true);
    const old = await c.closed;
    assert.equal(old.code, 4004, 'the old socket is taken over');
    await until(() => d.frames.length > 0, 'pictures on the new socket');
    await sleep(200);
    assert.equal(r.s.status().tabs, 1, 'the old socket closing did not close the page');
    assert.equal(r.s.status().detached, 0, 'the new socket has the page, so it is not detached');
    d.send({ t: 'close' });
    await d.closed;
  });

  test('an explicit close from the app closes the page at once, and its session cannot be resumed after that', { skip: SKIP_CHROME_RUN, timeout: 120000 }, async (t) => {
    const r = await rig(t);
    const { c, sid } = await openPage(r);
    c.send({ t: 'close' });
    const closed = await c.closed;
    assert.equal(closed.code, 1000);
    assert.equal(r.s.status().tabs, 0, 'the page is closed as soon as the app asks');
    const { answer } = await resumeWith(r, sid);
    assert.equal(answer.ok, false, 'a closed session is answered with ok false');
  });

  test('a detached tab closes when its detach time runs out, the browser stops, and the session is then gone', { skip: SKIP_CHROME_RUN, timeout: 120000 }, async (t) => {
    const r = await rig(t, { detachMs: 800, browserIdleMs: 400 });
    const { c, sid } = await openPage(r);
    c.ws.close();
    await c.closed;
    await until(() => r.s.status().tabs === 0, 'the detached tab closes when its time runs out', 10000);
    await until(() => !r.s.status().running, 'the browser stops', 20000);
    const { answer } = await resumeWith(r, sid);
    assert.equal(answer.ok, false, 'an expired session is answered with ok false');
  });

  test('a hidden tab sends no pictures while its page keeps running; shown again, it gets a fresh picture at once', { skip: SKIP_CHROME_RUN, timeout: 120000 }, async (t) => {
    const r = await rig(t);
    const { c } = await openPage(r);
    await until(() => c.frames.length > 2, 'pictures while shown');
    c.send({ t: 'vis', hidden: true });
    await sleep(300);
    const framesHidden = c.frames.length;
    const countHidden = await r.s.evalForTest('window.count');
    await sleep(1000);
    assert.ok((await r.s.evalForTest('window.count')) > countHidden + 5, 'the page keeps running while hidden');
    assert.ok(c.frames.length - framesHidden <= 1, `no pictures while hidden (got ${c.frames.length - framesHidden})`);
    c.send({ t: 'vis', hidden: false });
    await until(() => c.frames.length > framesHidden, 'a picture as soon as the tab is shown again', 5000);
    c.send({ t: 'close' });
    await c.closed;
  });

  test('a socket that stops answering pings is dropped, and its page is detached, not closed', { skip: SKIP_CHROME_RUN, timeout: 120000 }, async (t) => {
    const r = await rig(t, { pingMs: 40 });
    // The socket answers pings while its page comes up, then stops answering (fakeWs answers only when answerPings is set).
    const ws = fakeWs();
    ws.answerPings = true;
    r.s.attach(ws, {}, { lan: false });
    ws.emit('message', Buffer.from(JSON.stringify({ t: 'open', url: r.page.url('/'), w: 640, h: 480, q: 'low' })));
    await until(() => ws.sent.some((m) => m.t === 'session'), 'the page is up');
    ws.answerPings = false;
    await until(() => ws.closed, 'the silent socket is dropped');
    await until(() => r.s.status().detached === 1, 'its tab is detached');
    assert.equal(r.s.status().tabs, 1, 'the page is kept for a resume');
  });

  test('an unknown session id is answered with ok false, and the socket can still open a page fresh', async () => {
    const s = stream.create({ config: { home: tmp('anvil-stream-unknown-'), streamAllowLocal: false }, log: () => {} });
    const ws = fakeWs();
    s.attach(ws, {}, { lan: false });
    ws.emit('message', Buffer.from(JSON.stringify({ t: 'open', url: 'http://127.0.0.1:9/', w: 800, h: 600, q: 'med', resume: 'f'.repeat(32) })));
    const answer = await until(() => ws.sent.find((m) => m.t === 'resume'), 'the answer');
    assert.equal(answer.ok, false);
    assert.equal(ws.closed, null, 'the socket stays open');
    // The same socket opens a page fresh: the refused address closes it with 4002, as any fresh open of it would.
    ws.emit('message', Buffer.from(JSON.stringify({ t: 'open', url: 'http://127.0.0.1:9/', w: 800, h: 600, q: 'med' })));
    await until(() => ws.closed, 'the fresh open is answered');
    assert.equal(ws.closed.code, 4002);
    await s.shutdown();
  });

  test('the socket is pinged: one that answers stays open, and one that stops answering is dropped after two missed pings', async () => {
    const s = stream.create({ config: { home: tmp('anvil-stream-ping-'), streamAllowLocal: false }, log: () => {} }, { pingMs: 40 });
    const alive = fakeWs();
    alive.answerPings = true;
    const silent = fakeWs();
    s.attach(alive, {}, { lan: false });
    s.attach(silent, {}, { lan: false });
    await until(() => silent.closed, 'the silent socket is dropped');
    assert.equal(silent.closed.code, 1006);
    await sleep(200);
    assert.equal(alive.closed, null, 'the socket that answers stays open');
    alive.close(1000, '');
    await s.shutdown();
  });
});

// ---- the backend wiring: /stream, /api/web/embeddable and the guest server (a real server, no Chrome needed) ---

test('the real backend: /stream is the owner only and never on the guest server, and /api/web/embeddable applies the home-network rule', { skip: process.platform === 'win32' && 'Requires the Linux browser and audio service', timeout: 60000 }, async (t) => {
  const root = tmp('anvil-stream-backend-');
  const { start } = require('../server/index.js');
  const env = {
    PATH: process.env.PATH,
    ANVIL_HOME: path.join(root, 'home'),
    ANVIL_PORT: '0',
    ANVIL_TOKEN: TOKEN,
    ANVIL_TMUX_SOCKET: path.join(root, 'tmux.sock'),
    ANVIL_CLAUDE_BIN: FAKE_CLAUDE,
    ANVIL_WRAPPIT_BIN: STUB,
    ANVIL_WRAPPIT_PROJECTS: path.join(root, 'wrappit-projects.json'),
    ANVIL_CLAUDE_PROJECTS: path.join(root, 'claude-projects'),
    ANVIL_VOICE: 'off',
    ANVIL_USAGE: 'off',
    ANVIL_DOCS_SEED: 'off',
    ANVIL_MODELS: path.join(root, 'no-models'),
    ANVIL_GUEST_PORT: '0',
    ANVIL_TEST: '1',
  };
  // The shared browser is off on a fresh install, and /stream is refused then: this backend has it on.
  fs.mkdirSync(env.ANVIL_HOME, { recursive: true });
  fs.writeFileSync(path.join(env.ANVIL_HOME, 'settings.json'), JSON.stringify({ permissions: ALL_ON }));
  const handle = await start({ env, log: () => {} });
  t.after(async () => {
    await handle.close();
  });
  const port = handle.ctx.config.port;
  const guestPort = handle.ctx.config.guestPort;
  const page = await denyPage();
  t.after(() => page.close());
  const get = (p, headers = {}) => fetch(`http://127.0.0.1:${port}${p}`, { headers }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

  // The embeddable check: the owner's token, and a direct request from this machine is the home LAN, so the local page is asked.
  const q = `/api/web/embeddable?url=${encodeURIComponent(page.url('/'))}`;
  const direct = await get(q, { Authorization: `Bearer ${TOKEN}` });
  assert.equal(direct.status, 200);
  assert.deepEqual(direct.body, { embeddable: false, reason: 'x-frame-options', real: false });
  // The same request as the gateway relays it (it carries X-Anvil-Client) is not from the LAN: the page is not fetched.
  const hitsBefore = page.hits.length;
  const relayed = await get(q, { Authorization: `Bearer ${TOKEN}`, 'X-Anvil-Client': 'phone' });
  assert.deepEqual(relayed.body, { embeddable: true, real: false });
  assert.equal(page.hits.length, hitsBefore, 'a relayed request does not fetch a home-network address');
  // The app's quick check: no header is fetched, and a real site answers without any network.
  const quick = await get(`${q}&quick=1`, { Authorization: `Bearer ${TOKEN}` });
  assert.deepEqual(quick.body, { embeddable: true, real: false });
  assert.equal(page.hits.length, hitsBefore, 'a quick check does not fetch the page');
  const netflix = await get('/api/web/embeddable?url=' + encodeURIComponent('https://www.netflix.com/') + '&quick=1', { Authorization: `Bearer ${TOKEN}` });
  assert.deepEqual(netflix.body, { embeddable: false, reason: 'real-chrome', real: true });
  const noToken = await get(q);
  assert.equal(noToken.status, 401);

  // The websocket: no token, or the PM's token, is refused; the owner's token opens it.
  const refused = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/stream`);
    ws.on('unexpected-response', (req, res) => { res.resume(); resolve(res.statusCode); });
    ws.on('open', () => { ws.close(); resolve('opened'); });
    ws.on('error', () => resolve('error'));
  });
  assert.equal(refused, 401);
  const pmRefused = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/stream?token=${handle.ctx.pmToken}`);
    ws.on('unexpected-response', (req, res) => { res.resume(); resolve(res.statusCode); });
    ws.on('open', () => { ws.close(); resolve('opened'); });
    ws.on('error', () => resolve('error'));
  });
  assert.equal(pmRefused, 401);
  const c = client(port, `/stream?token=${TOKEN}`);
  await c.opened;
  c.send({ t: 'open', url: 'ftp://example.com/', w: 800, h: 600 });
  const closed = await c.closed;
  assert.equal(closed.code, 4002);
  assert.ok(c.msgs.some((m) => m.t === 'err'), 'a refused address is answered with words');

  // The guest server never takes /stream, with the owner's token or without it.
  const guest = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${guestPort}/stream?token=${TOKEN}`);
    ws.on('unexpected-response', (req, res) => { res.resume(); resolve(res.statusCode); });
    ws.on('open', () => { ws.close(); resolve('opened'); });
    ws.on('error', () => resolve('error'));
  });
  assert.notEqual(guest, 'opened');
});

// ---- sound: the Ogg reader, the status line, the fail-safe, and the isolation of the sound server (see server/stream-audio.js) ----

// Whether a command is on the path here (the sound server needs all of these; the tests that need them are skipped without).
const hasCmd = (name) => spawnSync('sh', ['-c', `command -v ${name}`]).status === 0;
const SOUND_TOOLS = ['pipewire', 'pipewire-pulse', 'wireplumber', 'dbus-daemon', 'ffmpeg', 'pw-link'];
const SKIP_SOUND = SOUND_TOOLS.every(hasCmd) ? false : `the sound server needs ${SOUND_TOOLS.join(', ')}`;
const SKIP_SOUND_RUN = SKIP_CHROME_RUN || SKIP_SOUND;
const FFMPEG_OPUS = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.5', '-c:a', 'libopus', '-f', 'ogg', 'pipe:1'], { maxBuffer: 1 << 20 });
const SKIP_OPUS = FFMPEG_OPUS.status === 0 && FFMPEG_OPUS.stdout.length > 0 ? false : 'no ffmpeg with libopus here';
// The desktop session's sound: this is only read (its node list) and listened to, never played into. Root reads it here.
const DESKTOP_RUN = '/run/user/1000';
const SKIP_DESKTOP = IS_ROOT && fs.existsSync(path.join(DESKTOP_RUN, 'pipewire-0')) && hasCmd('pw-record') && hasCmd('pw-dump')
  ? false
  : `no desktop sound session at ${DESKTOP_RUN} (or no pw-record and pw-dump)`;

// One Ogg page: the lacing table is given as segment lengths, and the page's CRC is set here.
function oggRaw(segs, body, { granule = 0, type = 0, serial = 1, seq = 0 } = {}) {
  const head = Buffer.alloc(27 + segs.length);
  head.write('OggS', 0);
  head[5] = type;
  head.writeBigInt64LE(BigInt(granule), 6);
  head.writeUInt32LE(serial, 14);
  head.writeUInt32LE(seq, 18);
  head[26] = segs.length;
  segs.forEach((n, i) => { head[27 + i] = n; });
  const page = Buffer.concat([head, body]);
  page.writeUInt32LE(audio.oggCrc(page), 22);
  return page;
}
// One Ogg page that holds whole packets: each packet is split into 255-byte segments, and a last segment under 255 ends it.
function oggPage(packets, opts) {
  const segs = [];
  for (const p of packets) {
    let left = p.length;
    while (left >= 255) { segs.push(255); left -= 255; }
    segs.push(left);
  }
  return oggRaw(segs, Buffer.concat(packets), opts);
}
const OPUS_HEAD_PACKET = Buffer.concat([Buffer.from('OpusHead'), Buffer.from([1, 2, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0])]);
const OPUS_TAGS_PACKET = Buffer.concat([Buffer.from('OpusTags'), Buffer.alloc(8)]);

test('Ogg reader: a real Opus file made by ffmpeg gives the OpusHead, the tags and the audio packets, and every page CRC is good', { skip: SKIP_OPUS }, () => {
  const got = [];
  const r = new audio.OggReader((data, granule) => got.push({ data, granule }));
  // Fed in small pieces, so a page is often split between two chunks.
  const file = FFMPEG_OPUS.stdout;
  for (let i = 0; i < file.length; i += 7) r.push(file.subarray(i, i + 7));
  assert.equal(r.bad, 0, 'no page fails its CRC');
  assert.equal(got[0].data.length, 19, 'the first packet is the 19-byte OpusHead');
  assert.equal(got[0].data.subarray(0, 8).toString('latin1'), 'OpusHead');
  assert.equal(got[1].data.subarray(0, 8).toString('latin1'), 'OpusTags');
  const audioPackets = got.slice(2);
  assert.ok(audioPackets.length >= 20, `about 25 packets for half a second of 20 ms frames, got ${audioPackets.length}`);
  for (let i = 1; i < got.length; i++) assert.ok(got[i].granule >= got[i - 1].granule || got[i].granule === -1, 'granules do not go back');
});

test('Ogg reader: junk before the first page is skipped, a page with a bad CRC is dropped, and a packet that runs over two pages is joined', () => {
  const got = [];
  const r = new audio.OggReader((data) => got.push(data));
  const p1 = Buffer.from('first packet');
  const p3 = Buffer.from('third');
  const long = Buffer.alloc(265, 7);
  const bad = oggPage([Buffer.from('lost packet')], { seq: 1 });
  bad[bad.length - 1] ^= 0xff;
  const stream = Buffer.concat([
    Buffer.from('junk, then no page here'),
    oggPage([OPUS_HEAD_PACKET], { seq: 0 }),
    oggPage([p1], { seq: 2 }),
    bad,
    // A packet of 265 bytes: 255 bytes on this page (the segment is full, so the packet goes on), 10 more on the next page.
    oggRaw([p3.length, 255], Buffer.concat([p3, long.subarray(0, 255)]), { seq: 3 }),
    oggRaw([10], long.subarray(255), { seq: 4, type: 1 }),
  ]);
  r.push(stream);
  assert.equal(r.bad, 1, 'the page with the bad CRC is counted and dropped');
  assert.equal(got.length, 4, 'the head, the first packet, the third and the long one');
  assert.equal(got[0].toString('latin1'), OPUS_HEAD_PACKET.toString('latin1'));
  assert.equal(got[1].toString(), 'first packet');
  assert.equal(got[2].toString(), 'third');
  assert.ok(got[3].equals(long), 'the long packet is joined back from its two pages');
});

test('the status line: unavailable means no sound at all; on means the head comes once, and packets come only after it', () => {
  // Unavailable: the Ogg bytes after the line are ignored, and ready says no.
  const off = new audio.AudioChannel();
  const offEvents = [];
  off.on('head', () => offEvents.push('head'));
  off.on('packet', () => offEvents.push('packet'));
  off.push(Buffer.from(`${audio.STATUS_OFF}\n`));
  off.push(oggPage([OPUS_HEAD_PACKET, OPUS_TAGS_PACKET, Buffer.from('audio')]));
  assert.equal(off.up, false);
  assert.equal(off.head, null);
  assert.deepEqual(offEvents, []);

  // No status line at all (the first bytes are Ogg): the sound is off too.
  const none = new audio.AudioChannel();
  none.push(oggPage([OPUS_HEAD_PACKET, OPUS_TAGS_PACKET, Buffer.from('audio')], { seq: 0 }));
  assert.equal(none.up, false);

  // On: the head comes once, packets come after it, and down ends the sound for good.
  const on = new audio.AudioChannel();
  const events = [];
  on.on('head', (h) => events.push(['head', h.length]));
  on.on('packet', (p) => events.push(['packet', p.data.length]));
  on.on('down', (why) => events.push(['down', why]));
  on.push(Buffer.from(`${audio.STATUS_ON}\n`));
  return Promise.all([none.ready, on.ready]).then(([noneReady, up]) => {
    assert.equal(up, true);
    on.push(oggPage([OPUS_HEAD_PACKET, OPUS_TAGS_PACKET], { seq: 0 }));
    on.push(oggPage([Buffer.from([0xfc, 1, 2, 3])], { seq: 1, granule: 960 }));
    on.push(oggPage([OPUS_HEAD_PACKET], { seq: 2 }));
    on.down('stopped');
    on.push(oggPage([Buffer.from([0xfc, 9])], { seq: 3 }));
    assert.deepEqual(events, [['head', 19], ['packet', 4], ['down', 'stopped']]);
    assert.equal(on.up, false);
    assert.equal(noneReady, false, 'with no status line, ready says no');
  });
});

test('a frame for the app: byte 0 is 0x01, bytes 1 to 8 the time as a float64, and the rest is the Opus packet', () => {
  const pkt = Buffer.from([0xfc, 0x01, 0x02]);
  const f = audio.frame(pkt, 1234.5);
  assert.equal(f[0], 0x01);
  assert.equal(f.readDoubleLE(1), 1234.5);
  assert.ok(f.subarray(9).equals(pkt));
  assert.equal(audio.stateOn(OPUS_HEAD_PACKET).head, OPUS_HEAD_PACKET.toString('base64'));
});

test('fail-safe: when the sound server cannot come up, the browser starts with --mute-audio and the status line says unavailable', { skip: process.platform === 'win32' && 'Requires the Linux browser and audio service', timeout: 60000 }, () => {
  // The real handoff and sound prelude, run with no sound tools on the path. A stand-in for Chrome writes its arguments.
  const dir = tmp('anvil-audio-failsafe-');
  const empty = path.join(dir, 'empty-path');
  fs.mkdirSync(empty);
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir);
  const out = path.join(dir, 'args.txt');
  const fakeChrome = path.join(dir, 'chrome.sh');
  fs.writeFileSync(fakeChrome, '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$OUT"\n', { mode: 0o755 });
  const r = spawnSync('/bin/sh', ['-c', audio.wrap(stream.PIPE_HANDOFF), fakeChrome, '--headless=new', '--remote-debugging-pipe'], {
    env: { PATH: empty, XDG_RUNTIME_DIR: runDir, HOME: dir, OUT: out },
    input: '',
    encoding: 'utf8',
    timeout: 50000,
  });
  assert.equal(r.status, 0, `the shell ran Chrome: ${r.stderr}`);
  assert.equal(r.stderr.split('\n')[0], audio.STATUS_OFF, 'the first line on the unit stderr says the sound is unavailable');
  const argv = fs.readFileSync(out, 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(argv, ['--headless=new', '--remote-debugging-pipe', '--mute-audio'], 'Chrome is muted, and gets no autoplay flag');
});

test('WirePlumber and the sound capture are started again when they do not do their work', { skip: process.platform === 'win32' && 'Requires the Linux browser and audio service', timeout: 60000 }, () => {
  // The real handoff and sound prelude with stand-ins for the sound tools. The first WirePlumber
  // gives the sink no port, the second one does. ffmpeg fails twice, then sends its bytes and ends the loop.
  const dir = tmp('anvil-audio-again-');
  const bin = path.join(dir, 'bin');
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(bin);
  fs.mkdirSync(runDir);
  const tool = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  tool('dbus-daemon', 'exit 0');
  tool('wireplumber', 'echo run >> "$PLUMBER"; [ "$(wc -l < "$PLUMBER")" -ge 2 ] && : > "$XDG_RUNTIME_DIR/ports"');
  tool('pipewire', ': > "$XDG_RUNTIME_DIR/pipewire-0"');
  tool('pipewire-pulse', 'mkdir -p "$XDG_RUNTIME_DIR/pulse"; : > "$XDG_RUNTIME_DIR/pulse/native"');
  tool('pw-link', '[ -e "$XDG_RUNTIME_DIR/ports" ] && echo anvil_sink:monitor_FL');
  tool('ffmpeg', 'echo run >> "$RUNS"; [ "$(wc -l < "$RUNS")" -lt 3 ] && exit 1; printf SOUND; kill "$PPID"');
  tool('chrome', 'exit 0');
  const runs = path.join(dir, 'runs.txt');
  const plumber = path.join(dir, 'plumber.txt');
  const r = spawnSync('/bin/sh', ['-c', audio.wrap(stream.PIPE_HANDOFF), path.join(bin, 'chrome')], {
    env: { PATH: `${bin}:/usr/bin:/bin`, XDG_RUNTIME_DIR: runDir, HOME: dir, RUNS: runs, PLUMBER: plumber },
    input: '',
    encoding: 'utf8',
    timeout: 50000,
  });
  assert.equal(r.stderr, `${audio.STATUS_ON}\nSOUND`, 'the status line, then the sound of the third start');
  assert.equal(fs.readFileSync(plumber, 'utf8'), 'run\nrun\n', 'WirePlumber was started twice');
  assert.equal(fs.readFileSync(runs, 'utf8'), 'run\nrun\nrun\n', 'ffmpeg was started three times');
});

// Passes the sound state to the app: the first status line, then the packets are kept apart from the text messages.
function soundClient(port, path = '/') {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  const msgs = [];
  const packets = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) packets.push(Buffer.from(data));
    else msgs.push(JSON.parse(String(data)));
  });
  ws.on('error', () => {});
  const closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: String(reason) })));
  const opened = new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, msgs, packets, closed, opened, send: (obj) => ws.send(JSON.stringify(obj)) };
}

// A page that plays a 440 Hz tone as soon as it loads (the browser's autoplay flag lets it, while the sound is on).
const TONE_PAGE = `<!doctype html><title>Tone page</title><body style="margin:0;background:#c33"><script>
const c = new AudioContext(); const o = c.createOscillator(); o.frequency.value = 440; o.connect(c.destination); o.start();
</script></body>`;
function tonePage() {
  return serve((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(TONE_PAGE);
  });
}

test('sound: a streamed tab that asks for it gets the stream start, then Opus packets carrying the tone', { skip: SKIP_SOUND_RUN, timeout: 120000 }, async (t) => {
  const home = tmp('anvil-audio-home-');
  const s = stream.create({ config: { home, streamAllowLocal: true, streamChrome: CHROME }, log: () => {} }, { idleMs: 60000, browserIdleMs: 2000 });
  const page = await tonePage();
  const front = await streamServer(s);
  t.after(async () => {
    await s.shutdown();
    await page.close();
    await front.close();
  });
  const c = soundClient(front.port);
  await c.opened;
  c.send({ t: 'open', url: page.url('/'), w: 800, h: 600, q: 'med' });
  await until(() => c.msgs.some((m) => m.t === 'frame'), 'the first picture', 30000);
  assert.equal(s.status().audio, true, 'the sound server is up on this machine');
  c.send({ t: 'audio', on: true });
  const start = await until(() => c.msgs.find((m) => m.t === 'audio' && m.state === 'on'), 'the stream start', 15000);
  assert.equal(start.codec, 'opus');
  assert.equal(start.rate, 48000);
  assert.equal(start.ch, 2);
  assert.ok(Buffer.from(start.head, 'base64').subarray(0, 8).equals(Buffer.from('OpusHead')), 'the head is an OpusHead');
  // Chrome takes a moment to start its sound, so the tone is judged on the packets after the first second of them.
  await until(() => c.packets.length >= 90, 'ninety sound packets', 15000);
  for (const p of c.packets.slice(0, 90)) assert.equal(p[0], 0x01, 'each packet starts with the 0x01 type');
  const when = c.packets[0].readDoubleLE(1);
  assert.ok(Math.abs(when - Date.now()) < 60000, 'the time is a Date.now millisecond time');
  // A silent 20 ms Opus frame is a few bytes, so the average over the last 40 packets says the packets carry sound.
  const last = c.packets.slice(-40);
  const avg = last.reduce((n, p) => n + p.length - 9, 0) / last.length;
  assert.ok(avg > 40, `the packets carry the tone (average payload ${avg.toFixed(0)} bytes)`);
  // Off: no more packets once the switch is off.
  c.send({ t: 'audio', on: false });
  await until(() => c.msgs.some((m) => m.t === 'audio' && m.state === 'off' && m.why === 'stopped'), 'the sound off message', 10000);
  await sleep(300);
  const after = c.packets.length;
  await sleep(1000);
  assert.equal(c.packets.length, after, 'no packets after the switch is off');
});

test('sound: the browser unit has no sound device and no desktop session folder; its sound folder is its own', { skip: SKIP_SOUND_RUN || SKIP_ROOT, timeout: 120000 }, async (t) => {
  const home = tmp('anvil-audio-iso-');
  const s = stream.create({ config: { home, streamAllowLocal: true, streamChrome: CHROME }, log: () => {} }, { idleMs: 60000, browserIdleMs: 2000 });
  const page = await tonePage();
  const front = await streamServer(s);
  t.after(async () => {
    await s.shutdown();
    await page.close();
    await front.close();
  });
  const c = soundClient(front.port);
  await c.opened;
  c.send({ t: 'open', url: page.url('/'), w: 800, h: 600, q: 'med' });
  await until(() => c.msgs.some((m) => m.t === 'frame'), 'the first picture', 30000);
  const unit = s.status().unit;
  assert.ok(unit, 'the browser runs in its own unit');
  const show = (prop) => execFileSync('systemctl', ['show', '-p', prop, '--value', unit], { encoding: 'utf8' }).trim();
  assert.equal(show('PrivateDevices'), 'yes', 'no device nodes, so no /dev/snd');
  assert.match(show('InaccessiblePaths'), /\/run\/user/, 'the desktop session folder is not reachable');
  const base = unit.replace(/\.service$/, '');
  assert.equal(show('RuntimeDirectory'), base, 'the sound folder is the unit\'s own runtime folder');
  const envs = show('Environment');
  assert.ok(envs.includes(`XDG_RUNTIME_DIR=/run/${base}`), 'the sound server looks only in that folder');
  assert.ok(envs.includes(`PULSE_SERVER=unix:/run/${base}/pulse/native`), 'Chrome uses only the private sound socket');
  assert.ok(!envs.includes('DBUS_SESSION_BUS_ADDRESS='), 'no desktop bus is in the environment');
  // The same confinement, probed from a fresh unit: the desktop session folder and sound devices are not listed.
  const probe = spawnSync('systemd-run', [
    '--pipe', '--wait', '--collect', '--quiet', `--unit=anvil-audio-probe-${process.pid}.service`,
    '-p', `User=${STREAM_USER}`, '-p', 'Group=' + STREAM_USER, '-p', 'PrivateTmp=yes', '-p', 'PrivateDevices=yes',
    '-p', 'ProtectHome=yes', '-p', 'InaccessiblePaths=/mnt /run/user -/run/pulse',
    '--', '/bin/sh', '-c', 'ls /run/user/ 2>&1; ls /dev/snd 2>&1; echo probe-done',
  ], { encoding: 'utf8', timeout: 60000 });
  assert.match(probe.stdout, /probe-done/, `the probe ran: ${probe.stderr}`);
  assert.ok(!/\b1000\b/.test(probe.stdout), 'the desktop session (uid 1000) is not listed');
  assert.ok(!/controlC|pcmC/.test(probe.stdout), 'no sound device is listed');
});

test('sound: while a streamed tab plays its tone, the desktop default sink receives nothing and the desktop graph does not change', { skip: SKIP_SOUND_RUN || SKIP_DESKTOP, timeout: 150000 }, async (t) => {
  const home = tmp('anvil-audio-desktop-');
  const s = stream.create({ config: { home, streamAllowLocal: true, streamChrome: CHROME }, log: () => {} }, { idleMs: 60000, browserIdleMs: 2000 });
  const page = await tonePage();
  const front = await streamServer(s);
  t.after(async () => {
    await s.shutdown();
    await page.close();
    await front.close();
  });
  const desktopEnv = { ...process.env, XDG_RUNTIME_DIR: DESKTOP_RUN };
  // The desktop's node names, read only. The probe's own recorder is left out of the comparison.
  const nodeNames = () => JSON.parse(execFileSync('pw-dump', [], { env: desktopEnv, encoding: 'utf8', timeout: 20000 }))
    .filter((o) => o.info && o.info.props && o.type && /Node/.test(o.type))
    .map((o) => o.info.props['node.name'])
    .filter((n) => n && n !== 'pw-record')
    .sort()
    .join('\n');
  const before = nodeNames();
  const c = soundClient(front.port);
  await c.opened;
  c.send({ t: 'open', url: page.url('/'), w: 800, h: 600, q: 'med' });
  await until(() => c.msgs.some((m) => m.t === 'frame'), 'the first picture', 30000);
  c.send({ t: 'audio', on: true });
  await until(() => c.msgs.some((m) => m.t === 'audio' && m.state === 'on'), 'the stream start', 15000);
  await until(() => c.packets.length >= 40, 'the tone packets', 15000);
  // Listen to the desktop's default sink for three seconds, with the tone playing in the streamed page.
  const wav = path.join(tmp('anvil-audio-listen-'), 'desktop.wav');
  const rec = spawn('pw-record', ['-P', 'stream.capture.sink=true', '--rate', '48000', '--channels', '2', '--format', 's16', wav], { env: desktopEnv, stdio: 'ignore' });
  await sleep(3000);
  rec.kill('SIGINT');
  await new Promise((resolve) => rec.once('exit', resolve));
  const after = nodeNames();
  assert.equal(after, before, 'the desktop graph has the same nodes as before the probe');
  // The WAV's samples: any sound on the desktop sink would show as a peak.
  const data = fs.readFileSync(wav);
  const at = data.indexOf('data');
  const samples = new Int16Array(data.buffer.slice(data.byteOffset + at + 8, data.byteOffset + data.length - ((data.length - at - 8) % 2)));
  let peak = 0;
  for (const v of samples) peak = Math.max(peak, Math.abs(v));
  assert.ok(samples.length > 1000, 'the probe recorded the desktop sink');
  assert.equal(peak, 0, `the desktop sink was silent (peak ${peak})`);
});

// ---- the real Chrome engine (server/stream-video.js): pure rules first, then headful Chrome on a private display ----------

// A tiny seeded random number generator, so the chunk sizes of a test are the same on every run.
function seeded(seed) {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    return x / 0x80000000;
  };
}

test('isRealSite: a host is a listed site or under one, case and a trailing dot do not matter; a look-alike and a bad address are not', () => {
  for (const u of ['https://netflix.com/', 'https://www.netflix.com/browse', 'https://WWW.Netflix.COM./', 'https://open.spotify.com/track/1', 'https://tv.apple.com/']) {
    assert.equal(video.isRealSite(u), true, `real: ${u}`);
  }
  for (const u of ['https://notnetflix.com/', 'https://netflix.com.evil.example/', 'https://example.com/netflix.com', 'https://spotify.com/', 'netflix.com', 'not a url', '']) {
    assert.equal(video.isRealSite(u), false, `not real: ${u}`);
  }
  // A list that is given is used instead of the defaults; a list that is not an array means the defaults.
  assert.equal(video.isRealSite('https://example.org/', ['example.org']), true);
  assert.equal(video.isRealSite('https://netflix.com/', ['example.org']), false);
  assert.equal(video.isRealSite('https://netflix.com/', 'netflix.com'), true, 'not an array: the defaults');
  assert.equal(video.DEFAULT_REAL_SITES.length, 10);
});

test('the config: the real sites default to the list, and ANVIL_STREAM_REAL_SITES replaces it with a comma list', () => {
  const dflt = config.load({ ANVIL_TOKEN: TOKEN }).streamRealSites;
  assert.deepEqual(dflt, video.DEFAULT_REAL_SITES);
  assert.deepEqual(config.load({ ANVIL_TOKEN: TOKEN, ANVIL_STREAM_REAL_SITES: ' Example.org, b.example ,' }).streamRealSites, ['example.org', 'b.example']);
});

test('the lines for the real engine are whole numbers only, in the exact words the helper reads', () => {
  assert.equal(video.runLine(1280, 720, 30, 4000), 'run 1280 720 30 4000\n');
  assert.equal(video.sizeLine(1000, 640), 'size 1000 640\n');
  assert.equal(video.STOP_LINE, 'stop\n');
  assert.equal(video.RELEASE_LINE, 'r\n');
  assert.equal(video.moveLine(12, 0), 'm 12 0\n');
  assert.equal(video.buttonLine('d', 3, 5, 6), 'd 3 5 6\n');
  assert.equal(video.buttonLine('u', 1, 5, 6), 'u 1 5 6\n');
  for (const bad of [[1280.5, 720, 30, 4000], ['1280', 720, 30, 4000], [NaN, 720, 30, 4000], [1280, Infinity, 30, 4000], [1280, 720, 0, 4000], [1280, 720, 30, -1], [1280, 720, 30]]) {
    assert.equal(video.runLine(...bad), null, `run refused: ${JSON.stringify(bad)}`);
  }
  assert.equal(video.sizeLine(1.5, 2), null);
  assert.equal(video.moveLine(1.5, 2), null);
  assert.equal(video.moveLine(-1, 2), null, 'no negative coordinates');
  assert.equal(video.buttonLine('x', 1, 1, 1), null);
  assert.equal(video.buttonLine('d', 4, 1, 1), null, 'only buttons 1 to 3');
  assert.equal(video.buttonLine('d', 1, '1', 1), null);
});

test('the XTest helper is Python 3 with no extra modules: it compiles in isolated mode', { skip: spawnSync('sh', ['-c', 'command -v python3']).status === 0 ? false : 'no python3' }, () => {
  const r = spawnSync('python3', ['-I', '-c', 'import sys; compile(sys.stdin.read(), "xinput.py", "exec")'], { input: video.XINPUT_PY, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!/\\/.test(video.XINPUT_PY), 'no backslashes in the helper (it sits in a template string)');
});

test('H264Splitter: a stream cut at random chunk edges gives back the same access units, with 3 and 4 byte start codes and the key flags', () => {
  const rnd = seeded(7);
  // Payload bytes are never zero, so no start code can hide in them.
  const payload = (n) => Buffer.from(Array.from({ length: n }, () => 1 + Math.floor(rnd() * 255)));
  const units = [];
  for (let i = 0; i < 60; i++) {
    const key = i % 7 === 0;
    const aud = i % 2 ? Buffer.from([0, 0, 0, 1, 0x09, 0xf0]) : Buffer.from([0, 0, 1, 0x09, 0x10]);
    const sps = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x67]), payload(12)]);
    const pps = Buffer.concat([Buffer.from([0, 0, 1, 0x68]), payload(4)]);
    const slice = Buffer.concat([Buffer.from([0, 0, 1, key ? 0x65 : 0x41]), payload(20 + Math.floor(rnd() * 200))]);
    units.push({ data: Buffer.concat([aud, sps, pps, slice]), key });
  }
  // Junk first, with start codes in it but no delimiter: it is dropped.
  const junk = Buffer.from([0x12, 0, 0, 1, 0x41, 0x55, 0, 0, 0, 1, 0x65, 0x66]);
  const stream = Buffer.concat([junk, ...units.map((u) => u.data)]);
  const got = [];
  const sp = new video.H264Splitter();
  sp.on('au', (au) => got.push(au));
  for (let at = 0; at < stream.length;) {
    const n = 1 + Math.floor(rnd() * 40);
    sp.push(stream.subarray(at, at + n));
    at += n;
  }
  // Every unit but the last is emitted when the next one's delimiter arrives; end() gives the last.
  assert.equal(got.length, 59);
  sp.end();
  assert.equal(got.length, 60);
  for (let i = 0; i < 60; i++) {
    assert.ok(got[i].data.equals(units[i].data), `unit ${i} has the same bytes`);
    assert.equal(got[i].key, units[i].key, `unit ${i} key flag`);
  }
});

test('H264Splitter: one byte at a time works too, and the bytes before the first delimiter are dropped', () => {
  const aud = Buffer.from([0, 0, 0, 1, 0x09, 0x10]);
  const idr = Buffer.from([0, 0, 1, 0x65, 0x11, 0x22]);
  const sps = Buffer.from([0, 0, 1, 0x67, 0x42]);
  const stream = Buffer.concat([Buffer.from([0, 0, 1, 0x41, 0x99]), aud, sps, idr, aud, Buffer.from([0, 0, 1, 0x41, 0x33])]);
  const got = [];
  const sp = new video.H264Splitter();
  sp.on('au', (au) => got.push(au));
  for (const b of stream) sp.push(Buffer.from([b]));
  sp.end();
  assert.equal(got.length, 2);
  assert.ok(got[0].data.equals(Buffer.concat([aud, sps, idr])), 'the first unit: its delimiter onward');
  assert.equal(got[0].key, true, 'an IDR slice makes a key');
  assert.ok(got[1].data.equals(Buffer.concat([aud, Buffer.from([0, 0, 1, 0x41, 0x33])])));
  assert.equal(got[1].key, false);
});

test('H264Splitter: an access unit over 8 MB is dropped, and the next one still comes', () => {
  const aud = Buffer.from([0, 0, 1, 0x09, 0x10]);
  const big = Buffer.alloc(video.AU_MAX + 10, 0x55);
  const small = Buffer.from([0, 0, 1, 0x65, 0x01, 0x02]);
  const got = [];
  const sp = new video.H264Splitter();
  sp.on('au', (au) => got.push(au));
  sp.push(Buffer.concat([aud, big]));
  sp.push(Buffer.concat([aud, small]));
  sp.push(aud);
  sp.end();
  assert.equal(got.length, 2, 'the big one is gone');
  assert.ok(got[0].data.equals(Buffer.concat([aud, small])));
  assert.ok(got[1].data.equals(aud));
});

test('frame: byte 0 is 2, byte 1 the key flag, bytes 2 to 9 the time as a float64, then the access unit', () => {
  const au = Buffer.from([0, 0, 1, 0x09, 0x10, 7]);
  const key = video.frame(au, true, 1234.5);
  assert.equal(key[0], 0x02);
  assert.equal(key[1], 1);
  assert.equal(key.readDoubleLE(2), 1234.5);
  assert.ok(key.subarray(10).equals(au));
  assert.equal(video.frame(au, false, 0)[1], 0);
  assert.equal(video.FRAME_VIDEO, 2);
});

test('the real shell is valid sh, starts Xvfb and the helper, and never names the headless or automation flags', { skip: process.platform === 'win32' && 'Requires the Linux browser and audio service' }, () => {
  const dir = tmp('anvil-real-sh-');
  const file = path.join(dir, 'shell.sh');
  const shell = stream.realShell();
  fs.writeFileSync(file, shell);
  const r = spawnSync('/bin/sh', ['-n', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, `sh -n: ${r.stderr}`);
  assert.match(shell, /Xvfb -displayfd 7 -extension GLX -screen 0 2560x1600x24/);
  assert.match(shell, /x11grab/);
  assert.match(shell, /exec "\$0" "\$@" "\$AUDIO_FLAG" 5>&-$/);
  assert.ok(!/--headless|--enable-automation|--remote-debugging-port/.test(shell));
});

test('the window resize in the prelude looks for the window for a while, and checks the size it got (with a retry)', { skip: process.platform === 'win32' && 'Requires the Linux browser and audio service' }, () => {
  const prelude = video.prelude(2560, 1600);
  // The search is retried: up to 40 times, 0.05 s apart, until a window is found.
  assert.match(prelude, /winsize\(\) \{/);
  assert.match(prelude, /-lt 40/);
  assert.match(prelude, /sleep 0\.05/);
  // After each resize the window's geometry is read back, and the resize is tried again (5 times at most) when it differs.
  assert.match(prelude, /xdotool getwindowgeometry --shell "\$WID"/);
  assert.match(prelude, /-lt 5/);
  assert.match(prelude, /s\/\^WIDTH=\/\/p/);
  assert.match(prelude, /s\/\^HEIGHT=\/\/p/);
  // The prelude is valid sh.
  const dir = tmp('anvil-prelude-sh-');
  const file = path.join(dir, 'prelude.sh');
  fs.writeFileSync(file, prelude);
  const r = spawnSync('/bin/sh', ['-n', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, `sh -n: ${r.stderr}`);
});

test('devNullCheck: a character device that everyone can read and write passes; anything else is refused with the words', () => {
  const dev = (mode, char = true) => ({ mode, isCharacterDevice: () => char });
  assert.equal(stream.devNullCheck(dev(0o20666)), null);
  assert.equal(stream.devNullCheck(dev(0o20644)), stream.DEV_NULL_WORDS, 'owner-only write: refused');
  assert.equal(stream.devNullCheck(dev(0o100666, false)), stream.DEV_NULL_WORDS, 'a regular file: refused');
  assert.equal(stream.devNullCheck(null), stream.DEV_NULL_WORDS, 'no stat: refused');
  assert.match(stream.DEV_NULL_WORDS, /^stream: \/dev\/null is not writable by the browser user \(it should be crw-rw-rw- root:root\)$/);
});

test('a launch that finds /dev/null unusable starts nothing: the tab is closed with that reason, for both engines', { timeout: 60000 }, async () => {
  const realStat = fs.statSync;
  const logs = [];
  const s = stream.create({ config: { home: tmp('anvil-stream-devnull-'), streamAllowLocal: true, streamChrome: '/nonexistent/chrome-for-anvil' }, log: (m) => logs.push(m) });
  // The stat of /dev/null is replaced for the duration of the test only (the device itself is not touched).
  fs.statSync = function statStub(p, ...rest) {
    if (p === '/dev/null') return { mode: 0o100644, isCharacterDevice: () => false };
    return realStat.call(fs, p, ...rest);
  };
  try {
    for (const engine of ['fast', 'real']) {
      const ws = fakeWs();
      s.attach(ws, {}, { lan: false });
      ws.emit('message', Buffer.from(JSON.stringify({ t: 'open', url: 'http://127.0.0.1:9/', w: 800, h: 600, q: 'med', engine })));
      await until(() => ws.closed, `the ${engine} tab closes`);
      assert.equal(ws.closed.code, 4002);
      assert.equal(ws.sent.find((m) => m.t === 'err').msg, stream.DEV_NULL_WORDS, `${engine}: the reason is the message`);
    }
  } finally {
    fs.statSync = realStat;
  }
  assert.ok(logs.includes(stream.DEV_NULL_WORDS), 'the log says why');
  assert.equal(s.status().running, false);
  assert.equal(s.status().real.running, false);
  await s.shutdown();
});

test('embeddable: a real site answers at once, quick or not, with no network; a quick check of any other site fetches nothing', async () => {
  const s = stream.create({ config: { home: tmp('anvil-stream-embed-'), streamAllowLocal: false }, log: () => {} });
  const real = { embeddable: false, reason: 'real-chrome', real: true };
  assert.deepEqual(await s.embeddable('https://www.netflix.com/watch/80', { quick: true }), real);
  assert.deepEqual(await s.embeddable('https://netflix.com/', {}), real);
  assert.deepEqual(await s.embeddable('https://example.com/', { quick: true }), { embeddable: true, real: false });
  await s.shutdown();
  // The list in the config is the one used.
  const custom = stream.create({ config: { home: tmp('anvil-stream-embed2-'), streamAllowLocal: false, streamRealSites: ['example.com'] }, log: () => {} });
  assert.deepEqual(await custom.embeddable('https://example.com/', { quick: true }), real);
  assert.deepEqual(await custom.embeddable('https://netflix.com/', { quick: true }), { embeddable: true, real: false });
  await custom.shutdown();
});

// ---- the real engine in a browser (skipped without Chrome, the display tools, or the browser user) -------------------------

const REAL_TOOLS = ['Xvfb', 'xauth', 'xdotool', 'ffmpeg', 'ffprobe', 'python3'];
const SKIP_REAL = SKIP_CHROME_RUN || (REAL_TOOLS.every((n) => spawnSync('sh', ['-c', `command -v ${n}`]).status === 0) ? false : `the real engine needs ${REAL_TOOLS.join(', ')}`);

// A page for the real engine: a button and a text box at known spots, and a record of every mouse press with whether the
// browser said it was trusted (a real event, not one a script made).
const REAL_PAGE = DENY_PAGE.replace('</body>', "<script>window.presses = []; addEventListener('mousedown', (e) => presses.push([e.isTrusted, e.clientX, e.clientY]));</script></body>");
function realPage() {
  return serve((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(REAL_PAGE);
  });
}

// A client for the real engine: its video pictures (binary, byte 0 = 2) are kept with their arrival times; the JSON messages
// and the JPEG frames are kept as client() keeps them.
function realClient(port, path = '/') {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  const msgs = [];
  const frames = [];
  const aus = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const b = Buffer.from(data);
      if (b[0] === 0x02) aus.push({ key: b[1] === 1, at: Date.now(), data: b.subarray(10) });
      return;
    }
    const m = JSON.parse(String(data));
    if (m.t === 'frame') frames.push(m);
    else msgs.push(m);
  });
  ws.on('error', () => {});
  const closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: String(reason) })));
  const opened = new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, msgs, frames, aus, closed, opened, send: (obj) => ws.send(JSON.stringify(obj)) };
}

test('real engine: the first picture is a key, pictures come at 20 a second or more, the H.264 plays at the asked size, and the page is not automation', { skip: SKIP_REAL, timeout: 150000 }, async (t) => {
  const dir = tmp('anvil-real-video-');
  const s = stream.create({ config: { home: dir, streamAllowLocal: true, streamChrome: CHROME }, log: () => {} }, { browserIdleMs: 2000 });
  const page = await realPage();
  const front = await streamServer(s);
  t.after(async () => {
    await s.shutdown();
    await page.close();
    await front.close();
  });
  const c = realClient(front.port);
  await c.opened;
  c.send({ t: 'open', url: page.url('/'), w: 800, h: 600, q: 'med', engine: 'real', h264: true });
  const engine = await until(() => c.msgs.find((m) => m.t === 'engine'), 'the engine answer');
  assert.deepEqual(engine, { t: 'engine', real: true, auto: false });
  await until(() => c.aus.length > 0, 'the first picture', 60000);
  assert.equal(c.aus[0].key, true, 'the first picture is a key picture');

  // The rate of pictures over two seconds, from their arrival times.
  await sleep(500);
  const n0 = c.aus.length;
  const t0 = Date.now();
  await sleep(2000);
  const secs = (Date.now() - t0) / 1000;
  const rate = (c.aus.length - n0) / secs;
  console.log(`real engine: ${c.aus.length} pictures so far, ${rate.toFixed(1)} a second over ${secs.toFixed(1)} s, ${c.aus.filter((a) => a.key).length} key`);
  assert.ok(rate >= 20, `at least 20 pictures a second (got ${rate.toFixed(1)})`);

  // The pictures are H.264 at the asked size, as ffprobe reads them.
  const file = path.join(dir, 'capture.h264');
  fs.writeFileSync(file, Buffer.concat(c.aus.map((a) => a.data)));
  const probe = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim();
  assert.equal(probe, 'h264,800,600', 'ffprobe reads H.264 at 800 x 600');

  // Not automation: the page sees no webdriver, and the flags are the kiosk ones.
  assert.equal(await s.evalForTest('navigator.webdriver'), false);
  const st = s.status().real;
  assert.equal(st.running, true);
  assert.equal(st.video, true, 'the capture is connected');
  assert.ok(st.aus >= c.aus.length, 'the browser counts its pictures');
  assert.ok(st.args.includes('--kiosk'));
  assert.ok(st.args.includes('--force-device-scale-factor=1'), 'the device scale is 1: X pixels are CSS pixels');
  assert.ok(st.args.includes('--disable-blink-features=AutomationControlled'));
  assert.ok(!st.args.some((a) => /^--(headless|enable-automation|remote-debugging-port)/.test(a)), 'no headless, automation or port flags');
  assert.ok(st.args.includes(`--user-data-dir=${path.join(dir, 'stream-profile-real')}`));
  assert.equal(fs.statSync(path.join(dir, 'stream-profile-real')).mode & 0o777, 0o700);

  // A resize: the window and the page follow.
  c.send({ t: 'resize', w: 1000, h: 640 });
  await until(() => s.evalForTest('innerWidth').then((v) => v === 1000), 'the page is 1000 wide', 20000);

  // A second real tab while this one is attached is refused, with the words, and this one keeps its pictures.
  const before = c.aus.length;
  const c2 = realClient(front.port);
  await c2.opened;
  c2.send({ t: 'open', url: page.url('/'), w: 640, h: 480, q: 'low', engine: 'real', h264: true });
  const refused = await c2.closed;
  assert.equal(refused.code, 4002, 'the second real tab is refused');
  assert.match(c2.msgs.find((m) => m.t === 'err').msg, /Real Chrome is already streaming in another tab/);
  await until(() => c.aus.length > before + 10, 'the first tab keeps its pictures');

  // A fast tab opens at the same time, and gets its JPEG frames.
  const f = client(front.port);
  await f.opened;
  f.send({ t: 'open', url: page.url('/'), w: 400, h: 300, q: 'low', engine: 'fast' });
  await until(() => f.frames.length > 0, 'the fast tab gets a picture', 60000);
  assert.deepEqual([...Buffer.from(f.frames[0].data, 'base64').subarray(0, 3)], [0xff, 0xd8, 0xff], 'a JPEG');
  assert.equal(s.status().running, true, 'the fast browser runs');
  assert.equal(s.status().real.running, true, 'the real browser still runs');
  f.send({ t: 'close' });
  await f.closed;
  c.send({ t: 'close' });
  await c.closed;
  await until(() => s.status().tabs === 0, 'every tab is closed');
});

test('real engine input: a mouse press reaches the page as a trusted click at the spot, and text sent after a click reaches the box', { skip: SKIP_REAL, timeout: 150000 }, async (t) => {
  const s = stream.create({ config: { home: tmp('anvil-real-input-'), streamAllowLocal: true, streamChrome: CHROME }, log: () => {} }, { browserIdleMs: 2000 });
  const page = await realPage();
  const front = await streamServer(s);
  t.after(async () => {
    await s.shutdown();
    await page.close();
    await front.close();
  });
  const c = realClient(front.port);
  await c.opened;
  c.send({ t: 'open', url: page.url('/'), w: 800, h: 600, q: 'med', engine: 'real', h264: true });
  await until(() => c.aus.length > 0 || c.frames.length > 0, 'a picture', 60000);
  await until(() => s.evalForTest("document.readyState === 'complete' && !!document.getElementById('go')"), 'the page is loaded');

  // A click on the button: the page records a trusted press near the sent spot, and the button's handler runs.
  clickAt(c, 150, 130);
  await until(() => s.evalForTest('presses.length > 0'), 'the press reached the page', 10000);
  const [trusted, x, y] = await s.evalForTest('presses[0]');
  assert.equal(trusted, true, 'the press is a trusted event');
  assert.ok(Math.abs(x - 150) <= 3 && Math.abs(y - 130) <= 3, `the press is about where it was sent (${x}, ${y})`);
  await until(() => s.evalForTest("document.getElementById('out').textContent").then((v) => v === 'clicked'), 'the click reached the button');

  // A click in the text box, then typed text and a key: the text is in the box in order.
  clickAt(c, 150, 210);
  await sleep(200);
  c.send({ t: 'text', text: 'Hello' });
  await until(() => s.evalForTest("document.getElementById('name').value").then((v) => v === 'Hello'), 'typed text reached the box after the click');
  c.send({ t: 'key', kind: 'down', key: 'Backspace', code: 'Backspace', mods: 0 });
  c.send({ t: 'key', kind: 'up', key: 'Backspace', code: 'Backspace', mods: 0 });
  await until(() => s.evalForTest("document.getElementById('name').value").then((v) => v === 'Hell'), 'Backspace reached the box');

  c.send({ t: 'close' });
  await c.closed;
  await until(() => !s.status().real.running, 'the real browser stops after nothing is open', 20000);
});

// Clicks (send) and waits for the page to record the press: returns where the page saw it, and checks it was a trusted event.
async function pressFor(s, send) {
  const n = await s.evalForTest('presses.length');
  send();
  await until(() => s.evalForTest(`presses.length > ${n}`), 'the press reached the page', 10000);
  const [trusted, x, y] = await s.evalForTest('presses[presses.length - 1]');
  assert.equal(trusted, true, 'the press is a trusted event');
  return { x, y };
}

test('real engine input: clicks land at the far right and bottom, after a grow resize, and when the picture space differs', { skip: SKIP_REAL, timeout: 240000 }, async (t) => {
  const s = stream.create({ config: { home: tmp('anvil-real-far-'), streamAllowLocal: true, streamChrome: CHROME }, log: () => {} }, { browserIdleMs: 2000 });
  const page = await realPage();
  const front = await streamServer(s);
  t.after(async () => {
    await s.shutdown();
    await page.close();
    await front.close();
  });
  // One tab, with H.264 or with JPEG: opened at 1280 x 800, grown to 1500 x 734, then clicked at the far right, at the far bottom
  // right, and in the middle. Then a click whose picture is 3000 x 1468 (the app's picture is twice the window) lands at 1480, 20.
  async function checkTab(h264) {
    const c = realClient(front.port);
    await c.opened;
    c.send({ t: 'open', url: page.url('/'), w: 1280, h: 800, q: 'med', engine: 'real', h264 });
    await until(() => (h264 ? c.aus.length : c.frames.length) > 0, 'a picture', 60000);
    await until(() => s.evalForTest("document.readyState === 'complete' && !!document.getElementById('go')"), 'the page is loaded');
    c.send({ t: 'resize', w: 1500, h: 734 });
    await until(() => s.evalForTest('innerWidth').then((v) => v === 1500), 'the page is 1500 wide', 20000);
    // A JPEG picture at the new size is the one the server maps the picture-space click to.
    if (!h264) await until(() => c.frames.some((f) => f.w === 1500 && f.h === 734), 'a JPEG picture at the new size', 20000);
    const label = h264 ? 'H.264' : 'JPEG';
    for (const [x, y] of [[1480, 20], [1480, 714], [750, 367]]) {
      const at = await pressFor(s, () => clickAt(c, x, y));
      assert.ok(Math.abs(at.x - x) <= 2 && Math.abs(at.y - y) <= 2, `${label}: a click at ${x}, ${y} lands there (${at.x}, ${at.y})`);
    }
    const far = await pressFor(s, () => clickAt(c, 2960, 40, { pw: 3000, ph: 1468 }));
    assert.ok(Math.abs(far.x - 1480) <= 2 && Math.abs(far.y - 20) <= 2, `${label}: a click at 2960, 40 of a 3000 x 1468 picture lands at 1480, 20 (${far.x}, ${far.y})`);
    c.send({ t: 'close' });
    await c.closed;
    await until(() => !s.status().real.running, 'the real browser stops', 20000);
  }
  await checkTab(true);
  await checkTab(false);
});

test('real engine without H.264: the pictures are JPEG frames, no capture connects, and a tab whose decoder fails goes on with JPEG', { skip: SKIP_REAL, timeout: 150000 }, async (t) => {
  const s = stream.create({ config: { home: tmp('anvil-real-jpeg-'), streamAllowLocal: true, streamChrome: CHROME }, log: () => {} }, { browserIdleMs: 2000 });
  const page = await realPage();
  const front = await streamServer(s);
  t.after(async () => {
    await s.shutdown();
    await page.close();
    await front.close();
  });
  // Without H.264 from the start: JPEG frames only.
  const c = realClient(front.port);
  await c.opened;
  c.send({ t: 'open', url: page.url('/'), w: 640, h: 480, q: 'low', engine: 'real', h264: false });
  await until(() => c.frames.length > 0, 'a JPEG picture', 60000);
  assert.deepEqual([...Buffer.from(c.frames[0].data, 'base64').subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.equal(c.frames[0].w, 640);
  assert.equal(c.frames[0].h, 480);
  assert.equal(c.aus.length, 0, 'no video pictures');
  assert.equal(s.status().real.video, false, 'no capture connection');
  c.send({ t: 'close' });
  await c.closed;
  await until(() => !s.status().real.running, 'the real browser stops', 20000);

  // With H.264 at first, a decoder failure ('novideo') moves the tab to JPEG frames, and the pictures stop being video.
  const d = realClient(front.port);
  await d.opened;
  d.send({ t: 'open', url: page.url('/'), w: 640, h: 480, q: 'low', engine: 'real', h264: true });
  await until(() => d.aus.length > 0, 'the first video picture', 60000);
  d.send({ t: 'novideo' });
  await until(() => d.frames.length > 0, 'JPEG pictures after novideo', 20000);
  await sleep(500);
  const videoAfter = d.aus.length;
  await sleep(800);
  assert.equal(d.aus.length, videoAfter, 'no more video pictures after novideo');
  d.send({ t: 'close' });
  await d.closed;
});
