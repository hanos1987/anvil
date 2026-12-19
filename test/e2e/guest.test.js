'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Guest share end-to-end test (part of npm run e2e). Everything is real: the main backend (server/index.js, started in this
// process on 127.0.0.1 with a temp ANVIL_HOME), the guest server it starts on its own port, the owner's renderer through the gateway
// (server/web.js) behind the nginx stand-in, and the guest page in its own browser context. Two things are stand-ins: the
// wrappit CLI (a stub that prints a canned `page list` and records each `page share`), and the claude CLI (a fake PM that
// answers a guest turn by calling the real /api/guest/pm/* routes with the PM's own token, as its MCP tools would).
// Run: cd /opt/anvil && xvfb-run -a -s '-screen 0 1600x1000x24' node --test --test-concurrency=1 test/e2e/guest.test.js
// Screenshots go to /tmp/anvil-e2e/guest-*.png.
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
const { start: startBackend } = require('../../server/index.js');
const { start: startGateway } = require('../../server/web.js');

const SHOTS = '/tmp/anvil-e2e';
const DESK = { width: 1280, height: 900 };
const USER = 'owner';
const PASSWORD = crypto.randomBytes(12).toString('hex');
const BASIC = 'Basic ' + Buffer.from(`${USER}:${PASSWORD}`).toString('base64');
const TOKEN = 'guest-e2e-' + crypto.randomBytes(16).toString('hex');
const WEB_TOKEN = crypto.randomBytes(32).toString('hex');
const PROXY_SECRET = crypto.randomBytes(32).toString('hex');
const OWNER = 'owner@example.test';
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// The doc tree the owner shares: one root page with a sub-page. The root's text has a shared wrappit page, the owner's own owner link,
// and a private page name, which is what the wrappit checks in section (7) are about.
const DOC_TITLE = 'Guest test plan';
const SUB_TITLE = 'Sub notes';
const SHARED_TOKEN = crypto.randomBytes(18).toString('base64url'); // 24 characters, a read-only shared page's token
const OWNER_SECRET = 'ownersecret' + crypto.randomBytes(8).toString('hex');
const SHARED_PAGE = 'moodboard-page';
const PRIVATE_PAGE = 'plans-page';
const ROOT_TEXTS = [
  'Welcome to the plan. Start with the sketches.',
  `Moodboard: https://pages.wrappit.dev/${SHARED_TOKEN}/`,
  `Owner copy: https://pages.wrappit.dev/v/${OWNER_SECRET}`,
  `The full plan is on the page ${PRIVATE_PAGE}.`,
];
const SUB_TEXT = 'Sub page text: the budget is 5k.';
const LIVE_LINE = 'Live line from Morgan: the budget is 5k.';
const PLACEHOLDER = "Morgan hasn't shared this page yet";
const PM_REPLY = 'The plan covers the sketches and the moodboard.';

let scratch, home, backend, backendPort, guestPort, gw, gwPort = 0, standin, tlsDir, browser, pmLog, shareLog;
let savedLocalFile;
const backendLog = [];
const pageErrors = [];
const cspErrors = [];
const consoleErrors = {};
const openContexts = new Set();
// The world the tests build in order: the doc, the owner's page, and each invite's token and link.
const w = { root: null, sub: null, owner: null, sam: null, lee: null, jo: null };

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
const shot = (pg, name) => pg.screenshot({ path: path.join(SHOTS, name), animations: 'disabled' }).catch(() => {});
const pageUrl = () => `${standin.origin}/anvil/app/renderer/`;
const guestBase = () => `http://127.0.0.1:${guestPort}`;
const P = (text) => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] });
const readLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

// ---- the backend, over HTTP as the owner's page calls it --------------------------------------------------
async function owner(method, p, body) {
  const res = await fetch(BACKEND() + p, {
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
const BACKEND = () => `http://127.0.0.1:${backendPort}`;
// The root doc as the backend holds it (blocks and comments).
async function docNow(id) {
  const d = await owner('GET', `/api/docs/${id}`);
  return d.doc || d;
}
// A guest request straight to the guest server, with the invite token in the header. Returns { status, json, text, headers }.
async function guestReq(token, method, p, body, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(guestBase() + p, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (e) {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}

// ---- the browser: The owner's page -----------------------------------------------------------------------
const viewOf = (pg, id) => pg.locator(`.doc-view[data-doc="${id}"]`);
const shareBtn = (pg, id) => viewOf(pg, id).locator('.doc-tool[data-cmd="share"]');
const shareBadge = (pg, id) => shareBtn(pg, id).locator('.guest-badge');
const tabDot = (pg, id) => pg.locator(`#tabbar .tab[data-id="${id}"] .guest-tab-dot`);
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
// Opens a doc from the drawer list, and waits until its sheet has blocks.
async function openDocInOwner(pg, id) {
  await openDrawer(pg);
  await pg.locator(`#doc-list .doc-card[data-doc="${id}"]`).click();
  await until(async () => (await viewOf(pg, id).locator('.ProseMirror').locator(':scope > *').count()) > 0, 'doc sheet loaded: ' + id, 12000);
  await closeDrawer(pg);
}
// The Share dialog of a doc. It opens on its friends tab, and its invites are drawn.
async function openShare(pg, id) {
  await shareBtn(pg, id).click();
  await pg.locator('[data-testid="guest-invites"]').waitFor({ state: 'attached' });
}
async function closeShare(pg) {
  await pg.keyboard.press('Escape');
  await pg.locator('.modal').waitFor({ state: 'detached' });
}
// One invite's row in the dialog, found by the name it was given.
const rowFor = (pg, name) => pg.locator('[data-testid="guest-invite"]').filter({ hasText: name });
// the owner's own confirm box (Revoke asks first): its red button.
const confirmOk = (pg, label) => pg.locator('.modal .btn.danger', { hasText: label }).click();

// ---- the browser: the guest page -------------------------------------------------------------------
// The block that holds some words. A new doc starts with an empty first paragraph, which has no height, so blocks are found by their text.
const gBlockWith = (gp, words) => gp.locator('#g-blocks .g-block', { hasText: words }).first();
// Opens the guest page from an invite link in a context of its own. Console and page errors go to the lists for the label.
async function openGuest(link, label) {
  const ctx = await browser.newContext({ viewport: DESK });
  openContexts.add(ctx);
  const page = await ctx.newPage();
  consoleErrors[label] = consoleErrors[label] || [];
  page.on('pageerror', (e) => pageErrors.push(`${label}: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    if (/favicon/.test(m.location().url || '')) return;
    if (/Content Security Policy|Refused to/.test(m.text())) cspErrors.push(`${label}: ${m.text()}`);
    consoleErrors[label].push(m.text());
  });
  await page.goto(link, { waitUntil: 'load' });
  return { ctx, page, label };
}
async function closeGuest(g) {
  if (!g) return;
  openContexts.delete(g.ctx);
  await g.ctx.close().catch(() => {});
}
// Writes a note on the block with these words: the note card opens on the block, the text is typed and sent.
async function writeNote(gp, words, text) {
  await gBlockWith(gp, words).click();
  await gp.locator('.g-sticky-text').fill(text);
  await gp.getByRole('button', { name: 'Send to Morgan' }).click();
}

// ---- the stand-ins ---------------------------------------------------------------------------------
// The wrappit stub. Written as a function and placed in a file named wrappit, with its two paths. `page list` prints the
// pages in the state file; `page share <name> link --viewers read` makes a page read-only shared and writes the call down.
function stubMain(STATE, CALLS) {
  const fs = require('fs');
  const crypto = require('crypto');
  const args = process.argv.slice(2);
  const pages = () => JSON.parse(fs.readFileSync(STATE, 'utf8'));
  if (args[0] === 'page' && args[1] === 'list') {
    const lines = pages().map((p) => (p.state === 'private' ? `${p.name}  private  1.0 KB  -` : `${p.name}  link  1.0 KB  -  ${p.viewersWrite ? 'viewers can save  ' : ''}${p.url}`));
    process.stdout.write(lines.join('\n') + '\n');
    process.exit(0);
  }
  if (args[0] === 'page' && args[1] === 'share') {
    fs.appendFileSync(CALLS, JSON.stringify(args) + '\n');
    const list = pages();
    const p = list.find((x) => x.name === args[2]);
    if (!p) {
      process.stderr.write('no such page\n');
      process.exit(1);
    }
    p.state = 'link';
    p.viewersWrite = false;
    p.url = `https://pages.wrappit.dev/${crypto.randomBytes(18).toString('base64url')}/`;
    fs.writeFileSync(STATE, JSON.stringify(list));
    process.stdout.write(`shared ${p.name}\n`);
    process.exit(0);
  }
  process.stderr.write('unknown command\n');
  process.exit(1);
}

// The fake claude in the PM's stream-json mode. A guest turn (a user message that starts with [Guest:) is answered the way the
// PM answers one: it reads the guest's pages and one page, then sends its reply, each with the PM's own token (ANVIL_TOKEN,
// which the backend gave the child) to the real /api/guest/pm/* routes. Every call and its status goes to LOG. Any other
// message gets a plain echo.
function fakePmMain(LOG, REPLY) {
  const fs = require('fs');
  const crypto = require('crypto');
  const readline = require('readline');
  const url = process.env.ANVIL_URL;
  const token = process.env.ANVIL_TOKEN;
  const sessionId = crypto.randomUUID();
  const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  const log = (obj) => fs.appendFileSync(LOG, JSON.stringify(obj) + '\n');
  async function call(method, p, body) {
    const res = await fetch(url + p, {
      method,
      headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    log({ kind: 'call', method, path: p.split('?')[0], status: res.status, body: text.slice(0, 300) });
    return res.status;
  }
  async function handle(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      return;
    }
    if (!msg || msg.type !== 'user') return;
    const raw = msg.message && msg.message.content;
    const text = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.filter((b) => b && b.type === 'text').map((b) => b.text).join('') : '';
    let reply = `PM heard: ${text}`;
    if (/^\[Guest: /.test(text)) {
      const docId = /\((doc-[0-9a-f]{12})\)/.exec(text)[1];
      log({ kind: 'turn', docId, token: token ? 'pm' : 'none' });
      await call('GET', '/api/guest/pm/pages');
      await call('GET', `/api/guest/pm/page?id=${docId}`);
      reply = REPLY;
      await call('POST', '/api/guest/pm/reply', { text: reply });
    }
    out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } });
    out({ type: 'result', subtype: 'success', is_error: false, result: reply, session_id: sessionId });
  }
  out({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fake' });
  let chain = Promise.resolve();
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    chain = chain.then(() => handle(line));
  });
  rl.on('close', () => {
    chain = chain.then(() => process.exit(0));
  });
}

// Writes an executable script: a node shebang, then the function called with its arguments.
function writeScript(file, fn, args) {
  const body = `#!${process.execPath}\n'use strict';\n(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(', ')});\n`;
  fs.writeFileSync(file, body, { mode: 0o755 });
}

// ---- the stand-in for nginx, as docs.test.js has it -----------------------------------------------
function makeCert() {
  tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-guest-e2e-tls-'));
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

// the owner's page in its own browser context: Basic auth for the stand-in, the test CA trusted. Waits for the snapshot.
async function openOwner() {
  const ctx = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: DESK,
    httpCredentials: { username: USER, password: PASSWORD, origin: standin.origin },
  });
  openContexts.add(ctx);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(`owner: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && /Content Security Policy|Refused to/.test(m.text())) cspErrors.push(`owner: ${m.text()}`);
  });
  await page.goto(pageUrl(), { waitUntil: 'load' });
  await page.locator('#btn-menu').waitFor({ state: 'attached' });
  return { ctx, page };
}

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-guest-e2e-'));
  home = path.join(scratch, 'home');
  // The PM runs on fake claude here (the default is an agy model, which would run the real agy).
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ pm: { model: 'claude-sonnet-5-5' } }));
  const stubDir = path.join(scratch, 'stub');
  fs.mkdirSync(stubDir);
  const statePath = path.join(scratch, 'pages.json');
  shareLog = path.join(scratch, 'share-calls.jsonl');
  pmLog = path.join(scratch, 'pm-log.jsonl');
  // The canned wrappit pages: one shared read-only already, one private.
  fs.writeFileSync(statePath, JSON.stringify([
    { name: SHARED_PAGE, state: 'link', viewersWrite: false, url: `https://pages.wrappit.dev/${SHARED_TOKEN}/` },
    { name: PRIVATE_PAGE, state: 'private' },
  ]));
  const wrappitBin = path.join(stubDir, 'wrappit');
  writeScript(wrappitBin, stubMain, [statePath, shareLog]);
  const claudeBin = path.join(scratch, 'claude');
  writeScript(claudeBin, fakePmMain, [pmLog, PM_REPLY]);
  // The owner's name for the real server: a local file with ownerName, so its pages say the name the tests expect. The server
  // reads the name from this process's environment (server/local.js ownerName), so the variable is set here and put back in after().
  const localFile = path.join(scratch, 'local.json');
  fs.writeFileSync(localFile, JSON.stringify({ ownerName: 'Morgan', settingsDefaults: { setup: { done: true }, permissions: { outside: true } } })); // the first run is done; the guest server listens only while outside is on
  savedLocalFile = process.env.ANVIL_LOCAL_FILE;
  process.env.ANVIL_LOCAL_FILE = localFile;
  const env = {
    PATH: `${stubDir}:${process.env.PATH}`,
    ANVIL_HOME: home,
    ANVIL_LOCAL_FILE: localFile,
    ANVIL_PORT: '0',
    ANVIL_TOKEN: TOKEN,
    ANVIL_TMUX_SOCKET: path.join(scratch, 'tmux.sock'),
    ANVIL_CLAUDE_BIN: claudeBin,
    ANVIL_WRAPPIT_BIN: wrappitBin,
    ANVIL_WRAPPIT_PROJECTS: path.join(scratch, 'wrappit-projects.json'),
    ANVIL_CLAUDE_PROJECTS: path.join(scratch, 'claude-projects'),
    ANVIL_VOICE: 'off',
    ANVIL_USAGE: 'off',
    ANVIL_DOCS_SEED: 'off',
    ANVIL_MODELS: path.join(scratch, 'no-models'),
    ANVIL_GUEST_PORT: '0',
    ANVIL_TEST: '1',
  };
  backend = await startBackend({ env, log: (m) => backendLog.push(m) });
  backendPort = backend.ctx.config.port;
  guestPort = backend.ctx.config.guestPort;
  assert.ok(guestPort > 0, 'the guest server is listening');
  const tls = makeCert();
  standin = await startStandIn(tls, () => gwPort);
  // The gateway's proxy origin is the stand-in's own origin, so the browser's Origin header passes the gate.
  gw = await startGateway({
    webToken: WEB_TOKEN,
    proxySecret: PROXY_SECRET,
    ownerLogin: OWNER,
    backendUrl: BACKEND(),
    masterToken: TOKEN,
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
  if (backend) await backend.close();
  if (savedLocalFile === undefined) delete process.env.ANVIL_LOCAL_FILE; else process.env.ANVIL_LOCAL_FILE = savedLocalFile;
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  if (tlsDir) fs.rmSync(tlsDir, { recursive: true, force: true });
});

// ---- the tests ------------------------------------------------------------------------------------

test('Morgan makes the doc tree, and an invite for Sam: the link is shown once, and nothing of it stays on his page', async () => {
  const made = await owner('POST', '/api/docs', { title: DOC_TITLE });
  w.root = made.doc || made;
  await owner('POST', `/api/docs/${w.root.id}/ops`, { ops: ROOT_TEXTS.map((t) => ({ op: 'put', node: P(t) })) });
  const sub = await owner('POST', '/api/docs', { title: SUB_TITLE, parent: w.root.id });
  w.sub = sub.doc || sub;
  await owner('POST', `/api/docs/${w.sub.id}/ops`, { ops: [{ op: 'put', node: P(SUB_TEXT) }] });

  w.owner = await openOwner();
  const pg = w.owner.page;
  await openDocInOwner(pg, w.root.id);
  await openShare(pg, w.root.id);
  await pg.locator('[data-testid="guest-name"]').fill('Sam');
  assert.equal(await pg.locator('[data-testid="guest-days"]').inputValue(), '7', 'the link works for 7 days by default');
  await pg.locator('[data-testid="guest-create"]').click();
  const link = await until(async () => {
    const v = await pg.locator('[data-testid="guest-link"]').inputValue();
    return v.includes('#t=') ? v : '';
  }, 'the new link is shown');
  const m = new RegExp(`^http://127\\.0\\.0\\.1:${guestPort}/g/#t=([A-Za-z0-9_-]{43})$`).exec(link);
  assert.ok(m, 'the link is the guest server address with the token in the fragment: ' + link);
  w.sam = { link, token: m[1] };
  assert.match(await pg.locator('[data-testid="guest-link-box"]').textContent(), /Shown once/);
  await until(async () => (await rowFor(pg, 'Sam').count()) === 1, 'Sam is in the list');
  assert.match(await rowFor(pg, 'Sam').textContent(), /expires in 7 days/);
  await shot(pg, 'guest-share-dialog.png');

  // Shown once: close the dialog, open it again, and the link is gone from the page. The server keeps only a hash of it.
  await closeShare(pg);
  await openShare(pg, w.root.id);
  assert.equal(await pg.locator('[data-testid="guest-link"]').inputValue(), '', 'the link is not kept on the page');
  assert.equal(await pg.locator('[data-testid="guest-link-box"]').isHidden(), true, 'the link box is hidden again');
  await until(async () => (await rowFor(pg, 'Sam').count()) === 1, 'Sam is still in the list');
  await closeShare(pg);
  const invites = await owner('GET', `/api/guest/invites?doc=${w.root.id}`);
  assert.equal(JSON.stringify(invites).includes(w.sam.token), false, 'the list never shows the token');
  const onDisk = fs.readFileSync(path.join(home, 'guest', 'invites.json'), 'utf8');
  assert.equal(onDisk.includes(w.sam.token), false, 'the token is not written to disk');
});

test('Sam opens the link in a second browser: he sees the doc and its sub-pages, and the token leaves the address bar', async () => {
  w.samPage = await openGuest(w.sam.link, 'sam');
  const gp = w.samPage.page;
  await gp.locator('#g-page').waitFor({ state: 'visible' });
  assert.equal(await gp.locator('#g-title').textContent(), DOC_TITLE);
  assert.equal(await gp.locator('#g-who').textContent(), 'Viewing as Sam');
  assert.ok((await gp.locator('#g-blocks').textContent()).includes(ROOT_TEXTS[0]), 'the first paragraph is shown');
  // The sub-page is in the tree, and opens.
  const tree = gp.locator('#g-tree .g-tree-item');
  assert.ok((await tree.allTextContents()).includes(SUB_TITLE), 'the sub-page is in the page list');
  await gp.locator('#g-tree .g-tree-item', { hasText: SUB_TITLE }).click();
  await until(async () => (await gp.locator('#g-title').textContent()) === SUB_TITLE, 'the sub-page opens');
  assert.ok((await gp.locator('#g-blocks').textContent()).includes(SUB_TEXT));
  await gp.locator('#g-tree .g-tree-item', { hasText: DOC_TITLE }).click();
  await until(async () => (await gp.locator('#g-title').textContent()) === DOC_TITLE, 'back to the root');
  // The token is out of the address bar and out of storage. It lives in the page only.
  const url = new URL(gp.url());
  assert.equal(url.hash, '', 'the fragment is gone from the address bar');
  assert.equal(url.search, '');
  assert.equal(gp.url().includes(w.sam.token), false);
  const stored = await gp.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length }));
  assert.deepEqual(stored, { local: 0, session: 0 }, 'nothing is stored in the browser');
  await shot(gp, 'guest-page.png');
});

test('Morgan edits the doc, and Sam sees it without reloading', async () => {
  await owner('POST', `/api/docs/${w.root.id}/ops`, { ops: [{ op: 'put', node: P(LIVE_LINE) }] });
  const gp = w.samPage.page;
  await until(async () => (await gp.locator('#g-blocks').textContent()).includes(LIVE_LINE), 'the live line reaches Sam', 12000);
});

test('Sam adds notes: Morgan sees the badge and the tab dot, approves one as a comment, rejects one, and edits then approves one', async () => {
  const gp = w.samPage.page;
  const pg = w.owner.page;
  // the owner has the tray closed. The first note goes in as a typed note on the first block.
  await closeShare(pg).catch(() => {});
  await writeNote(gp, ROOT_TEXTS[0], 'Please check the budget numbers.');
  await until(async () => (await gp.locator('#g-my-notes li', { hasText: 'Please check the budget numbers.' }).count()) === 1, 'Sam sees his note as pending');
  await until(async () => (await shareBadge(pg, w.root.id).textContent()) === '1', 'the Share button shows one new note');
  assert.equal(await shareBadge(pg, w.root.id).isHidden(), false);
  await until(async () => (await tabDot(pg, w.root.id).count()) === 1, 'the doc tab has the dot');
  await shot(pg, 'guest-badge.png');

  // the owner opens the tray: the note is labelled with Sam, and opening it marks it seen (the badge and dot go).
  await openShare(pg, w.root.id);
  await pg.locator('[data-testid="guest-tab-notes"]').click();
  const cardA = pg.locator('[data-testid="guest-note"]', { hasText: 'Please check the budget numbers.' });
  await until(async () => (await cardA.count()) === 1, 'the note is in the tray');
  assert.equal((await cardA.locator('.guest-name-chip').textContent()).trim(), 'Sam');
  await cardA.locator('[data-testid="guest-approve-comment"]').click();
  await until(async () => (await cardA.count()) === 0, 'the note leaves the tray once approved');
  await until(async () => {
    const d = await docNow(w.root.id);
    return Object.values(d.comments || {}).some((c) => c.text === 'Sam (guest): Please check the budget numbers.');
  }, 'the approved note is a comment in the doc');
  await until(async () => (await shareBadge(pg, w.root.id).isHidden()) === true, 'the badge clears once the tray has been seen');
  await until(async () => (await tabDot(pg, w.root.id).count()) === 0, 'the tab dot clears once the tray has been seen');
  await shot(pg, 'guest-tray.png');
  await closeShare(pg);
  // Sam sees his approved note as approved.
  await until(async () => (await gp.locator('#g-my-notes .g-chip-approved').count()) === 1, 'Sam sees his note approved');

  // A second note, rejected: it leaves Sam's view, and nothing changes in the doc.
  const before = Object.keys((await docNow(w.root.id)).comments || {}).length;
  await writeNote(gp, ROOT_TEXTS[0], 'Remove this paragraph please.');
  await until(async () => (await shareBadge(pg, w.root.id).textContent()) === '1', 'the second note shows on the badge');
  await openShare(pg, w.root.id);
  await pg.locator('[data-testid="guest-tab-notes"]').click();
  const cardB = pg.locator('[data-testid="guest-note"]', { hasText: 'Remove this paragraph please.' });
  await until(async () => (await cardB.count()) === 1, 'the second note is in the tray');
  await cardB.locator('[data-testid="guest-reject"]').click();
  await until(async () => (await cardB.count()) === 0, 'the rejected note leaves the tray');
  await closeShare(pg);
  await until(async () => (await gp.locator('#g-my-notes li', { hasText: 'Remove this paragraph please.' }).count()) === 0, 'Sam loses the rejected note');
  assert.equal(Object.keys((await docNow(w.root.id)).comments || {}).length, before, 'a rejected note changes nothing in the doc');

  // A third note, edited by the owner before he approves it: the edited words are the ones that go in.
  await writeNote(gp, ROOT_TEXTS[0], 'Make the title shorter.');
  await until(async () => (await shareBadge(pg, w.root.id).textContent()) === '1', 'the third note shows on the badge');
  await openShare(pg, w.root.id);
  await pg.locator('[data-testid="guest-tab-notes"]').click();
  const cardC = pg.locator('[data-testid="guest-note"]', { hasText: 'Make the title shorter.' });
  await until(async () => (await cardC.count()) === 1, 'the third note is in the tray');
  await cardC.locator('[data-testid="guest-edit-toggle"]').click();
  await cardC.locator('[data-testid="guest-edit"]').fill('Make the title much shorter, please.');
  await cardC.locator('[data-testid="guest-approve-comment"]').click();
  await until(async () => {
    const d = await docNow(w.root.id);
    return Object.values(d.comments || {}).some((c) => c.text === 'Sam (guest): Make the title much shorter, please.');
  }, 'the edited note goes into the doc as Morgan wrote it');
  await closeShare(pg);
});

test('pace: with one note a minute allowed, Sam gets the friendly slow-down message on his second quick note', async () => {
  const pg = w.owner.page;
  await openShare(pg, w.root.id);
  await pg.locator('[data-testid="guest-name"]').fill('Lee');
  await pg.locator('[data-testid="guest-create"]').click();
  const link = await until(async () => {
    const v = await pg.locator('[data-testid="guest-link"]').inputValue();
    return v.includes('#t=') ? v : '';
  }, 'Lee gets a link');
  w.lee = { link, token: /#t=([A-Za-z0-9_-]{43})$/.exec(link)[1] };
  const row = rowFor(pg, 'Lee');
  await row.locator('summary').click();
  await row.locator('[data-testid="guest-limit"][data-key="notesPerMin"]').fill('1');
  await row.locator('[data-testid="guest-limits-save"]').click();
  await until(async () => {
    const list = await owner('GET', `/api/guest/invites?doc=${w.root.id}`);
    const lee = list.invites.find((i) => i.name === 'Lee');
    return lee && lee.limits.notesPerMin === 1;
  }, 'the limit is saved on the server');
  await closeShare(pg);

  w.leePage = await openGuest(w.lee.link, 'lee');
  const gp = w.leePage.page;
  await gp.locator('#g-page').waitFor({ state: 'visible' });
  await writeNote(gp, ROOT_TEXTS[0], 'First quick note.');
  await until(async () => (await gp.locator('#g-my-notes li', { hasText: 'First quick note.' }).count()) === 1, 'the first note goes through');
  await writeNote(gp, ROOT_TEXTS[0], 'Second quick note.');
  const err = gp.locator('.g-sticky-err');
  await until(async () => /Slow down a little: you can add another note in \d+ seconds\./.test(await err.textContent()), 'the slow-down message shows');
  assert.equal(await gp.locator('#g-my-notes li', { hasText: 'Second quick note.' }).count(), 0, 'the second note is not kept');
  await shot(gp, 'guest-pace.png');
});

test('pause: Morgan pauses Lee and Lee sees the paused page; Morgan resumes and Lee gets the doc back', async () => {
  const pg = w.owner.page;
  const gp = w.leePage.page;
  await openShare(pg, w.root.id);
  const row = rowFor(pg, 'Lee');
  await row.locator('[data-testid="guest-pause"]').check();
  await until(async () => (await gp.locator('#g-status').textContent()).includes('Morgan has paused your access for now.'), 'Lee sees the paused page', 12000);
  assert.equal(await gp.locator('#g-status').isVisible(), true);
  await shot(gp, 'guest-paused.png');
  // the owner turns it back on. The paused page checks once a minute and comes back on its own, with no reload.
  await rowFor(pg, 'Lee').locator('[data-testid="guest-pause"]').uncheck();
  await until(async () => {
    const list = await owner('GET', `/api/guest/invites?doc=${w.root.id}`);
    return list.invites.find((i) => i.name === 'Lee').paused === false;
  }, 'the resume is saved on the server');
  await until(
    async () => (await gp.locator('#g-page').isVisible()) && (await gp.locator('#g-title').textContent()) === DOC_TITLE,
    'Lee gets the doc back on his own',
    80000,
  );
  await closeShare(pg);
});

test('revoke: Morgan revokes Sam; Sam sees the expired or revoked message, and the old link is dead', async () => {
  const pg = w.owner.page;
  await openShare(pg, w.root.id);
  await rowFor(pg, 'Sam').locator('[data-testid="guest-revoke"]').click();
  await confirmOk(pg, 'Revoke');
  await until(async () => (await rowFor(pg, 'Sam').locator('.guest-chip').textContent()).includes('Revoked'), 'Sam shows as revoked');
  await closeShare(pg);
  const gp = w.samPage.page;
  await until(async () => (await gp.locator('#g-status').textContent()).includes('This invite link has expired or was revoked'), 'Sam sees the revoked message', 12000);
  const me = await guestReq(w.sam.token, 'GET', '/g/api/me');
  assert.equal(me.status, 401, 'the old link no longer works');
  assert.deepEqual(me.json, { error: 'unauthorized' });
  const doc = await guestReq(w.sam.token, 'GET', `/g/api/doc/${w.root.id}`);
  assert.equal(doc.status, 401);
  await closeGuest(w.samPage);
  w.samPage = null;
});

test('wrappit pages: Sam gets a working link for the shared page and the placeholder for the rest; Morgan shares a page only by ticking it', async (t) => {
  const pg = w.owner.page;
  // Jo is the guest for the page and chat tests. Chat is turned on before Jo opens the link, so the chat panel is ready.
  await openShare(pg, w.root.id);
  await pg.locator('[data-testid="guest-name"]').fill('Jo');
  await pg.locator('[data-testid="guest-create"]').click();
  const link = await until(async () => {
    const v = await pg.locator('[data-testid="guest-link"]').inputValue();
    return v.includes('#t=') ? v : '';
  }, 'Jo gets a link');
  w.jo = { link, token: /#t=([A-Za-z0-9_-]{43})$/.exec(link)[1] };
  await rowFor(pg, 'Jo').locator('[data-testid="guest-chat-switch"]').check();
  await until(async () => {
    const list = await owner('GET', `/api/guest/invites?doc=${w.root.id}`);
    const jo = list.invites.find((i) => i.name === 'Jo');
    return jo && jo.limits.chatEnabled === true;
  }, 'chat is on for Jo');

  // Nothing is shared yet: the share calls are empty, and the private page is not ticked.
  assert.deepEqual(readLines(shareLog), [], 'no page has been shared');
  const privateRow = pg.locator('[data-testid="guest-page"][data-name="plans-page"]');
  await until(async () => (await privateRow.count()) === 1, 'the private page is in the Wrappit pages list');
  assert.equal(await privateRow.locator('[data-testid="guest-page-tick"]').isChecked(), false, 'the private page is not ticked');
  assert.equal(await pg.locator('.guest-apply button').isDisabled(), true, 'Apply is off with nothing ticked');
  await shot(pg, 'guest-pages.png');
  await closeShare(pg);

  w.joPage = await openGuest(w.jo.link, 'jo');
  const gp = w.joPage.page;
  await gp.locator('#g-page').waitFor({ state: 'visible' });
  // The shared page is a real link to its read-only address, in a new tab.
  const shared = gp.locator(`#g-blocks a[href^="https://pages.wrappit.dev/"]`);
  await until(async () => (await shared.count()) === 1, 'the shared page is a link');
  assert.equal(await shared.textContent(), SHARED_PAGE);
  assert.equal(await shared.getAttribute('href'), `https://pages.wrappit.dev/${SHARED_TOKEN}/`);
  assert.equal(await shared.getAttribute('target'), '_blank');
  // The owner link and the private name are placeholders.
  const blocksText = await gp.locator('#g-blocks').textContent();
  assert.equal(blocksText.split(PLACEHOLDER).length - 1, 2, 'the owner link and the private page name are both placeholders');
  assert.equal(blocksText.includes(PRIVATE_PAGE), false, 'the private page name is not shown');
  assert.equal(blocksText.includes(OWNER_SECRET), false, 'the owner link is not shown');
  // The owner token is nowhere in the page, in its markup, or in what the guest server answered.
  const html = await gp.content();
  assert.equal(html.includes(OWNER_SECRET), false, 'the owner token is not in the guest page');
  assert.equal(html.includes('/v/'), false, 'no owner link path is in the guest page');
  const net = await guestReq(w.jo.token, 'GET', `/g/api/doc/${w.root.id}`);
  assert.equal(net.text.includes(OWNER_SECRET), false, 'the owner token is not in the doc answer');
  const tree = await guestReq(w.jo.token, 'GET', '/g/api/tree');
  assert.equal(tree.text.includes(OWNER_SECRET), false);
  // A click on the shared link opens it in a new tab (the page is stubbed here: the test has no network).
  await gp.context().route('https://pages.wrappit.dev/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<p>shared page</p>' }));
  const popupPromise = gp.context().waitForEvent('page');
  await shared.click();
  const popup = await popupPromise;
  await popup.waitForLoadState('load').catch(() => {});
  assert.equal(popup.url(), `https://pages.wrappit.dev/${SHARED_TOKEN}/`, 'the link opens its page in a new tab');
  await popup.close();

  // the owner ticks the private page and applies. The first guest page stays open through it (see the diagnostic below). The stub runs exactly the read-only share, and Jo gets the link.
  await openShare(pg, w.root.id);
  await pg.locator('[data-testid="guest-page"][data-name="plans-page"] [data-testid="guest-page-tick"]').check();
  await pg.locator('.guest-apply button').click();
  await until(async () => (await pg.locator('.guest-result').textContent()).includes('Shared 1 page read-only: plans-page.'), 'Morgan sees the share result');
  const calls = readLines(shareLog);
  assert.deepEqual(calls, [['page', 'share', PRIVATE_PAGE, 'link', '--viewers', 'read']], 'wrappit runs exactly the read-only share, once');
  await closeShare(pg);

  // Diagnostic: a guest who keeps the page open is not told of a share (no doc change, so no wake). Recorded, not asserted.
  await sleep(6000);
  const stillOpen = await gp.locator('#g-blocks a', { hasText: PRIVATE_PAGE }).count();
  t.diagnostic(`open guest page shows the new share without a reload: ${stillOpen === 1 ? 'yes' : 'no'}`);
  await closeGuest(w.joPage);

  w.joPage = await openGuest(w.jo.link, 'jo-after');
  const gp2 = w.joPage.page;
  await gp2.locator('#g-page').waitFor({ state: 'visible' });
  const newLink = gp2.locator('#g-blocks a', { hasText: PRIVATE_PAGE });
  await until(async () => (await newLink.count()) === 1, 'Jo sees the newly shared page as a link', 12000);
  const href = await newLink.getAttribute('href');
  assert.match(href, /^https:\/\/pages\.wrappit\.dev\/[A-Za-z0-9_-]{20,64}\/$/);
  assert.equal(href.includes(OWNER_SECRET), false);
  assert.equal((await gp2.locator('#g-blocks').textContent()).split(PLACEHOLDER).length - 1, 1, 'only the owner link is a placeholder now');
  await closeGuest(w.joPage);
  w.joPage = null;
});

test('chat: Jo asks the helper a question, the helper answers through the guest routes, and Morgan sees it in the tray', async () => {
  const pg = w.owner.page;
  w.joPage = await openGuest(w.jo.link, 'jo-chat');
  const gp = w.joPage.page;
  await gp.locator('#g-page').waitFor({ state: 'visible' });
  await gp.locator('#g-chat-text').fill('What is this plan about?');
  await gp.locator('#g-chat-send').click();
  await until(async () => (await gp.locator('#g-chat-log li.g-bubble-pm', { hasText: PM_REPLY }).count()) === 1, 'Jo sees the reply', 25000);
  assert.ok(await gp.locator('#g-chat-log li.g-bubble-guest', { hasText: 'What is this plan about?' }).count(), 'Jo sees his own message');
  await shot(gp, 'guest-chat.png');

  // The helper's calls: the PM token reached the guest routes, and each one was answered with 200.
  const calls = readLines(pmLog);
  const turn = calls.find((c) => c.kind === 'turn');
  assert.ok(turn && turn.docId === w.root.id, 'the turn is for the doc of the invite');
  const statuses = calls.filter((c) => c.kind === 'call').map((c) => `${c.method} ${c.path} ${c.status}`);
  assert.deepEqual(statuses, [
    'GET /api/guest/pm/pages 200',
    'GET /api/guest/pm/page 200',
    'POST /api/guest/pm/reply 200',
  ]);

  // the owner's tray: the activity lists what Jo asked and what the helper said.
  await openShare(pg, w.root.id);
  await pg.locator('[data-testid="guest-tab-notes"]').click();
  const act = pg.locator('[data-testid="guest-activity-item"]', { hasText: 'What is this plan about?' });
  await until(async () => (await act.count()) === 1, 'the activity shows the question', 12000);
  assert.match(await act.textContent(), new RegExp(PM_REPLY.replace(/\./g, '\\.')));
  await shot(pg, 'guest-activity.png');
  await closeShare(pg);
  await closeGuest(w.joPage);
  w.joPage = null;
});

test('security: the guest page has the CSP and no inline script, makes no console errors, and cannot reach Morgan\'s API with its token', async () => {
  const page = await guestReq(null, 'GET', '/g/');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-security-policy'), CSP);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(page.text), false, 'no inline script in the guest page');
  const script = await guestReq(null, 'GET', '/g/guest.js');
  assert.equal(script.headers.get('content-security-policy'), CSP, 'the script is served with the CSP too');
  // The guest page as a guest sees it: the errors from its own loads are none, and no CSP complaint came from it.
  const jo = await openGuest(w.jo.link, 'jo-sec');
  await jo.page.locator('#g-page').waitFor({ state: 'visible' });
  await sleep(500);
  assert.deepEqual(consoleErrors['jo-sec'], [], 'no console errors on the guest page');
  // From the guest page: its own origin refuses every path that is not on the list, with its token or not.
  const probes = await jo.page.evaluate(async (token) => {
    const out = {};
    for (const [key, p, headers] of [
      ['docs', '/api/docs', { Authorization: 'Bearer ' + token }],
      ['state', '/api/state', { Authorization: 'Bearer ' + token }],
      ['guestAdmin', '/api/guest/invites', { Authorization: 'Bearer ' + token }],
      ['guestDocPath', '/g/api/docs', { Authorization: 'Bearer ' + token }],
      ['queryToken', '/g/api/me?token=' + token, {}],
    ]) {
      const r = await fetch(p, { headers });
      out[key] = r.status;
    }
    return out;
  }, w.jo.token);
  assert.deepEqual(probes, { docs: 403, state: 403, guestAdmin: 403, guestDocPath: 403, queryToken: 401 }, 'the guest origin refuses everything else');
  await closeGuest(jo);
  // the owner's own server, from outside: the guest token is refused on the main port (no guest route there).
  for (const p of ['/api/docs', `/api/docs/${w.root.id}`, '/api/state', '/api/guest/invites']) {
    const r = await fetch(BACKEND() + p, { headers: { Authorization: 'Bearer ' + w.jo.token } });
    assert.equal(r.status, 401, `the main port refuses the guest token on ${p}`);
  }
  // the owner's token still works on the main port (the check above is not a broken server).
  const ok = await fetch(BACKEND() + '/api/docs', { headers: { Authorization: 'Bearer ' + TOKEN } });
  assert.equal(ok.status, 200);
});

test('nothing went wrong in any page: no uncaught errors and no CSP complaints across the run', () => {
  assert.deepEqual(pageErrors, [], 'no uncaught page errors');
  assert.deepEqual(cspErrors, [], 'no CSP complaints');
});
