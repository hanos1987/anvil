'use strict';
// Anvil full-screen picture viewer end-to-end test (part of npm run e2e). It is the one viewer in app/renderer/viewer.js, opened
// from three places: a picture in a shared doc, a folder's gallery (gallery.js), and a picture in the PM chat (images.js).
// The doc pictures also cover markup (Mark up: pen, arrow and box marks saved into the doc, on desktop and by touch on a phone)
// and the full-resolution original a zoomed picture asks for.
// The browser chain is the one docs.test.js uses:
//   Chromium -> nginx stand-in (https, /anvil/ only, Basic auth, proxy secret) -> the real gateway, server/web.js
//            -> the mock backend, which mounts the real server/docs.js and its routes.
// Desktop runs at 1280x900; the phone checks at 390x800 with touch, as docs.test.js does.
// What is stored: a doc picture is re-encoded in the browser at 1568 px on its longest side when it is pasted or dropped
// (app/renderer/images.js prepare). A picture the PM adds from a file (pm/add_image) is stored as the file is. A chat picture
// is re-encoded the same way when the owner sends it. A folder gallery picture is the original file, not a copy. So the doc
// tests compare the viewer with the asset's stored size, read from disk, never with the original file.
// Run: cd /opt/anvil && xvfb-run -a -s '-screen 0 1600x1000x24' node --test --test-concurrency=1 test/e2e/viewer.test.js
// Screenshots go to /tmp/anvil-e2e/viewer-*.png.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
const { create } = require('./mock-backend');
const { start: startGateway } = require('../../server/web.js');

const ROOT = path.resolve(__dirname, '..', '..');
const SHOTS = '/tmp/anvil-e2e';
const DESK = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 800 };
const PHONE_CTX = { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const SEED_TITLE = 'Getting started';
const USER = 'owner';
const PASSWORD = crypto.randomBytes(12).toString('hex');
const BASIC = 'Basic ' + Buffer.from(`${USER}:${PASSWORD}`).toString('base64');
const TOKEN = 'viewer-e2e-' + crypto.randomBytes(16).toString('hex');
const WEB_TOKEN = crypto.randomBytes(32).toString('hex');
const PROXY_SECRET = crypto.randomBytes(32).toString('hex');
const OWNER = 'owner@example.test';
const CAPTION = 'Harbour at dusk';      // the alt text the doc picture carries, and the caption the viewer shows
const CHAT_PIC = { w: 360, h: 240 };    // the picture the mock PM sends for "show me" (its stored size, no re-encode)
// The doc picture is 2000 x 1500: bigger than the stage at fit, so the fit is below 100% and the double-click toggle is visible.
// Pasted, the browser stores it at 1568 x 1176 (the 1568 px rule); added by the PM from a file, it is stored as it is.
const BIG = { w: 2000, h: 1500 };

let mock, gw, gwPort = 0, standin, tlsDir, caPem, scratch, browser, bigPicPath, viewDoc = null;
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
// Two animation frames: enough for the layout to settle after a resize or a change of picture size.
const frames = (pg) => pg.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const shot = (pg, name) => pg.screenshot({ path: path.join(SHOTS, name), animations: 'disabled' });
const pageUrl = () => `${standin.origin}/anvil/app/renderer/`;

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
// The starter doc (five sections), found in the list by its title.
async function seededDoc() {
  const list = await api('GET', '/api/docs');
  const d = list.docs.find((x) => x.title === SEED_TITLE);
  assert.ok(d, 'the starter doc is in the list');
  return d;
}

// ---- image sizes, read from the bytes (PNG header or JPEG frame) -----------------------------------
// The pixel size of a PNG or JPEG file's bytes, or null when it is neither.
function imageSize(buf) {
  if (buf.length > 24 && buf.toString('latin1', 1, 4) === 'PNG') return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const mk = buf[i + 1];
      if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return null;
}
// The first picture block of a doc on the server: its asset id, and the size of the file the asset is stored as.
async function storedPicture(docId) {
  const doc = await getDoc(docId);
  const pic = doc.blocks.map((b) => b.node).find((n) => n.type === 'docImage');
  assert.ok(pic && pic.attrs.asset, 'the doc has a picture');
  const dir = path.join(mock.home, 'docs', docId, 'assets');
  // The display copy is <asset>.<ext>; the full-size original, when one was stored, is <asset>.orig.<ext> and is not this one.
  const file = fs.readdirSync(dir).find((n) => n.startsWith(pic.attrs.asset + '.') && !n.startsWith(pic.attrs.asset + '.orig.'));
  assert.ok(file, 'the picture file is on disk');
  return { asset: pic.attrs.asset, alt: pic.attrs.alt || '', size: imageSize(fs.readFileSync(path.join(dir, file))) };
}

// A PNG with blocks of two colours, made in memory (zlib only). Blocks, not a gradient, so the file stays small enough to paste.
function blocksPng(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    for (let x = 0; x < w; x++) {
      const dark = ((x >> 7) + (y >> 7)) & 1;
      raw.set(dark ? [200, 80, 60] : [40, 120, 200], row + 1 + x * 3);
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- the browser: the doc's view, the picture, the viewer ------------------------------------------
// The page of one doc's tab, and what is inside it.
const viewOf = (pg, id) => pg.locator(`.doc-view[data-doc="${id}"]`);
const editorOf = (pg, id) => viewOf(pg, id).locator('.ProseMirror');
// The first picture in the doc's sheet (the one the test doc was given).
const picOf = (pg, id) => viewOf(pg, id).locator('figure.doc-img img').first();
// The paragraph or heading with this text, at the top of the sheet.
const topBlock = (pg, id, tag, text) => editorOf(pg, id).locator(`:scope > ${tag}:text-is("${text}")`).first();
const drawerShown = (pg) => pg.evaluate(() => document.getElementById('app').classList.contains('drawer-open'));
async function openDrawer(pg) {
  if (await drawerShown(pg)) return;
  await pg.locator('#btn-menu').click();
  await pg.locator('#drawer').waitFor({ state: 'visible' });
}
// Opens a doc from the drawer list: the drawer opens, the row is clicked, and the doc's sheet has its blocks.
async function openFromDrawer(pg, id) {
  await openDrawer(pg);
  await pg.locator(`#doc-list .doc-card[data-doc="${id}"]`).click();
  await until(async () => (await editorOf(pg, id).locator(':scope > *').count()) > 0, 'doc sheet loaded: ' + id, 12000);
  await until(async () => (await viewOf(pg, id).locator('.doc-status').textContent()).trim() !== 'Loading…', 'doc status shown');
}
// Waits until the picture in the sheet has loaded (its natural size is known).
async function pictureLoaded(pg, id) {
  await until(() => picOf(pg, id).evaluate((img) => img.complete && img.naturalWidth > 0), 'picture in the sheet loaded');
}
// A picture pasted into the doc at the caret, the way a screenshot is pasted (a ClipboardEvent with a File).
async function pasteImage(pg, id, b64) {
  await editorOf(pg, id).evaluate((el, data) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'screenshot.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, b64);
}
// Waits until the toolbar says Saved for this doc (the server has every change of this page).
async function saved(pg, id) {
  await until(async () => (await viewOf(pg, id).locator('.doc-status').textContent()).trim() === 'Saved', 'doc saved: ' + id, 12000);
}

// The viewer on the page: its root, its picture, and the level text ("68%").
const lightbox = (pg) => pg.locator('.lightbox');
const lbImg = (pg) => pg.locator('.lightbox-img');
const stageOf = (pg) => pg.locator('.lightbox-stage');
const levelNow = async (pg) => parseInt(await pg.locator('.lightbox-level').textContent(), 10);
// The picture is loaded and laid out: the viewer has drawn it (its width is set) and the level text is the fit's.
const lbLoaded = (pg) => lbImg(pg).evaluate((i) => i.complete && i.naturalWidth > 0 && i.style.width !== '');
// The size of the stage in pixels, and the fit percent the viewer should show for a picture of nw x nh.
async function stageSize(pg) {
  return stageOf(pg).evaluate((s) => ({ w: s.clientWidth, h: s.clientHeight }));
}
async function expectedFitPercent(pg, nw, nh) {
  const s = await stageSize(pg);
  return Math.round(Math.min(1, s.w / nw, s.h / nh) * 100);
}
// The screen centre of the stage: a point on the picture when it is fitted.
async function stageCentre(pg) {
  const b = await stageOf(pg).boundingBox();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}
// Zooms with the mouse wheel over the picture, one notch at a time, until the level is 800%. Every reading is checked
// against the cap on the way. Returns the number of notches.
async function wheelTo800(pg) {
  const c = await stageCentre(pg);
  await pg.mouse.move(c.x, c.y);
  for (let n = 1; n <= 60; n++) {
    await pg.mouse.wheel(0, -100);
    await frames(pg);
    const lv = await levelNow(pg);
    assert.ok(lv <= 800, `the level never passes 800%: ${lv}%`);
    if (lv === 800) return n;
  }
  assert.fail('the wheel did not reach 800%');
}

// Opens the viewer on a doc picture the desktop way: one click selects the picture (and the viewer stays shut), a second
// plain click opens it. Waits until the picture in the viewer is loaded.
async function openByClicks(pg, id) {
  const img = picOf(pg, id);
  await img.click();
  await until(() => viewOf(pg, id).locator('.ProseMirror-selectednode').count().then((n) => n === 1), 'the first click selects the picture');
  assert.equal(await lightbox(pg).count(), 0, 'the first click does not open the viewer');
  await img.click();
  await until(() => lightbox(pg).isVisible(), 'the second click opens the viewer');
  await until(() => lbLoaded(pg), 'the picture loads in the viewer');
}
// The same on a phone, with taps: the first tap selects the picture, the second opens the viewer. gapMs is the pause between
// the two taps: 500 ms by default, and 0 for two quick taps, which the browser sends as a double-tap (the click has detail 2).
// Both must open the viewer. The click details are kept, so a failure says what the browser sent.
async function openByTaps(pg, id, gapMs = 500) {
  const img = picOf(pg, id);
  await pg.evaluate(() => { window.__clicks = []; document.addEventListener('click', (e) => window.__clicks.push(e.detail), true); });
  await img.tap();
  await until(() => viewOf(pg, id).locator('.ProseMirror-selectednode').count().then((n) => n === 1), 'the first tap selects the picture');
  await sleep(gapMs);
  await img.tap();
  await until(() => lightbox(pg).isVisible(), 'the second tap opens the viewer', 3000).catch(async (e) => {
    const clicks = await pg.evaluate(() => window.__clicks);
    assert.fail(`${e.message}; click details seen: ${JSON.stringify(clicks)}`);
  });
  await until(() => lbLoaded(pg), 'the picture loads in the viewer');
}
// Makes sure the picture is not selected: a click on the heading "Writing" moves the caret there.
async function clickAwayFromPicture(pg, id) {
  await topBlock(pg, id, 'h2', 'Writing').click();
  await until(async () => (await viewOf(pg, id).locator('.ProseMirror-selectednode').count()) === 0, 'the picture is not selected');
}

// ---- markup: the viewer's marks, and the doc they save into ---------------------------------------------------------
// The marks the viewer draws over its picture: one svg child per stroke. The mark tools are in the bar, shown in markup mode.
const markCount = (pg) => pg.locator('.lightbox-marks > *').count();
const markBtn = (pg) => pg.locator('.lightbox-mark');
const markRow = (pg) => pg.locator('.lightbox-markrow');
const markMsg = (pg) => pg.locator('.lightbox-msg');
// A point on the viewer's picture, from picture coordinates (0..1 of its width and height), as a screen point now.
async function onPic(pg, u, v) {
  const b = await lbImg(pg).boundingBox();
  return { x: b.x + u * b.width, y: b.y + v * b.height };
}
// Draws one stroke with the mouse through picture points (0..1), with the tool chosen in the bar.
async function mouseStroke(pg, pts) {
  const a = await onPic(pg, ...pts[0]);
  await pg.mouse.move(a.x, a.y);
  await pg.mouse.down();
  for (const p of pts.slice(1)) {
    const q = await onPic(pg, ...p);
    await pg.mouse.move(q.x, q.y, { steps: 6 });
  }
  await pg.mouse.up();
  await frames(pg);
}
// The mark tools: a tool button by its data-tool, and a control of the mark row by its selector.
const markTool = (pg, tool) => pg.locator(`.lightbox-markrow [data-tool="${tool}"]`);
const markBtnNamed = (pg, sel) => pg.locator(`.lightbox-markrow ${sel}`);
// Opens the viewer on a picture again. A picture still selected from the last time opens on one click; an unselected one
// needs two, so this clicks once and clicks again only if the viewer has not opened.
async function reopenPicture(pg, id) {
  await picOf(pg, id).click();
  await sleep(150);
  if ((await lightbox(pg).count()) === 0) await picOf(pg, id).click();
  await until(() => lightbox(pg).isVisible(), 'the picture opens in the viewer', 5000);
  await until(() => lbLoaded(pg), 'the picture loads in the viewer');
}
// Turns markup mode on with the Mark up button, and waits for the mark tools.
async function openMarkup(pg) {
  await markBtn(pg).click();
  await until(() => markRow(pg).isVisible(), 'the mark tools show', 3000);
}
// The strokes the doc holds for its first picture (what Save put there, read from the server).
async function docStrokes(docId) {
  const doc = await getDoc(docId);
  const pic = doc.blocks.map((b) => b.node).find((n) => n.type === 'docImage');
  assert.ok(pic, 'the doc has a picture');
  return pic.attrs.strokes || [];
}
// Clicks Save, then waits until markup mode has ended and the doc on the server has n strokes.
async function saveMarks(pg, docId, n) {
  await pg.locator('.lightbox-save').click();
  await until(async () => !(await markRow(pg).isVisible()), 'Save leaves markup mode', 5000);
  await until(async () => (await docStrokes(docId)).length === n, `the doc has ${n} strokes`, 12000);
}
// A new doc with one picture, pasted at the caret, so it is stored at 1568 px. Each markup test has its own doc, so the marks
// it saves are the only marks it has.
let pastePng = null;
async function pastedDoc(pg, title) {
  pastePng = pastePng || blocksPng(BIG.w, BIG.h).toString('base64');
  const doc = await newDoc(title);
  await openFromDrawer(pg, doc.id);
  await editorOf(pg, doc.id).click();
  await pasteImage(pg, doc.id, pastePng);
  await until(() => viewOf(pg, doc.id).locator('figure.doc-img img').count().then((n) => n === 1), 'the pasted picture is in the sheet');
  await pictureLoaded(pg, doc.id);
  await saved(pg, doc.id);
  return doc;
}

// ---- contexts and the stand-in for nginx, as docs.test.js has them ------------------------------------
function makeCert() {
  tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-viewer-e2e-tls-'));
  const key = path.join(tlsDir, 'key.pem');
  const cert = path.join(tlsDir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert,
  ], { stdio: 'ignore' });
  caPem = fs.readFileSync(cert);
  return { key: fs.readFileSync(key), cert: caPem };
}

// The Chromium this repo's Playwright was asked to use (see docs.test.js). Falls back to the system Chrome, then to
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

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-viewer-e2e-'));
  bigPicPath = path.join(scratch, 'harbour.png');
  fs.writeFileSync(bigPicPath, blocksPng(BIG.w, BIG.h));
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
  if (browser) await browser.close().catch(() => {});
  if (gw) await gw.close();
  if (standin) standin.close();
  if (mock) await mock.close();
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.rmSync(tlsDir, { recursive: true, force: true });
});

// ---- the doc with the test picture: made once, shared by the doc tests (the starter doc, with one picture added) ------

// The starter doc with one picture in the "Writing" section, carrying the caption as its alt text. Made the first time it is
// needed; every later test opens the same doc.
async function pictureDoc() {
  if (viewDoc) return viewDoc;
  const seed = await seededDoc();
  await pm(seed.id, 'add_image', { path: bigPicPath, section: 'Writing', caption: CAPTION });
  viewDoc = seed;
  return seed;
}

// ---- the tests: desktop, the doc's picture ---------------------------------------------------------------------------

test('desktop: one click selects the doc picture and the viewer stays shut; a second click opens it at its stored size', async () => {
  const doc = await pictureDoc();
  const stored = await storedPicture(doc.id);
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await openByClicks(pg, doc.id);

    // The stored file is the one the picture was added as (no re-encode): the viewer shows exactly those pixels.
    assert.deepEqual(stored.size, { w: BIG.w, h: BIG.h }, 'the stored asset is the file the PM added');
    const nat = await lbImg(pg).evaluate((i) => ({ w: i.naturalWidth, h: i.naturalHeight }));
    assert.deepEqual(nat, stored.size, 'the viewer picture is the stored size');

    // Opens at fit: the picture is bigger than the stage, so the level is below 100% and it is shown fitted.
    const nw = stored.size.w;
    const nh = stored.size.h;
    const want = await expectedFitPercent(pg, nw, nh);
    assert.equal(await levelNow(pg), want, 'the level reads the fit percent');
    assert.ok(want < 100, `a picture bigger than the window opens below 100%: ${want}%`);
    const box = await lbImg(pg).boundingBox();
    const s = await stageSize(pg);
    assert.ok(box.width <= s.w + 0.5 && box.height <= s.h + 0.5, `the picture fits the stage: ${box.width}x${box.height} in ${s.w}x${s.h}`);
    await shot(pg, 'viewer-desktop.png');
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

test('desktop: the viewer shows the picture caption, which is the alt text the doc picture carries', async () => {
  const doc = await pictureDoc();
  const stored = await storedPicture(doc.id);
  assert.equal(stored.alt, CAPTION, 'the doc picture has the alt text');
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await openByClicks(pg, doc.id);
    await until(() => pg.locator('.lightbox-caption').isVisible(), 'the caption shows');
    assert.equal((await pg.locator('.lightbox-caption').textContent()).trim(), CAPTION, 'the caption is the alt text');
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

test('desktop: the mouse wheel zooms toward the cursor and stops at 800%, never past it', async () => {
  const doc = await pictureDoc();
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await openByClicks(pg, doc.id);
    const fitLevel = await levelNow(pg);
    const notches = await wheelTo800(pg);
    assert.ok(notches > 1, 'it took several notches to reach 800%');
    // Wheeling on after 800% keeps it at 800%.
    const c2 = await stageCentre(pg);
    for (let i = 0; i < 5; i++) await pg.mouse.wheel(0, -100);
    await frames(pg);
    assert.equal(await levelNow(pg), 800, 'the level stays at 800%');
    assert.ok(800 > fitLevel, 'the picture zoomed in from the fit');
    // Wheeling out comes back down, and the picture does not go below the fit.
    await pg.mouse.move(c2.x, c2.y);
    for (let i = 0; i < 80; i++) await pg.mouse.wheel(0, 100);
    await frames(pg);
    assert.equal(await levelNow(pg), fitLevel, 'wheeling out goes back to the fit, not below it');
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

test('desktop: + and - change the level, 0 goes back to fit, and Escape closes the viewer while the editor stays', async () => {
  const doc = await pictureDoc();
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await openByClicks(pg, doc.id);
    const l0 = await levelNow(pg);
    await pg.keyboard.press('+');
    await until(async () => (await levelNow(pg)) > l0, 'the + key zooms in', 3000);
    const l1 = await levelNow(pg);
    await pg.keyboard.press('-');
    await until(async () => (await levelNow(pg)) < l1, 'the - key zooms out', 3000);
    const l2 = await levelNow(pg);
    assert.ok(l2 < l1, `- reduces the level: ${l1}% -> ${l2}%`);
    await pg.keyboard.press('+');
    await pg.keyboard.press('+');
    await until(async () => (await levelNow(pg)) > l2, 'two + presses zoom in', 3000);
    await pg.keyboard.press('0');
    await until(async () => (await levelNow(pg)) === l0, '0 goes back to the fit level', 3000);

    // Escape closes it, and the doc sheet behind is still there and still shown.
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
    assert.equal(await editorOf(pg, doc.id).count(), 1, 'the editor is still there');
    assert.equal(await viewOf(pg, doc.id).isVisible(), true, 'the doc is still the shown tab');
  } finally {
    await closeContext(c);
  }
});

test('desktop: the close button closes the viewer, and a click on the dark part closes it too', async () => {
  const doc = await pictureDoc();
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await openByClicks(pg, doc.id);
    await pg.locator('.lightbox-x').click();
    await until(async () => (await lightbox(pg).count()) === 0, 'the close button closes the viewer', 5000);

    // The dark part: a corner of the window, away from the picture and the stage's edge. The picture is deselected first,
    // so the next two clicks are a first click (select) and a second one (open), as in the other tests.
    await clickAwayFromPicture(pg, doc.id);
    await openByClicks(pg, doc.id);
    await pg.mouse.click(5, 5);
    await until(async () => (await lightbox(pg).count()) === 0, 'a click on the dark part closes the viewer', 5000);
    assert.equal(await editorOf(pg, doc.id).count(), 1, 'the editor is still there');
  } finally {
    await closeContext(c);
  }
});

test('desktop: a double-click on an already selected picture opens the viewer and it stays open; one click on the dark part right after closes it', async () => {
  const doc = await pictureDoc();
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await clickAwayFromPicture(pg, doc.id);
    await picOf(pg, doc.id).click();
    await until(() => viewOf(pg, doc.id).locator('.ProseMirror-selectednode').count().then((n) => n === 1), 'the first click selects the picture');
    // The first click of the double-click opens the viewer. The second press lands on its dark part, and must not close it.
    await picOf(pg, doc.id).dblclick();
    await until(() => lightbox(pg).isVisible(), 'the double-click opens the viewer', 5000);
    await until(() => lbLoaded(pg), 'the picture loads in the viewer');
    await frames(pg);
    assert.equal(await lightbox(pg).count(), 1, 'the viewer stays open after a double-click on a selected picture');
    // One plain click on the dark part, straight after, closes it at once.
    await pg.mouse.click(5, 5);
    await until(async () => (await lightbox(pg).count()) === 0, 'a click on the dark part right after the double-click closes the viewer', 5000);
    assert.equal(await editorOf(pg, doc.id).count(), 1, 'the editor is still there');
  } finally {
    await closeContext(c);
  }
});

test('desktop: a single click on the dark part right after the viewer opens closes it', async () => {
  const doc = await pictureDoc();
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await clickAwayFromPicture(pg, doc.id);
    await picOf(pg, doc.id).click();
    await until(() => viewOf(pg, doc.id).locator('.ProseMirror-selectednode').count().then((n) => n === 1), 'the first click selects the picture');
    await picOf(pg, doc.id).click();
    await until(() => lightbox(pg).isVisible(), 'the second click opens the viewer', 5000);
    // Straight after the viewer opens: a plain click on the dark part closes it at once.
    await pg.mouse.click(5, 5);
    await until(async () => (await lightbox(pg).count()) === 0, 'a plain click on the dark part closes the viewer at once', 5000);
  } finally {
    await closeContext(c);
  }
});

test('desktop: a double-click on the picture toggles between the fit and 100%', async () => {
  const doc = await pictureDoc();
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await openByClicks(pg, doc.id);
    const fitLevel = await levelNow(pg);
    await lbImg(pg).dblclick();
    await until(async () => (await levelNow(pg)) === 100, 'a double-click goes to 100%', 3000);
    await lbImg(pg).dblclick();
    await until(async () => (await levelNow(pg)) === fitLevel, 'a second double-click goes back to the fit', 3000);
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

test('desktop: at 800% a drag moves the picture by the drag, and the picture stays open', async () => {
  const doc = await pictureDoc();
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await openByClicks(pg, doc.id);
    await wheelTo800(pg);
    const before = await lbImg(pg).boundingBox();
    const cen = await stageCentre(pg);
    // Up and to the left: the picture is far bigger than the stage, so the edges stay out of the clamp.
    await pg.mouse.move(cen.x, cen.y);
    await pg.mouse.down();
    await pg.mouse.move(cen.x - 75, cen.y - 50, { steps: 10 });
    await pg.mouse.up();
    await frames(pg);
    const after = await lbImg(pg).boundingBox();
    assert.ok(Math.abs(after.x - (before.x - 75)) <= 1.5, `the picture moved left by the drag: ${before.x} -> ${after.x}`);
    assert.ok(Math.abs(after.y - (before.y - 50)) <= 1.5, `the picture moved up by the drag: ${before.y} -> ${after.y}`);
    assert.equal(await lightbox(pg).count(), 1, 'a drag does not close the viewer');
    assert.equal(await levelNow(pg), 800, 'a drag does not change the level');
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

test('desktop: the corner button opens the picture full size, with no selection needed', async () => {
  const doc = await pictureDoc();
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await clickAwayFromPicture(pg, doc.id);
    const corner = viewOf(pg, doc.id).locator('figure.doc-img .doc-img-open').first();
    assert.equal(await corner.getAttribute('aria-label'), 'Open picture full size', 'the corner button is labelled');
    await corner.click();
    await until(() => lightbox(pg).isVisible(), 'the corner button opens the viewer', 5000);
    await until(() => lbLoaded(pg), 'the picture loads in the viewer');
    assert.equal(await lbImg(pg).evaluate((i) => i.naturalWidth), BIG.w, 'it opens at the stored width');
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

test('desktop: a double-click on an unselected picture starts draw mode, and does not open the viewer', async () => {
  const doc = await pictureDoc();
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await clickAwayFromPicture(pg, doc.id);
    await picOf(pg, doc.id).dblclick();
    await until(() => viewOf(pg, doc.id).locator('figure.doc-img.drawing').count().then((n) => n === 1), 'draw mode starts');
    await frames(pg);
    assert.equal(await lightbox(pg).count(), 0, 'the viewer does not open for a double-click on an unselected picture');
    const bar = viewOf(pg, doc.id).locator('.doc-draw-bar');
    await until(() => bar.isVisible(), 'the draw bar shows');
    await bar.locator('button[data-act="done"]').click();
    await until(async () => (await viewOf(pg, doc.id).locator('figure.doc-img.drawing').count()) === 0, 'Done leaves draw mode');
    await saved(pg, doc.id);
  } finally {
    await closeContext(c);
  }
});

test('desktop: a pasted picture bigger than 1568 px is stored at 1568 px, and the viewer shows that stored size', async () => {
  const doc = await newDoc('Viewer paste check');
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pasteImage(pg, doc.id, blocksPng(BIG.w, BIG.h).toString('base64'));
    await until(() => viewOf(pg, doc.id).locator('figure.doc-img img').count().then((n) => n === 1), 'the pasted picture is in the sheet');
    await pictureLoaded(pg, doc.id);
    await saved(pg, doc.id);

    // Stored: the longest side is 1568 px (the browser re-encodes a pasted picture), not the 2000 px it was pasted at.
    const stored = await storedPicture(doc.id);
    assert.deepEqual(stored.size, { w: 1568, h: 1176 }, 'the stored picture is 1568 px on its longest side');
    await openByClicks(pg, doc.id);
    const nat = await lbImg(pg).evaluate((i) => ({ w: i.naturalWidth, h: i.naturalHeight }));
    assert.deepEqual(nat, stored.size, 'the viewer shows the stored size, not the original');
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

// ---- the tests: markup on a doc picture (desktop) ----------------------------------------------------------------------

test('desktop markup: a pen stroke drawn at fit and again zoomed in saves at the same picture coordinates', async () => {
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    const doc = await pastedDoc(pg, 'Markup coordinates');
    await openByClicks(pg, doc.id);
    await openMarkup(pg);
    const pts = [[0.40, 0.40], [0.50, 0.45], [0.60, 0.42]];
    await mouseStroke(pg, pts);
    await until(async () => (await markCount(pg)) === 1, 'the stroke shows on the picture at fit');
    const fitLevel = await levelNow(pg);
    // Zoom in around the middle of the stage, then draw the same picture spot again.
    const cen = await stageCentre(pg);
    await pg.mouse.move(cen.x, cen.y);
    for (let i = 0; i < 6; i++) await pg.mouse.wheel(0, -100);
    await frames(pg);
    assert.ok((await levelNow(pg)) > fitLevel * 1.5, `the wheel zoomed in: ${fitLevel}% -> ${await levelNow(pg)}%`);
    await mouseStroke(pg, pts);
    await until(async () => (await markCount(pg)) === 2, 'the second stroke shows');
    await saveMarks(pg, doc.id, 2);

    const strokes = await docStrokes(doc.id);
    assert.deepEqual(strokes.map((s) => s.k), ['pen', 'pen'], 'two pen strokes are saved');
    const [a, b] = strokes;
    // The first and last points of both strokes agree to within 1% of the picture, although one was drawn zoomed in.
    for (const [i, j] of [[0, 0], [a.p.length - 1, b.p.length - 1]]) {
      assert.ok(Math.abs(a.p[i][0] - b.p[j][0]) <= 0.01 && Math.abs(a.p[i][1] - b.p[j][1]) <= 0.01,
        `the same spot at two zoom levels: ${JSON.stringify(a.p[i])} vs ${JSON.stringify(b.p[j])}`);
    }
    assert.ok(Math.abs(a.p[0][0] - 0.4) <= 0.01 && Math.abs(a.p[0][1] - 0.4) <= 0.01, `the start is where it was drawn: ${JSON.stringify(a.p[0])}`);
    for (const s of strokes) for (const [u, v] of s.p) assert.ok(u >= 0 && u <= 1 && v >= 0 && v <= 1, 'every point is in 0..1');
    await until(async () => (await viewOf(pg, doc.id).locator('figure.doc-img svg.doc-strokes [data-stroke-id]').count()) === 2, 'the picture in the sheet shows both marks');
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

test('desktop markup: the arrow and box tools save an arrow and a box, with their points in 0..1', async () => {
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    const doc = await pastedDoc(pg, 'Markup arrow and box');
    await openByClicks(pg, doc.id);
    await openMarkup(pg);
    await markTool(pg, 'arrow').click();
    await mouseStroke(pg, [[0.2, 0.7], [0.4, 0.5]]);
    await markTool(pg, 'box').click();
    await mouseStroke(pg, [[0.6, 0.2], [0.85, 0.45]]);
    await until(async () => (await markCount(pg)) === 2, 'the arrow and the box show');
    await saveMarks(pg, doc.id, 2);
    const [arrow, box] = await docStrokes(doc.id);
    assert.equal(arrow.k, 'arrow');
    assert.equal(box.k, 'box');
    const near = (got, want) => got.every((v, i) => Math.abs(v - want[i]) <= 0.01);
    assert.ok(near(arrow.a, [0.2, 0.7, 0.4, 0.5]), `the arrow runs from where it was drawn: ${JSON.stringify(arrow.a)}`);
    assert.ok(near(box.r, [0.6, 0.2, 0.25, 0.25]), `the box spans the two corners: ${JSON.stringify(box.r)}`);
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

test('desktop markup: the colour swatch and the width slider apply to the next stroke', async () => {
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    const doc = await pastedDoc(pg, 'Markup colour and width');
    await openByClicks(pg, doc.id);
    await openMarkup(pg);
    await markBtnNamed(pg, '[aria-label="Green"]').click();
    await pg.locator('.lightbox-width').evaluate((el) => {
      el.value = '0.02';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await mouseStroke(pg, [[0.2, 0.2], [0.3, 0.3]]);
    await until(async () => (await markCount(pg)) === 1, 'the stroke shows');
    const onScreen = await pg.locator('.lightbox-marks > *').first().evaluate((e) => ({ stroke: e.getAttribute('stroke'), w: e.getAttribute('stroke-width') }));
    assert.deepEqual(onScreen, { stroke: '#3f9a5a', w: '0.02' }, 'the stroke is green and 0.02 of the picture wide');
    await saveMarks(pg, doc.id, 1);
    const [s] = await docStrokes(doc.id);
    assert.equal(s.c, '#3f9a5a', 'the saved colour is green');
    assert.equal(s.w, 0.02, 'the saved width is the slider value');
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

test('desktop markup: undo, redo and clear work on the marks (Clear can be undone), Save puts them in the doc, and they show when the viewer opens again', async () => {
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    const doc = await pastedDoc(pg, 'Markup undo and save');
    await openByClicks(pg, doc.id);
    await openMarkup(pg);
    await mouseStroke(pg, [[0.2, 0.2], [0.3, 0.3]]);
    await mouseStroke(pg, [[0.6, 0.6], [0.7, 0.5]]);
    await until(async () => (await markCount(pg)) === 2, 'two strokes');
    await pg.keyboard.press('Control+z');
    await until(async () => (await markCount(pg)) === 1, 'Ctrl+Z undoes the last stroke');
    await pg.keyboard.press('Control+Shift+z');
    await until(async () => (await markCount(pg)) === 2, 'Ctrl+Shift+Z redoes it');
    await markBtnNamed(pg, '.lightbox-undo').click();
    await until(async () => (await markCount(pg)) === 1, 'the Undo button undoes');
    await markBtnNamed(pg, '.lightbox-redo').click();
    await until(async () => (await markCount(pg)) === 2, 'the Redo button redoes');
    await markBtnNamed(pg, '.lightbox-clear').click();
    await until(async () => (await markCount(pg)) === 0, 'Clear removes every mark');
    await markBtnNamed(pg, '.lightbox-undo').click();
    await until(async () => (await markCount(pg)) === 2, 'Undo brings the cleared marks back');
    await saveMarks(pg, doc.id, 2);
    await until(async () => (await markMsg(pg).textContent()).trim() === 'Saved', 'the viewer says Saved');
    await until(async () => (await viewOf(pg, doc.id).locator('figure.doc-img svg.doc-strokes [data-stroke-id]').count()) === 2, 'the picture in the sheet shows the marks');

    // Close, and open the picture again: the saved marks show over it.
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
    await reopenPicture(pg, doc.id);
    assert.equal(await markCount(pg), 2, 'the saved marks show when the viewer opens');
    assert.equal(await markBtn(pg).count(), 1, 'a doc picture can be marked up');
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

test('desktop markup: Escape with unsaved marks warns first and the second Escape discards them; with nothing unsaved Escape leaves markup first', async () => {
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    const doc = await pastedDoc(pg, 'Markup escape');
    await openByClicks(pg, doc.id);
    await openMarkup(pg);
    await mouseStroke(pg, [[0.2, 0.2], [0.3, 0.3]]);
    await until(async () => (await markCount(pg)) === 1, 'one stroke');
    await pg.keyboard.press('Escape');
    await until(async () => (await markMsg(pg).isVisible()), 'the warning shows');
    assert.equal(await markMsg(pg).textContent(), 'Unsaved marks - Save, or press Esc again to discard', 'the warning says what to do');
    assert.equal(await lightbox(pg).count(), 1, 'the first Escape does not close the viewer');
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'the second Escape closes the viewer', 5000);
    assert.deepEqual(await docStrokes(doc.id), [], 'the unsaved marks are discarded');

    // Nothing unsaved: the first Escape leaves markup mode, and the next one closes the viewer.
    await reopenPicture(pg, doc.id);
    await openMarkup(pg);
    await pg.keyboard.press('Escape');
    await until(async () => !(await markRow(pg).isVisible()), 'Escape leaves markup mode');
    assert.equal(await lightbox(pg).count(), 1, 'the viewer is still open after leaving markup');
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
    assert.equal(await editorOf(pg, doc.id).count(), 1, 'the editor is still there');
  } finally {
    await closeContext(c);
  }
});

test('desktop markup: the close button with unsaved marks warns first, and closes on the second press', async () => {
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    const doc = await pastedDoc(pg, 'Markup close');
    await openByClicks(pg, doc.id);
    await openMarkup(pg);
    await mouseStroke(pg, [[0.2, 0.2], [0.3, 0.3]]);
    await until(async () => (await markCount(pg)) === 1, 'one stroke');
    await pg.locator('.lightbox-x').click();
    await until(async () => (await markMsg(pg).isVisible()), 'the warning shows');
    assert.equal(await lightbox(pg).count(), 1, 'the first press does not close the viewer');
    await pg.locator('.lightbox-x').click();
    await until(async () => (await lightbox(pg).count()) === 0, 'the second press closes the viewer', 5000);
    assert.deepEqual(await docStrokes(doc.id), [], 'the unsaved marks are discarded');
  } finally {
    await closeContext(c);
  }
});

test('desktop markup: right-click Draw on image still starts draw mode in the doc', async () => {
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    const doc = await pastedDoc(pg, 'Markup draw menu');
    await picOf(pg, doc.id).click({ button: 'right' });
    await until(() => pg.locator('.doc-menu [data-act="img-draw"]').isVisible(), 'the picture menu shows', 5000);
    await pg.locator('.doc-menu [data-act="img-draw"]').click();
    await until(() => viewOf(pg, doc.id).locator('figure.doc-img.drawing').count().then((n) => n === 1), 'draw mode starts', 5000);
    await viewOf(pg, doc.id).locator('.doc-draw-bar button[data-act="done"]').click();
    await until(async () => (await viewOf(pg, doc.id).locator('figure.doc-img.drawing').count()) === 0, 'Done leaves draw mode');
    assert.equal(await lightbox(pg).count(), 0, 'the menu does not open the viewer');
  } finally {
    await closeContext(c);
  }
});

// ---- the tests: the gallery of a linked folder, and the PM chat ----------------------------------------------

// A linked folder's gallery: a tap on a thumbnail shows the picture in the viewer inside the gallery, at the original's size.
test('gallery: a tap on a thumbnail shows the picture in the viewer; Escape goes back to the grid, and Escape again closes the gallery', async () => {
  const doc = await newDoc('Gallery viewer check');
  await api('POST', `/api/docs/${doc.id}/folders`, { path: '/home/user/Pictures/trip', label: 'Trip photos' });
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pg.locator('.dl-folder-open').first().click();
    await until(async () => (await pg.locator('.gal-cell.ready img').count()) === 2, 'two thumbnails load', 8000);
    await pg.locator('.gal-cell.ready').first().click();
    await until(() => lightbox(pg).isVisible(), 'the tap opens the viewer in the gallery', 5000);
    await until(() => lbLoaded(pg), 'the picture loads in the gallery viewer', 5000);
    assert.equal(await pg.locator('.gallery-grid').isVisible(), false, 'the grid is replaced by the picture');
    assert.equal(await pg.locator('.gallery-full .lightbox').count(), 1, 'the viewer sits inside the gallery');
    // The folder's picture is the original file, so the viewer shows the original's size (beach.png is 120 x 80).
    assert.deepEqual(await lbImg(pg).evaluate((i) => [i.naturalWidth, i.naturalHeight]), [120, 80], 'the original size');
    assert.equal(await levelNow(pg), 100, 'a small picture opens at 100%');
    assert.equal(await markBtn(pg).count(), 0, 'a gallery picture has no Mark up button');
    await shot(pg, 'viewer-gallery.png');

    await pg.keyboard.press('Escape');
    await until(() => pg.locator('.gallery-grid').isVisible(), 'Escape goes back to the grid', 5000);
    assert.equal(await pg.locator('.modal').count(), 1, 'the gallery is still open');
    await pg.keyboard.press('Escape');
    await until(async () => (await pg.locator('.modal').count()) === 0, 'Escape on the grid closes the gallery', 5000);
  } finally {
    await closeContext(c);
  }
});

// A picture the PM sent in the chat: its button opens the viewer full size. The mock PM answers "show me" with a picture.
test('chat: a picture in the PM chat opens in the viewer at its full size', async () => {
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    const sendsBefore = mock.seen.pmSends.length;
    await pg.locator('#pm-input').fill('show me a picture');
    await pg.locator('#pm-send').click();
    await until(() => mock.seen.pmSends.length === sendsBefore + 1, 'the PM was sent the message', 5000);
    const pic = pg.locator('#view-pm .transcript .bubble.pm .bubble-pic').first();
    await until(() => pic.isVisible(), 'the PM picture shows in the chat', 8000);
    await until(() => pic.locator('img').evaluate((i) => i.complete && i.naturalWidth > 0), 'the chat thumbnail loads', 8000);
    await pic.click();
    await until(() => lightbox(pg).isVisible(), 'the picture opens in the viewer', 5000);
    await until(() => lbLoaded(pg), 'the full picture loads in the viewer', 5000);
    assert.equal(await markBtn(pg).count(), 0, 'a chat picture has no Mark up button');
    assert.deepEqual(await lbImg(pg).evaluate((i) => [i.naturalWidth, i.naturalHeight]), [CHAT_PIC.w, CHAT_PIC.h], 'the full picture size');
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the chat viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

// ---- the tests: the phone (390x800, touch) ------------------------------------------------------------------------

test('phone: two taps on the picture open the viewer, which covers the screen; its buttons are 44 px or more and the picture fits', async () => {
  const doc = await pictureDoc();
  const c = await openPage('phone', PHONE_CTX);
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await openByTaps(pg, doc.id);
    const root = await lightbox(pg).boundingBox();
    assert.ok(Math.abs(root.x) < 0.5 && Math.abs(root.y) < 0.5 && Math.abs(root.width - PHONE.width) < 0.5 && Math.abs(root.height - PHONE.height) < 0.5,
      `the viewer covers the screen: ${JSON.stringify(root)}`);
    for (const sel of ['.lightbox-x', '.lightbox-zoom-out', '.lightbox-zoom-in', '.lightbox-fit']) {
      const b = await pg.locator(sel).boundingBox();
      assert.ok(b.width >= 44 && b.height >= 44, `${sel} is 44 px or more: ${b.width}x${b.height}`);
    }
    const s = await stageSize(pg);
    const box = await lbImg(pg).boundingBox();
    const sb = await stageOf(pg).boundingBox();
    assert.ok(box.width <= sb.width + 0.5 && box.height <= sb.height + 0.5, `the picture fits the stage: ${box.width}x${box.height} in ${s.w}x${s.h}`);
    assert.equal(await levelNow(pg), await expectedFitPercent(pg, BIG.w, BIG.h), 'the level reads the fit percent');
    const sw = await pg.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
    assert.ok(sw[0] <= sw[1], `no sideways scroll: ${sw[0]} > ${sw[1]}`);
    await shot(pg, 'viewer-phone.png');
  } finally {
    await closeContext(c);
  }
});

test('phone: two quick taps with no pause open the viewer; the second tap comes as a double-tap (click detail 2)', async () => {
  const doc = await pictureDoc();
  const c = await openPage('phone', PHONE_CTX);
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await openByTaps(pg, doc.id, 0);
    const clicks = await pg.evaluate(() => window.__clicks);
    assert.ok(clicks.includes(2), `the quick second tap came as click detail 2: ${JSON.stringify(clicks)}`);
    await pg.locator('.lightbox-x').click();
    await until(async () => (await lightbox(pg).count()) === 0, 'the close button closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

test('phone: a two-finger pinch zooms the picture in', async () => {
  const doc = await pictureDoc();
  const c = await openPage('phone', PHONE_CTX);
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await openByTaps(pg, doc.id);
    const before = await levelNow(pg);
    const cen = await stageCentre(pg);
    const cdp = await c.ctx.newCDPSession(pg);
    await cdp.send('Input.synthesizePinchGesture', { x: cen.x, y: cen.y, scaleFactor: 2, relativeSpeed: 800, gestureSourceType: 'touch' });
    await until(async () => (await levelNow(pg)) > before, 'the pinch zooms in', 5000);
    const after = await levelNow(pg);
    assert.ok(after > before && after <= 800, `the pinch raised the level within the cap: ${before}% -> ${after}%`);
    await pg.locator('.lightbox-x').tap();
    await until(async () => (await lightbox(pg).count()) === 0, 'the close button closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

test('phone: one finger drags the zoomed picture; the picture moves by the drag', async () => {
  const doc = await pictureDoc();
  const c = await openPage('phone', PHONE_CTX);
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await openByTaps(pg, doc.id);
    // Zoom in with the + button (four steps), so the picture is wider than the phone's stage.
    for (let i = 0; i < 4; i++) await pg.locator('.lightbox-zoom-in').tap();
    await until(async () => (await levelNow(pg)) > (await expectedFitPercent(pg, BIG.w, BIG.h)), 'the + button zooms in', 3000);
    const before = await lbImg(pg).boundingBox();
    const sb = await stageOf(pg).boundingBox();
    // Drag left, unless the picture's right edge is already near the stage's right edge; then drag right.
    const dx = before.x + before.width - 60 >= sb.x + sb.width ? -60 : 60;
    const cen = await stageCentre(pg);
    const cdp = await c.ctx.newCDPSession(pg);
    const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
    await touch('touchStart', [{ x: cen.x, y: cen.y }]);
    for (let i = 1; i <= 6; i++) await touch('touchMove', [{ x: cen.x + (dx * i) / 6, y: cen.y }]);
    await touch('touchEnd', []);
    // A short pause after the finger lifts, so the next tap is a fresh tap and not the tail of this drag.
    await sleep(300);
    await frames(pg);
    const after = await lbImg(pg).boundingBox();
    assert.ok(Math.abs(after.x - (before.x + dx)) <= 2, `the picture moved by the finger: ${before.x} -> ${after.x} (drag ${dx})`);
    assert.equal(await lightbox(pg).count(), 1, 'a drag does not close the viewer');
    await pg.locator('.lightbox-x').tap();
    await until(async () => (await lightbox(pg).count()) === 0, 'the close button closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

test('phone: a tap on the dark part closes the viewer', async () => {
  const doc = await pictureDoc();
  const c = await openPage('phone', PHONE_CTX);
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await openByTaps(pg, doc.id);
    await pg.touchscreen.tap(5, 5);
    await until(async () => (await lightbox(pg).count()) === 0, 'a tap on the dark part closes the viewer', 5000);
    assert.equal(await editorOf(pg, doc.id).count(), 1, 'the editor is still there');
  } finally {
    await closeContext(c);
  }
});

test('phone: a double-tap on the picture toggles between the fit and 100%', async () => {
  const doc = await pictureDoc();
  const c = await openPage('phone', PHONE_CTX);
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await openByTaps(pg, doc.id);
    const fitLevel = await levelNow(pg);
    const cen = await stageCentre(pg);
    await pg.touchscreen.tap(cen.x, cen.y);
    await pg.touchscreen.tap(cen.x, cen.y);
    await until(async () => (await levelNow(pg)) === 100, 'a double-tap goes to 100%', 3000);
    await pg.touchscreen.tap(cen.x, cen.y);
    await pg.touchscreen.tap(cen.x, cen.y);
    await until(async () => (await levelNow(pg)) === fitLevel, 'a second double-tap goes back to the fit', 3000);
    await pg.locator('.lightbox-x').tap();
    await until(async () => (await lightbox(pg).count()) === 0, 'the close button closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

// ---- the tests: markup on a phone (touch) ------------------------------------------------------------------------------

test('phone markup: one finger draws a mark, two fingers pinch without drawing, and the mark tools fit the screen', async () => {
  const c = await openPage('phone', PHONE_CTX);
  try {
    const pg = c.page;
    const doc = await pastedDoc(pg, 'Phone markup check');
    await openByTaps(pg, doc.id);
    await markBtn(pg).tap();
    await until(() => markRow(pg).isVisible(), 'the mark tools show', 3000);

    // Every control in the bar is a real tap target, and nothing runs off the phone's width.
    const controls = pg.locator('.lightbox-markrow button, .lightbox-markrow input, .lightbox-tools button');
    const n = await controls.count();
    assert.ok(n >= 12, `the mark tools and the zoom buttons are there: ${n}`);
    for (let i = 0; i < n; i++) {
      const b = await controls.nth(i).boundingBox();
      assert.ok(b.height >= 40 && b.width >= 40, `control ${i} is 40 px or more: ${b.width}x${b.height}`);
      assert.ok(b.x >= -0.5 && b.x + b.width <= PHONE.width + 0.5, `control ${i} is on the screen: x ${b.x}, width ${b.width}`);
    }
    const sw = await pg.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
    assert.ok(sw[0] <= sw[1], `no sideways scroll: ${sw[0]} > ${sw[1]}`);
    await shot(pg, 'viewer-markup-phone.png');

    // One finger draws one mark.
    const cdp = await c.ctx.newCDPSession(pg);
    const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
    const start = await onPic(pg, 0.3, 0.3);
    await touch('touchStart', [start]);
    for (let i = 1; i <= 6; i++) {
      const q = await onPic(pg, 0.3 + 0.04 * i, 0.3 + 0.02 * i);
      await touch('touchMove', [q]);
    }
    await touch('touchEnd', []);
    await until(async () => (await markCount(pg)) === 1, 'one finger draws one mark', 5000);

    // Two fingers pinch the picture in, and draw nothing.
    const before = await levelNow(pg);
    const cen = await stageCentre(pg);
    await cdp.send('Input.synthesizePinchGesture', { x: cen.x, y: cen.y, scaleFactor: 2, relativeSpeed: 800, gestureSourceType: 'touch' });
    await until(async () => (await levelNow(pg)) > before, 'the pinch zooms in', 5000);
    await frames(pg);
    assert.equal(await markCount(pg), 1, 'a pinch draws nothing');

    // The tap on Save puts the one mark in the doc. The synthetic pinch is still winding down in the browser just after it
    // returns, and a tap made then can be taken into it and send no click (about 4 runs in 10 on an unchanged copy), so wait.
    await pg.waitForTimeout(500);
    await pg.locator('.lightbox-save').tap();
    await until(async () => !(await markRow(pg).isVisible()), 'Save leaves markup mode', 5000);
    await until(async () => (await docStrokes(doc.id)).length === 1, 'the doc has the one mark', 12000);
    const [s] = await docStrokes(doc.id);
    assert.equal(s.k, 'pen', 'the mark is a pen stroke');
    assert.ok(s.p.every(([u, v]) => u >= 0 && u <= 1 && v >= 0 && v <= 1), 'the mark is in picture coordinates');
    await pg.locator('.lightbox-x').tap();
    await until(async () => (await lightbox(pg).count()) === 0, 'the close button closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

// ---- the tests: the full-resolution original (written last: the mock keeps originals for doc pictures) ----------------------

test('desktop: zoomed past 100%, the viewer asks for the full-resolution original and shows it, with the view and the scale unchanged', async () => {
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    const doc = await pastedDoc(pg, 'Original check');
    const stored = await storedPicture(doc.id);
    const orig = { w: 2400, h: 1800 };   // the same 4:3 shape as the copy, so it is accepted
    mock.setAssetOriginal(doc.id, stored.asset, { type: 'image/png', data: blocksPng(orig.w, orig.h).toString('base64') });
    await openByClicks(pg, doc.id);
    const copySrc = await lbImg(pg).getAttribute('src');
    assert.equal(await lbImg(pg).evaluate((i) => i.naturalWidth), stored.size.w, 'the display copy shows first');
    assert.equal(await pg.locator('.lightbox-sharp').isVisible(), false, 'no full resolution note at fit');

    // Zoom past 100% with the + key.
    for (let i = 0; i < 3; i++) await pg.keyboard.press('+');
    await until(async () => (await levelNow(pg)) > 100, 'the level is past 100%', 3000);
    await until(() => pg.locator('.lightbox-sharp').isVisible(), 'the full resolution note shows', 8000);
    await until(() => lbImg(pg).evaluate((i, w) => i.naturalWidth === w, orig.w), 'the original is showing', 3000);
    assert.notEqual(await lbImg(pg).getAttribute('src'), copySrc, 'the picture source switched to the original');

    // The view did not move: the picture is still drawn at the same scale, which the level text shows.
    const level = await levelNow(pg);
    const width = await lbImg(pg).evaluate((i) => parseFloat(i.style.width));
    assert.ok(Math.abs(width / stored.size.w * 100 - level) < 0.6, `the picture is drawn at ${level}%: ${width}px for ${stored.size.w}px`);
    await shot(pg, 'viewer-original.png');
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

test('desktop: a picture with no original (404) keeps its display copy when zoomed, with no message and no error', async () => {
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    // The seeded picture was added through the PM, which stores the file as it is and no original: the 404 path.
    const doc = await pictureDoc();
    const stored = await storedPicture(doc.id);
    await openFromDrawer(pg, doc.id);
    await pictureLoaded(pg, doc.id);
    await openByClicks(pg, doc.id);
    // Zoom in with + until the level is past 100% (this picture fits at about 50%).
    for (let i = 0; i < 6 && (await levelNow(pg)) <= 100; i++) await pg.keyboard.press('+');
    await until(async () => (await levelNow(pg)) > 100, 'the level is past 100%', 3000);
    await frames(pg);
    await sleep(300);
    assert.equal(await pg.locator('.lightbox-sharp').isVisible(), false, 'no full resolution note without an original');
    assert.equal(await lbImg(pg).evaluate((i) => i.naturalWidth), stored.size.w, 'the display copy is still showing');
    assert.equal(await markMsg(pg).isVisible(), false, 'no message');
    assert.equal(await lightbox(pg).count(), 1, 'the viewer stays open');
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);
  } finally {
    await closeContext(c);
  }
});

// ---- animated pictures, videos in a doc, and the gallery's video tile -------------------------------------------------
// The test files are real: a 2-frame GIF (anim.gif), a 2-second WebM (clip.webm) and an MP4 for the upload checks (clip.mp4),
// made with ffmpeg (test/fixtures). Chromium here plays WebM; an MP4 is only sent and kept.
const ANIM_BYTES = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'anim.gif'));
const CLIP_BYTES = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'clip.webm'));
const MP4_BYTES = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'clip.mp4'));
// A file pasted into the doc at the caret, the way a copied picture or video is pasted (a ClipboardEvent with a File).
async function pasteFile(pg, id, bytes, name, type) {
  await editorOf(pg, id).evaluate((el, a) => {
    const raw = Uint8Array.from(atob(a.data), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([raw], a.name, { type: a.type }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, { data: Buffer.from(bytes).toString('base64'), name, type });
}
// The video of the doc's first video block, on the page.
const videoOf = (pg, id) => viewOf(pg, id).locator('figure.doc-video video').first();
// The block nodes of a doc on the server, in order.
async function docNodes(docId) {
  return (await getDoc(docId)).blocks.map((b) => b.node);
}
// The file a doc keeps for one asset, as it is on disk (the display copy, not an original): its name and its bytes.
function storedFile(docId, asset) {
  const dir = path.join(mock.home, 'docs', docId, 'assets');
  const name = fs.readdirSync(dir).find((n) => n.startsWith(asset + '.') && !n.startsWith(asset + '.orig.'));
  assert.ok(name, 'the asset is on disk');
  return { name, bytes: fs.readFileSync(path.join(dir, name)) };
}

test('desktop: an animated GIF pasted into a doc keeps moving: stored as the GIF itself, shown and opened as a GIF, and never marked up', async () => {
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    const doc = await newDoc('Moving picture check');
    await openFromDrawer(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pasteFile(pg, doc.id, ANIM_BYTES, 'loop.gif', 'image/gif');
    await until(() => viewOf(pg, doc.id).locator('figure.doc-img.doc-img-animated img').count().then((n) => n === 1), 'the animated picture is in the sheet');
    await until(() => picOf(pg, doc.id).evaluate((img) => img.complete && img.naturalWidth > 0), 'the GIF loads in the sheet');
    await saved(pg, doc.id);

    const pic = (await docNodes(doc.id)).find((n) => n.type === 'docImage');
    assert.equal(pic.attrs.animated, true, 'the block is marked animated');
    const stored = storedFile(doc.id, pic.attrs.asset);
    assert.ok(stored.name.endsWith('.gif'), 'the server keeps a GIF');
    assert.ok(stored.bytes.equals(ANIM_BYTES), 'the stored bytes are the file as it was picked: no re-encode');
    assert.match(await picOf(pg, doc.id).getAttribute('src'), /^data:image\/gif;base64,/, 'the sheet shows the GIF itself');

    await openByClicks(pg, doc.id);
    assert.match(await lbImg(pg).getAttribute('src'), /^data:image\/gif;base64,/, 'the viewer shows the GIF itself, so it moves');
    assert.equal(await markBtn(pg).count(), 0, 'an animated picture has no Mark up button');
    await shot(pg, 'viewer-animated.png');
    await pg.keyboard.press('Escape');
    await until(async () => (await lightbox(pg).count()) === 0, 'Escape closes the viewer', 5000);

    await picOf(pg, doc.id).click({ button: 'right' });
    await until(() => pg.locator('.doc-menu [data-act="img-copy"]').isVisible(), 'the picture menu shows', 5000);
    assert.equal(await pg.locator('.doc-menu [data-act="img-draw"]').count(), 0, 'the menu has no Draw on image');
    await pg.keyboard.press('Escape');
    await until(async () => (await pg.locator('.doc-menu').count()) === 0, 'the menu closes', 5000);
    await picOf(pg, doc.id).dblclick();
    assert.equal(await viewOf(pg, doc.id).locator('figure.doc-img.drawing').count(), 0, 'a double-click does not start draw mode');
  } finally {
    await closeContext(c);
  }
});

test('desktop: a video pasted into a doc plays from the server: its controls show, a short clip loops, a seek asks for a byte range, and the caption and autoplay are saved', async () => {
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    const doc = await newDoc('Video block check');
    await openFromDrawer(pg, doc.id);
    await editorOf(pg, doc.id).click();
    await pasteFile(pg, doc.id, CLIP_BYTES, 'clip.webm', 'video/webm');
    await until(() => viewOf(pg, doc.id).locator('figure.doc-video video').count().then((n) => n === 1), 'the video block is in the sheet');
    const video = videoOf(pg, doc.id);
    await until(() => video.evaluate((v) => v.readyState >= 1), 'the video knows its length', 8000);
    assert.equal(await video.evaluate((v) => v.hasAttribute('controls')), true, 'the video has its own controls');
    assert.equal(await video.evaluate((v) => v.loop), true, 'a clip of 15 seconds or less loops');
    assert.ok(await video.evaluate((v) => v.duration) > 1.5, 'the clip is about two seconds');

    // A seek: the player asks the raw route for the bytes from that point, with a Range, and the server answers 206.
    await video.evaluate((v) => { v.currentTime = 1; });
    await until(() => video.evaluate((v) => v.currentTime >= 0.9 && !v.seeking), 'the seek lands', 5000);
    await until(() => mock.seen.mediaReads.some((r) => r.status === 206), 'the seek is answered with a byte range (206)', 5000);

    const block = viewOf(pg, doc.id).locator('figure.doc-video');
    await block.locator('.doc-video-caption').fill('The launch clip');
    await block.locator('.doc-video-caption').press('Enter');
    await block.locator('.doc-video-auto input').check();
    await until(async () => {
      const v = (await docNodes(doc.id)).find((n) => n.type === 'video');
      return v && v.attrs.caption === 'The launch clip' && v.attrs.autoplay === true;
    }, 'the caption and autoplay are saved in the block', 12000);
    const v = (await docNodes(doc.id)).find((n) => n.type === 'video');
    assert.deepEqual(Object.keys(v.attrs).sort(), ['asset', 'autoplay', 'bid', 'by', 'caption'], 'the block holds its asset, caption and autoplay (and its block id and author)');
    const stored = storedFile(doc.id, v.attrs.asset);
    assert.ok(stored.name.endsWith('.webm') && stored.bytes.equals(CLIP_BYTES), 'the server keeps the file as it was sent');
    await saved(pg, doc.id);
  } finally {
    await closeContext(c);
  }
});

test('desktop: the picture button takes an MP4, a WebM, a GIF and a WebP; another kind of video gets a clear message', async () => {
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    const doc = await newDoc('Video picker check');
    await openFromDrawer(pg, doc.id);
    const accept = (await viewOf(pg, doc.id).locator('input[type="file"][accept*="video/mp4"]').getAttribute('accept')).split(',');
    for (const t of ['video/mp4', 'video/webm', 'image/gif', 'image/webp']) assert.ok(accept.includes(t), `the picker takes ${t}`);

    // The picture button opens its menu now; Upload picture is the file picker.
    await viewOf(pg, doc.id).locator('.doc-tool[data-cmd="image"]').click();
    await until(() => pg.locator('.doc-menu [data-act="upload-picture"]').isVisible(), 'the picture menu opens');
    const chooser = pg.waitForEvent('filechooser');
    await pg.locator('.doc-menu [data-act="upload-picture"]').click();
    (await chooser).setFiles({ name: 'clip.mp4', mimeType: 'video/mp4', buffer: MP4_BYTES });
    await until(() => viewOf(pg, doc.id).locator('figure.doc-video').count().then((n) => n === 1), 'the MP4 is in the sheet', 12000);
    await saved(pg, doc.id);
    const v = (await docNodes(doc.id)).find((n) => n.type === 'video');
    assert.ok(storedFile(doc.id, v.attrs.asset).name.endsWith('.mp4'), 'the server keeps the MP4');

    await editorOf(pg, doc.id).click();
    await pasteFile(pg, doc.id, Buffer.from('not a real movie'), 'movie.mov', 'video/quicktime');
    await until(() => pg.locator('#toasts .toast', { hasText: 'Only MP4 and WebM videos can go in a doc.' }).count().then((n) => n >= 1), 'the message for another kind of video', 5000);
    assert.equal(await viewOf(pg, doc.id).locator('figure.doc-video').count(), 1, 'the refused file added no block');
  } finally {
    await closeContext(c);
  }
});

test('phone: a video block fits a 390-wide screen with no sideways scroll, and the autoplay toggle is a 44 px touch target', async () => {
  const c = await openPage('phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const pg = c.page;
    const doc = await newDoc('Video phone check');
    await openFromDrawer(pg, doc.id);
    await editorOf(pg, doc.id).tap();
    await pasteFile(pg, doc.id, CLIP_BYTES, 'clip.webm', 'video/webm');
    await until(() => viewOf(pg, doc.id).locator('figure.doc-video video').count().then((n) => n === 1), 'the video block is in the sheet', 12000);
    await until(() => videoOf(pg, doc.id).evaluate((v) => v.readyState >= 1), 'the video knows its length', 8000);
    const overflow = await viewOf(pg, doc.id).evaluate((view) => ({
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      sheet: view.querySelector('.ProseMirror').scrollWidth - view.querySelector('.ProseMirror').clientWidth,
    }));
    assert.ok(overflow.page <= 1, `the page does not scroll sideways: ${overflow.page}px`);
    assert.ok(overflow.sheet <= 1, `the sheet does not scroll sideways: ${overflow.sheet}px`);
    const box = await videoOf(pg, doc.id).boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 390, `the video is on the screen: ${JSON.stringify(box)}`);
    const toggle = await viewOf(pg, doc.id).locator('figure.doc-video .doc-video-auto').boundingBox();
    assert.ok(toggle.height >= 44, `the autoplay toggle is 44 px or more: ${toggle.height}`);
    await shot(pg, 'viewer-video-phone.png');
  } finally {
    await closeContext(c);
  }
});

test('gallery: a folder with a video lists it as a player tile that does not open the viewer, and an animated GIF in it still moves', async () => {
  const doc = await newDoc('Clips gallery check');
  await api('POST', `/api/docs/${doc.id}/folders`, { path: '/home/user/clips', label: 'Clips' });
  const c = await openPage('web', { viewport: DESK });
  try {
    const pg = c.page;
    await openFromDrawer(pg, doc.id);
    await pg.locator('.dl-folder-open').first().click();
    await until(() => pg.locator('.gal-cell.gal-video video').count().then((n) => n === 1), 'the video tile is drawn', 8000);
    await until(() => pg.locator('.gal-cell.ready img').count().then((n) => n === 1), 'the GIF tile loads', 8000);
    assert.match(await pg.locator('.gal-cell.ready img').getAttribute('src'), /^data:image\/gif;base64,/, 'the GIF tile is the GIF, not a still');
    const tile = pg.locator('.gal-cell.gal-video video');
    assert.equal(await tile.evaluate((v) => v.hasAttribute('controls') && v.muted), true, 'the tile is a player with controls, muted');
    await until(() => mock.seen.mediaReads.some((r) => r.id === 'clip.webm'), 'the tile asked the folder for its file', 8000);
    await pg.locator('.gal-cell.gal-video').click({ position: { x: 4, y: 4 } });
    await sleep(300);
    assert.equal(await lightbox(pg).count(), 0, 'a tap on a video tile does not open the viewer');
    await shot(pg, 'viewer-gallery-video.png');
  } finally {
    await closeContext(c);
  }
});

test('no JavaScript error or Content Security Policy complaint in any page during the run', async () => {
  assert.deepEqual(pageErrors, [], 'page errors');
  assert.deepEqual(cspErrors, [], 'CSP complaints');
});
