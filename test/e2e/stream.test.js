'use strict';
// Streamed web tab end-to-end test (part of npm run e2e). The web client runs in Playwright's Chromium, through the same chain as
// test/e2e/web.test.js: a stand-in for nginx (https, /anvil/ only, Basic auth, the proxy secret), the real gateway (server/web.js),
// and the mock backend, which runs the real server/stream.js for the streamed tabs. The site is a page on 127.0.0.1 that refuses
// frames (X-Frame-Options: DENY), so the tab streams it from the headless Chrome on this machine.
// Run: cd /opt/anvil && xvfb-run -a -s '-screen 0 1600x1000x24' node --test --test-concurrency=1 test/e2e/stream.test.js
// The sound, the hidden-tab keepalive and the reconnect: a page that plays a 440 Hz tone every two seconds (it flashes red for each
// tone and reports it), with a turning box and a counter, so the test can hear the sound in the app, see the picture, and tell the
// same page is still running after the socket is cut. Screenshots go to /tmp/anvil-e2e/stream-*.png.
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
const { chromium } = require('playwright');
const { create } = require('./mock-backend');
const { start: startGateway } = require('../../server/web.js');

const SHOTS = '/tmp/anvil-e2e';
const DESK = { width: 1500, height: 950 };
const PHONE = { width: 390, height: 844 };
const USER = 'owner';
const PASSWORD = crypto.randomBytes(12).toString('hex');
const BASIC = 'Basic ' + Buffer.from(`${USER}:${PASSWORD}`).toString('base64');
const MASTER = 'master-' + crypto.randomBytes(16).toString('hex');
const WEB_TOKEN = crypto.randomBytes(32).toString('hex');
const PROXY_SECRET = crypto.randomBytes(32).toString('hex');
const OWNER = 'owner@example.test';
const CHROME_FOR_STREAM = process.env.ANVIL_STREAM_CHROME || '/usr/bin/google-chrome';
// The real Chrome test's own browser: Google Chrome itself, so its H.264 decoder is there for WebCodecs.
const REAL_BROWSER = '/usr/bin/google-chrome';
const LABEL = 'Streamed from your home PC';

let mock, gw, gwPort = 0, standin, tlsDir, caPem, browser, site, streamHome;
const pageErrors = [];
const openContexts = new Set();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 20000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(100);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, name), animations: 'disabled' });
const pageUrl = () => `${standin.origin}/anvil/app/renderer/`;

// The site a streamed tab shows: a button that sets text and reports the click, and a text box that reports what is typed.
// It refuses frames (DENY), so the Anvil page cannot show it and the tab streams it instead. A plain page allows frames.
const DENY_HTML = `<!doctype html><title>Denied page</title><body style="margin:0;background:#c33">
<button id="go" style="position:absolute;left:100px;top:100px;width:200px;height:60px" onclick="document.getElementById('out').textContent='clicked'; post({kind:'click'})">Go</button>
<div id="out" style="position:absolute;left:100px;top:300px">none</div>
<input id="name" style="position:absolute;left:100px;top:200px;width:200px" oninput="post({kind:'input', value:this.value})">
<script>function post(o){fetch('/event',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(o)});}</script>
</body>`;
// The plain page has a button too (it reports a click like the refusing page's button does), for the real Chrome test on the green page.
const PLAIN_HTML = `<!doctype html><title>Plain page</title><body style="margin:0;background:#2a6"><p style="margin:40px">Plain page that allows frames</p>
<button style="position:absolute;left:100px;top:100px;width:200px;height:60px" onclick="fetch('/event',{method:'POST',body:JSON.stringify({kind:'click'})})">Go</button>
<script>addEventListener('mousedown', function (e) { fetch('/event', {method:'POST', body: JSON.stringify({kind:'press', x: e.clientX, y: e.clientY})}); });</script></body>`;
// A page for the sound tests: a tone every two seconds, a red flash while each tone plays (the tone's start time is reported), a
// turning box so the picture keeps changing, a tick every half second (its id, a counter and its scroll position) and the scroll.
const LIVE_HTML = `<!doctype html><title>Live page</title>
<style>@keyframes spin { to { transform: rotate(360deg); } }</style>
<body style="margin:0;background:#222;height:3000px">
<div style="position:absolute;left:300px;top:200px;width:80px;height:80px;background:#fc0;animation:spin 1s linear infinite"></div>
<script>
var id = Math.random().toString(36).slice(2), n = 0, ctx = null;
function post(o) { fetch('/event', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o) }).catch(function () {}); }
function tone() {
  var at = Date.now();
  try {
    ctx = ctx || new AudioContext();
    var osc = ctx.createOscillator(), g = ctx.createGain();
    osc.frequency.value = 440; g.gain.value = 0.3;
    osc.connect(g); g.connect(ctx.destination);
    osc.start(); osc.stop(ctx.currentTime + 0.8);
    document.body.style.background = '#d22';
    setTimeout(function () { document.body.style.background = '#222'; }, 800);
    post({ kind: 'tone', at: at });
  } catch (e) { post({ kind: 'tone-error', msg: String(e) }); }
}
setInterval(tone, 2000);
setInterval(function () { post({ kind: 'tick', id: id, n: ++n, y: Math.round(scrollY) }); }, 500);
addEventListener('scroll', function () { post({ kind: 'scroll', y: Math.round(scrollY) }); });
</script></body>`;
// The site on 127.0.0.1: /deny refuses frames, /plain allows them, /live is the tone page, /event records what the page reported.
function startSite() {
  const events = [];
  const srv = http.createServer((req, res) => {
    if (req.url === '/event' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        try { events.push(JSON.parse(body)); } catch { /* not JSON */ }
        res.writeHead(204);
        res.end();
      });
      return undefined;
    }
    if (req.url.startsWith('/deny')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' });
      return res.end(DENY_HTML);
    }
    if (req.url.startsWith('/plain')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(PLAIN_HTML);
    }
    if (req.url.startsWith('/live')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' });
      return res.end(LIVE_HTML);
    }
    res.writeHead(404);
    return res.end();
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({
        port,
        events,
        deny: `http://127.0.0.1:${port}/deny?x=1`,
        plain: `http://127.0.0.1:${port}/plain`,
        live: `http://127.0.0.1:${port}/live`,
        close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(() => r()); }),
      });
    });
  });
}

// Makes a self-signed certificate for 127.0.0.1 in a temp folder, with openssl. Returns the key and cert.
function makeCert() {
  tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-stream-e2e-tls-'));
  const key = path.join(tlsDir, 'key.pem');
  const cert = path.join(tlsDir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert,
  ], { stdio: 'ignore' });
  caPem = fs.readFileSync(cert);
  return { key: fs.readFileSync(key), cert: caPem };
}

// The Chromium this repo's Playwright was asked to use (see web.test.js): build 1234 when it is in the cache.
function chromePath() {
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');
  const old = path.join(cache, 'chromium-1234', 'chrome-linux64', 'chrome');
  return fs.existsSync(old) ? old : undefined;
}

// Stands in for nginx on example.com: /anvil/ only, Basic auth on every request and upgrade, the /anvil prefix taken off, and
// the proxy secret set. Websocket upgrades are piped through as raw sockets.
function startStandIn(tls, getGatewayPort) {
  const realm = { 'WWW-Authenticate': 'Basic realm="Lars"' };
  const sockets = new Set();
  // The websocket upgrades that are piped through, with their paths, so a test can cut the streaming ones.
  const upgrades = new Map();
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
    upgrades.set(socket, target.split('?')[0]);
    socket.on('close', () => upgrades.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port,
        origin: `https://127.0.0.1:${port}`,
        // Cuts the streamed-tab sockets (the app's own sockets are left alone): the app sees a drop and reconnects by itself.
        dropStreams: () => {
          for (const [s, p] of upgrades) if (p === '/stream') s.destroy();
        },
        close: () => {
          for (const s of sockets) s.destroy();
          server.close();
        },
      });
    });
  });
}

// One page of the web client, in its own browser context (Basic auth for the stand-in, self-signed certificate trusted).
async function openPage(label, ctxOpts = {}, br = browser) {
  const ctx = await br.newContext({
    ignoreHTTPSErrors: true,
    httpCredentials: { username: USER, password: PASSWORD, origin: standin.origin },
    ...ctxOpts,
  });
  openContexts.add(ctx);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(`${label}: ${e.message}`));
  await page.goto(pageUrl(), { waitUntil: 'load' });
  return { ctx, page };
}

// The website tab for a URL, made the way the owner makes one: + > Website, the address, Enter.
async function newWebTab(pg, url) {
  await pg.locator('#btn-new-tab').click();
  await pg.locator('#nt-web').click();
  await pg.locator('#web-url').fill(url);
  await pg.locator('.modal button[type=submit]').click();
}

// The visible website view (there is one at a time).
const visibleView = (pg) => pg.locator('.web-view:not(.hidden)');

// The colour of the canvas at a corner the test pages leave to their background (opaque, or null when nothing is drawn yet).
const cornerColour = (pg) => pg.evaluate(() => {
  const c = document.querySelector('.web-view:not(.hidden) .web-canvas');
  if (!c || !c.width || !c.height) return null;
  const d = c.getContext('2d').getImageData(20, 20, 1, 1).data;
  return d[3] === 255 ? [d[0], d[1], d[2]] : null;
});
// The red page (the site that refuses frames) and the green page (the plain one) are on the canvas.
const redPageShows = async (pg) => { const p = await cornerColour(pg); return !!p && p[0] > 150 && p[1] < 120; };
const greenPageShows = async (pg) => { const p = await cornerColour(pg); return !!p && p[1] > 120 && p[0] < 90; };

// The sound and picture counters of the app (window.__streamAudio and window.__streamPicture, see webstream.js).
const hooks = (pg) => pg.evaluate(() => ({
  audioFrames: window.__streamAudio.frames,
  decoded: window.__streamAudio.decoded,
  peak: window.__streamAudio.peak,
  ctxState: window.__streamAudio.ctxState,
  pictures: window.__streamPicture.frames,
}));
// What the live page reported, as the site recorded it.
const ticksSeen = () => site.events.filter((e) => e.kind === 'tick');
const tonesSeen = () => site.events.filter((e) => e.kind === 'tone');
const lastTick = () => ticksSeen().slice(-1)[0];
// Makes the Anvil page think its window is hidden, or shown again, the way a browser does: document.hidden changes and
// visibilitychange fires.
const setPageHidden = (pg, hidden) => pg.evaluate((h) => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);
// A click on the picture, which is the first gesture: the app starts the sound with it. Waits until the sound is running.
async function startSoundByClick(pg) {
  await visibleView(pg).locator('.web-canvas').click({ position: { x: 600, y: 400 } });
  await until(() => hooks(pg).then((h) => h.ctxState === 'running'), 'the sound is running after the click', 15000);
}

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  streamHome = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-stream-e2e-home-'));
  mock = await create({ token: MASTER }).listen();
  const tls = makeCert();
  standin = await startStandIn(tls, () => gwPort);
  site = await startSite();
  gw = await startGateway({
    webToken: WEB_TOKEN,
    proxySecret: PROXY_SECRET,
    ownerLogin: OWNER,
    backendUrl: mock.url,
    masterToken: MASTER,
    whois: async (ip) => (ip === '127.0.0.1' ? OWNER : null),
    log: () => {},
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
  for (const c of openContexts) await c.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (gw) await gw.close();
  if (standin) standin.close();
  if (site) await site.close();
  if (mock) await mock.close();
  if (tlsDir) fs.rmSync(tlsDir, { recursive: true, force: true });
  if (streamHome) fs.rmSync(streamHome, { recursive: true, force: true });
});

test('a page that refuses frames is streamed in the web tab: the label shows, the picture is drawn, and a click and typed text reach the page', { skip: fs.existsSync(CHROME_FOR_STREAM) ? false : `no Chrome at ${CHROME_FOR_STREAM}`, timeout: 180000 }, async () => {
  const c = await openPage('desk', { viewport: DESK });
  const pg = c.page;
  try {
    await pg.locator('#btn-new-tab').waitFor({ state: 'visible' });
    await newWebTab(pg, site.deny);
    // The server said the site refuses frames, so the tab shows the stream, with its label, and no frame.
    const label = visibleView(pg).locator('.web-stream-bar:not(.hidden) .web-stream-label');
    await label.waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await label.innerText(), LABEL);
    assert.equal(await visibleView(pg).locator('iframe.web-frame').isHidden(), true, 'no frame for a site that refuses one');
    // The picture: the page's red background is drawn on the canvas.
    await until(() => redPageShows(pg), 'the picture of the page (red) is drawn');
    await shot(pg, 'stream-01-streamed-tab.png');
    // Click the button on the picture (its place on the page is the canvas place: the canvas is the viewport).
    const canvas = visibleView(pg).locator('.web-canvas');
    await canvas.click({ position: { x: 150, y: 130 } });
    await until(() => site.events.some((e) => e.kind === 'click'), 'the click reached the page', 15000);
    // Typed text: click the text box, then type. The page reports each change it sees.
    await canvas.click({ position: { x: 150, y: 210 } });
    await pg.keyboard.type('Hi');
    await until(() => site.events.some((e) => e.kind === 'input' && e.value === 'Hi'), 'the typed text reached the page', 15000);
    await shot(pg, 'stream-02-after-click-and-typing.png');
    // The address bar still shows the page, and the browser keeps the same page.
    assert.equal(await visibleView(pg).locator('.web-url').inputValue(), site.deny);
    assert.equal(mock.streamStatus().running, true, 'the home browser is running');
  } finally {
    await closeContext(c);
  }
});

test('an embeddable page keeps its frame; Stream this site switches to the stream, and Back to normal view returns to the frame', { timeout: 120000 }, async () => {
  const c = await openPage('desk-frame', { viewport: DESK });
  const pg = c.page;
  try {
    await pg.locator('#btn-new-tab').waitFor({ state: 'visible' });
    await newWebTab(pg, site.plain);
    await until(() => visibleView(pg).locator('iframe.web-frame').getAttribute('src').then((s) => s === site.plain), 'the frame gets the plain page');
    assert.equal(await visibleView(pg).locator('.web-stream-bar').evaluate((el) => el.classList.contains('hidden')), true, 'no stream bar for a page that frames');
    // Stream this site: the stream view and its label appear, and the frame goes.
    await visibleView(pg).locator('.web-stream-btn').click();
    await visibleView(pg).locator('.web-stream-bar:not(.hidden) .web-stream-label').waitFor({ state: 'visible', timeout: 15000 });
    await until(() => greenPageShows(pg), 'the stream draws the plain page (green)');
    await until(() => visibleView(pg).locator('.web-canvas').evaluate((el) => el.width > 0), 'the canvas has a size');
    // Back to normal view: the frame comes back with the same address.
    await visibleView(pg).locator('.web-normal').click();
    await until(() => visibleView(pg).locator('iframe.web-frame').getAttribute('src').then((s) => s === site.plain), 'the frame is back');
    assert.equal(await visibleView(pg).locator('.web-stream-bar').evaluate((el) => el.classList.contains('hidden')), true);
    await shot(pg, 'stream-03-back-to-frame.png');
  } finally {
    await closeContext(c);
  }
});

test('a phone: the streamed view fits the screen, and a tap on the picture is a click on the page', { skip: fs.existsSync(CHROME_FOR_STREAM) ? false : `no Chrome at ${CHROME_FOR_STREAM}`, timeout: 180000 }, async () => {
  const c = await openPage('phone', { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const pg = c.page;
  try {
    await pg.locator('#btn-new-tab').waitFor({ state: 'attached' });
    await newWebTab(pg, site.deny);
    await visibleView(pg).locator('.web-stream-bar:not(.hidden) .web-stream-label').waitFor({ state: 'visible', timeout: 15000 });
    await until(() => redPageShows(pg), 'the phone shows the red page');
    // Nothing sticks out sideways: the page and the stream bar fit the 390 px screen.
    const fit = await pg.evaluate(() => {
      const bar = document.querySelector('.web-view:not(.hidden) .web-stream-bar');
      return { page: document.documentElement.scrollWidth <= window.innerWidth + 1, bar: bar.scrollWidth <= bar.clientWidth + 1 };
    });
    assert.deepEqual(fit, { page: true, bar: true }, 'no sideways overflow on the phone');
    await shot(pg, 'stream-04-phone.png');
    // A tap on the button is a click on the page (a finger is sent as touch messages, and the server makes the tap a click).
    const before = site.events.filter((e) => e.kind === 'click').length;
    await visibleView(pg).locator('.web-canvas').tap({ position: { x: 150, y: 130 } });
    await until(() => site.events.filter((e) => e.kind === 'click').length > before, 'the tap reached the page', 15000);
  } finally {
    await closeContext(c);
  }
});

test('sound: a tone on the streamed page is heard in the app, and its red flash is drawn with it (the delays are printed)', { skip: fs.existsSync(CHROME_FOR_STREAM) ? false : `no Chrome at ${CHROME_FOR_STREAM}`, timeout: 180000 }, async () => {
  const c = await openPage('desk-sound', { viewport: DESK });
  const pg = c.page;
  try {
    await pg.locator('#btn-new-tab').waitFor({ state: 'visible' });
    await newWebTab(pg, site.live);
    await until(() => cornerColour(pg), 'the tone page is drawn', 30000);
    // The first gesture (a click on the picture) starts the sound. The first tone the page plays after it is the one measured.
    const gestureAt = Date.now();
    await startSoundByClick(pg);
    const tone = await until(() => tonesSeen().find((e) => e.at > gestureAt + 500), 'a tone from the page after the click', 15000);
    // The app hears it: the first loud chunk it decodes at or after the tone's start.
    const heardAt = await until(async () => {
      const loud = await pg.evaluate(() => window.__streamAudio.loudAt.slice());
      return loud.find((t) => t >= tone.at) || 0;
    }, 'the tone is heard in the app', 15000);
    // The picture: the first red the app draws at or after the tone's start.
    const redAt = await until(async () => ((await redPageShows(pg)) && Date.now() >= tone.at ? Date.now() : 0), 'the red flash of the tone is drawn', 15000);
    const stats = await pg.evaluate(() => ({ delayMs: window.__streamAudio.delayMs, peak: window.__streamAudio.peak, frames: window.__streamAudio.frames, decoded: window.__streamAudio.decoded }));
    const soundMs = heardAt - tone.at;
    const pictureMs = redAt - tone.at;
    console.log(`[stream e2e] tone to sound in the app: ${soundMs} ms; tone to red picture: ${pictureMs} ms; picture minus sound: ${pictureMs - soundMs} ms; home PC to app, last packet: ${stats.delayMs} ms`);
    assert.ok(stats.frames > 0, 'sound packets came from the home PC');
    assert.ok(stats.decoded > 0, 'the sound was decoded');
    assert.ok(stats.peak > 0.05, `the decoded sound is loud enough (peak ${stats.peak})`);
    assert.ok(soundMs < 2000, `the sound is heard within two seconds of the tone (${soundMs} ms)`);
    assert.ok(pictureMs < 2000, `the red flash is drawn within two seconds of the tone (${pictureMs} ms)`);
    await shot(pg, 'stream-06-sound.png');
  } finally {
    await closeContext(c);
  }
});

test('a hidden Anvil tab: the pictures slow to about one a second, while the page and its sound keep going; shown again, the pictures come back', { skip: fs.existsSync(CHROME_FOR_STREAM) ? false : `no Chrome at ${CHROME_FOR_STREAM}`, timeout: 180000 }, async () => {
  const c = await openPage('desk-hidden', { viewport: DESK });
  const pg = c.page;
  try {
    await pg.locator('#btn-new-tab').waitFor({ state: 'visible' });
    await newWebTab(pg, site.live);
    await until(() => cornerColour(pg), 'the tone page is drawn', 30000);
    await startSoundByClick(pg);
    // Shown: the pictures come quickly.
    const shown0 = await hooks(pg);
    await sleep(2000);
    const shown1 = await hooks(pg);
    assert.ok(shown1.pictures - shown0.pictures >= 10, `shown: pictures come fast (${shown1.pictures - shown0.pictures} in 2 s)`);
    // Hidden: give the change time to reach the home PC, then count for three seconds.
    await setPageHidden(pg, true);
    await sleep(1000);
    const h0 = await hooks(pg);
    const tones0 = tonesSeen().length;
    const ticks0 = ticksSeen().length;
    await sleep(3000);
    const h1 = await hooks(pg);
    const pictures = h1.pictures - h0.pictures;
    const sound = h1.audioFrames - h0.audioFrames;
    console.log(`[stream e2e] hidden for 3 s: ${pictures} pictures, ${sound} sound packets, ${tonesSeen().length - tones0} tones, ${ticksSeen().length - ticks0} ticks`);
    assert.ok(pictures <= 6, `hidden: the pictures slow down (${pictures} in 3 s)`);
    assert.ok(sound >= 40, `hidden: the sound keeps coming (${sound} packets in 3 s)`);
    assert.ok(tonesSeen().length > tones0, 'hidden: the page keeps playing its tone');
    assert.ok(ticksSeen().length - ticks0 >= 3, 'hidden: the page keeps running');
    assert.equal(h1.ctxState, 'running', 'hidden: the sound keeps running');
    await shot(pg, 'stream-07-hidden.png');
    // Shown again: the pictures come quickly again.
    await setPageHidden(pg, false);
    await sleep(1000);
    const s0 = await hooks(pg);
    await sleep(2000);
    const s1 = await hooks(pg);
    assert.ok(s1.pictures - s0.pictures >= 10, `shown again: pictures come fast (${s1.pictures - s0.pictures} in 2 s)`);
  } finally {
    await closeContext(c);
  }
});

test('a dropped connection: the app opens the stream again by itself, and the same page carries on (counter, scroll, sound)', { skip: fs.existsSync(CHROME_FOR_STREAM) ? false : `no Chrome at ${CHROME_FOR_STREAM}`, timeout: 180000 }, async () => {
  const c = await openPage('desk-resume', { viewport: DESK });
  const pg = c.page;
  try {
    await pg.locator('#btn-new-tab').waitFor({ state: 'visible' });
    await newWebTab(pg, site.live);
    await until(() => cornerColour(pg), 'the tone page is drawn', 30000);
    await startSoundByClick(pg);
    // Scroll the page down a little, with the wheel over the picture.
    await visibleView(pg).locator('.web-canvas').hover({ position: { x: 600, y: 400 } });
    await pg.mouse.wheel(0, 500);
    await until(() => { const t = lastTick(); return !!t && t.y > 0; }, 'the page scrolled', 15000);
    const before = lastTick();
    const tabsBefore = mock.streamStatus().tabs;
    const beforeHooks = await hooks(pg);
    // Cut the streaming socket: the app sees a drop, and opens the stream again with its session.
    standin.dropStreams();
    await until(async () => (await hooks(pg)).pictures > beforeHooks.pictures + 5, 'the pictures come again after the reconnect', 30000);
    const after = lastTick();
    // The same page: it was not loaded again (same id), its counter went on, and its scroll is where it was.
    assert.equal(after.id, before.id, 'the same page on the home PC (it was not loaded again)');
    assert.ok(after.n > before.n, 'the counter kept counting');
    assert.equal(after.y, before.y, 'the scroll position is kept');
    assert.equal(mock.streamStatus().tabs, tabsBefore, 'the same streamed tab, not a new one');
    await shot(pg, 'stream-05-reconnected.png');
    // The sound comes again on the same context.
    await until(async () => (await hooks(pg)).audioFrames > beforeHooks.audioFrames + 20, 'the sound comes again after the reconnect', 30000);
    assert.equal((await hooks(pg)).ctxState, 'running', 'the sound context is still running');
  } finally {
    await closeContext(c);
  }
});

test('real Chrome: the toggle turns it on for the refusing page, a picture comes from it, and a click reaches the page', { skip: fs.existsSync(CHROME_FOR_STREAM) ? false : `no Chrome at ${CHROME_FOR_STREAM}`, timeout: 180000 }, async () => {
  const c = await openPage('desk-real', { viewport: DESK });
  const pg = c.page;
  try {
    await pg.locator('#btn-new-tab').waitFor({ state: 'visible' });
    await newWebTab(pg, site.deny);
    await visibleView(pg).locator('.web-stream-bar:not(.hidden) .web-stream-label').waitFor({ state: 'visible', timeout: 15000 });
    await until(() => redPageShows(pg), 'the picture of the page (red) is drawn');
    // Real Chrome is off at first (no engine message yet). Press it: the home PC answers with the real engine.
    const real = visibleView(pg).locator('.web-real');
    assert.equal(await real.getAttribute('aria-pressed'), 'false', 'Real Chrome is off before the first engine message');
    const pictures0 = (await hooks(pg)).pictures;
    await real.click();
    await until(() => real.getAttribute('aria-pressed').then((v) => v === 'true'), 'Real Chrome is pressed', 15000);
    // A picture comes from the real engine (the fresh session draws the page again).
    await until(async () => (await hooks(pg)).pictures > pictures0 + 3, 'a picture comes from the real engine', 30000);
    await until(() => redPageShows(pg), 'the red page is drawn by the real engine');
    // A click on the picture reaches the page.
    const clicks0 = site.events.filter((e) => e.kind === 'click').length;
    await visibleView(pg).locator('.web-canvas').click({ position: { x: 150, y: 130 } });
    await until(() => site.events.filter((e) => e.kind === 'click').length > clicks0, 'the click reached the page (real engine)', 15000);
    await shot(pg, 'stream-08-real.png');
    assert.equal(await real.getAttribute('aria-pressed'), 'true');
  } finally {
    await closeContext(c);
  }
});

test('real Chrome with H.264: a second browser decodes the video (WebCodecs), the green page and a click reach the page, and the toggle goes back to the light browser', { skip: fs.existsSync(REAL_BROWSER) ? false : `no Chrome at ${REAL_BROWSER}`, timeout: 240000 }, async () => {
  const h264Browser = await chromium.launch({
    executablePath: REAL_BROWSER,
    headless: true,
    env: { ...process.env, CUDA_VISIBLE_DEVICES: '', __GLX_VENDOR_LIBRARY_NAME: 'mesa', LIBGL_ALWAYS_SOFTWARE: '1' },
    args: ['--disable-gpu', '--no-sandbox'],
  });
  let c;
  try {
    c = await openPage('desk-h264', { viewport: DESK }, h264Browser);
    const pg = c.page;
    await pg.locator('#btn-new-tab').waitFor({ state: 'visible' });
    // The plain page (it allows frames) is shown in the frame first; Stream this site makes it a stream.
    await newWebTab(pg, site.plain);
    await until(() => visibleView(pg).locator('iframe.web-frame').getAttribute('src').then((s) => s === site.plain), 'the frame gets the plain page');
    await visibleView(pg).locator('.web-stream-btn').click();
    await visibleView(pg).locator('.web-stream-bar:not(.hidden) .web-stream-label').waitFor({ state: 'visible', timeout: 15000 });
    const real = visibleView(pg).locator('.web-real');
    await real.click();
    await until(() => real.getAttribute('aria-pressed').then((v) => v === 'true'), 'Real Chrome is pressed', 15000);
    await until(() => greenPageShows(pg), 'the green page is drawn');
    // The video: the decoder has given back more than 30 pictures, from an H.264 codec.
    await until(() => pg.evaluate(() => window.__streamVideo.decoded > 30), 'more than 30 video pictures are decoded', 30000);
    const hv = await pg.evaluate(() => ({ decoded: window.__streamVideo.decoded, codec: window.__streamVideo.codec, errors: window.__streamVideo.errors }));
    assert.ok(hv.decoded > 30, `video pictures decoded (${hv.decoded})`);
    assert.ok(hv.codec.startsWith('avc1'), `the codec is H.264 (${hv.codec})`);
    // Frames per second over three seconds, and the size of the canvas.
    const d0 = hv.decoded;
    const t0 = Date.now();
    await sleep(3000);
    const d1 = await pg.evaluate(() => window.__streamVideo.decoded);
    const fps = (d1 - d0) / ((Date.now() - t0) / 1000);
    const size = await visibleView(pg).locator('.web-canvas').evaluate((el) => ({ w: el.width, h: el.height }));
    console.log(`[stream e2e] real Chrome, H.264 (${hv.codec}): ${fps.toFixed(1)} decoded frames per second over 3 s; canvas ${size.w}x${size.h}; decoder errors ${hv.errors}`);
    // A click on the green page's button reaches the page.
    const clicks0 = site.events.filter((e) => e.kind === 'click').length;
    await visibleView(pg).locator('.web-canvas').click({ position: { x: 150, y: 130 } });
    await until(() => site.events.filter((e) => e.kind === 'click').length > clicks0, 'the click reached the green page (H.264)', 15000);
    // A click near the canvas's top-right corner (95% across, 5% down): the page reports it at the same spot of the picture, which
    // is the canvas's pixels scaled from its box (px * canvas.width / rect.width).
    const canvas = visibleView(pg).locator('.web-canvas');
    const box = await canvas.boundingBox();
    const picture = await canvas.evaluate((el) => ({ w: el.width, h: el.height }));
    const px = box.width * 0.95;
    const py = box.height * 0.05;
    const want = { x: px * picture.w / box.width, y: py * picture.h / box.height };
    await canvas.click({ position: { x: px, y: py } });
    await until(() => site.events.some((e) => e.kind === 'press' && Math.abs(e.x - want.x) <= 3 && Math.abs(e.y - want.y) <= 3),
      `the top-right click reached the green page at about ${want.x.toFixed(0)}, ${want.y.toFixed(0)} (H.264)`, 15000);
    await shot(pg, 'stream-09-real-h264.png');
    // Press the toggle again: the light browser, Real Chrome off, and a picture still comes. The page does not move, so the light
    // browser sends only a few pictures. JPEG pictures are counted as the pictures that are not video (video bumps both counters),
    // and the count is taken before the press, so a picture that lands before the test sees the flip is still counted.
    const jpegBefore = () => pg.evaluate(() => window.__streamPicture.frames - window.__streamVideo.decoded);
    const jpeg0 = await jpegBefore();
    await real.click();
    await until(() => real.getAttribute('aria-pressed').then((v) => v === 'false'), 'Real Chrome is off again', 15000);
    await until(async () => (await jpegBefore()) > jpeg0, 'a picture still comes from the light browser', 30000);
    assert.equal(await real.getAttribute('aria-pressed'), 'false');
    // The picture counter moves before the canvas is painted (paint is async), so the green check waits for the paint.
    await until(() => greenPageShows(pg), 'the green page is still drawn after the toggle', 15000);
  } finally {
    if (c) await closeContext(c);
    await h264Browser.close().catch(() => {});
  }
});

test('no page errors came from the streamed tab, and the browser stops once no streamed tab is open', { timeout: 60000 }, async () => {
  assert.deepEqual(pageErrors, [], 'page errors');
  // The web tabs above went with their pages; closing a page closes its streamed tab on the home PC.
  await until(() => mock.streamStatus().tabs === 0, 'no streamed tab is left open', 30000);
});

async function closeContext(c) {
  if (!c) return;
  openContexts.delete(c.ctx);
  // Closing the Anvil tabs closes their streamed pages at once. A window that is only closed leaves its page on the home PC for a while.
  const ids = await c.page.$$eval('.web-view', (els) => els.map((e) => e.dataset.tab)).catch(() => []);
  for (const id of ids) await c.page.locator(`.tab[data-id="${id}"] .tab-x`).click({ timeout: 3000 }).catch(() => {});
  if (ids.length) await sleep(500);
  await c.ctx.close().catch(() => {});
}
