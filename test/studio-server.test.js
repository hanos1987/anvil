'use strict';
process.env.ANVIL_OWNER_NAME = 'Sam'; // the owner's name in the text the server shows
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for the Studio modes' server side (M2, Web mode): the ported registry on a real linkedom page, the media pane's web
// address guard, chat_show_media's limits, the real backend's /api/studio routes (roles, the guest-turn lock, the upload, the
// export, the websocket push), the keyed preview (its key, its CSP, no token in it, only the page and the uploads), the PM's
// view note for a Studio mode, and the gateway relaying the preview with no web token and letting Anvil's page frame it.
// Everything runs in temp folders on 127.0.0.1; nothing touches a real Anvil.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const WebSocket = require('ws');

const REPO = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fake-claude.js');
const TOKEN = 'studio-test-token-' + crypto.randomBytes(8).toString('hex');
const S = {};

const studio = (name) => import(path.join(REPO, 'server', 'studio', name));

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

/** One request to the test backend with the given bearer token (none when token is null). Returns { status, body, headers, text }. */
async function api(method, p, body, token = TOKEN, extra = {}) {
  const headers = { ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (Buffer.isBuffer(body)) payload = body;
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`http://127.0.0.1:${S.port}${p}`, { method, headers, body: payload });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, headers: res.headers, text };
}

const act = (name, input = {}, token = TOKEN) => api('POST', '/api/studio/action', { name, input }, token);

async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

before(() => {
  S.tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-studio-test-'));
});

after(async () => {
  if (S.gw) await S.gw.close();
  if (S.ws) S.ws.terminate();
  if (S.handle) await S.handle.close();
  if (S.sock) spawnSync('tmux', ['-S', S.sock, 'kill-server'], { stdio: 'ignore' });
  fs.rmSync(S.tmp, { recursive: true, force: true });
});

// ---- the registry on its own -------------------------------------------------------------------------------------

/** A fresh workspace in its own folder, and a ctx for the registry's commands. */
async function freshWorkspace(by = 'you') {
  const { Workspace } = await studio('workspace.mjs');
  const dir = fs.mkdtempSync(path.join(S.tmp, 'ws-'));
  fs.mkdirSync(path.join(dir, 'assets'));
  const ws = new Workspace(dir);
  const ctx = { ws, by, assetDir: path.join(dir, 'assets'), ownHosts: ['site.example.test'], mode: () => 'web', setMode: () => 1, setPane: () => 1 };
  return { ws, ctx, dir };
}

test('registry: web edits on the real page set text, insert and remove, keep ids stable, and undo and redo restore them', async () => {
  const { runAction } = await studio('registry.mjs');
  const { ws, ctx } = await freshWorkspace();
  const run = (name, input) => runAction(ctx, name, input);
  const outline = await run('web_get_outline', {});
  const h1 = /\[(e\d+)\] <h1>/.exec(outline)[1];
  const footer = /\[(e\d+)\] <footer>/.exec(outline)[1];
  const startHtml = ws.state.web.html;

  assert.match(await run('web_set_text', { id: h1, text: 'Hello Anvil' }), /set/);
  assert.match(ws.state.web.html, /<h1 data-anvil-id="[^"]+">Hello Anvil<\/h1>/);
  assert.equal(/\[(e\d+)\] <h1>/.exec(await run('web_get_outline', {}))[1], h1, 'the h1 keeps its id after an edit');

  await run('web_insert_html', { target_id: footer, position: 'before', html: '<section class="new"><p>Added</p></section>' });
  const after1 = await run('web_get_outline', {});
  const added = /\[(e\d+)\] <section\.new>/.exec(after1);
  assert.ok(added, 'the new section is in the outline with an id');
  assert.equal(/\[(e\d+)\] <footer>/.exec(after1)[1], footer, 'the footer keeps its id');
  assert.match(await run('web_find', { text: 'Added' }), /<p> "Added"/);

  await run('web_remove_element', { id: added[1] });
  assert.doesNotMatch(ws.state.web.html, /class="new"/);
  await assert.rejects(run('web_set_text', { id: added[1], text: 'x' }), /No element with id/);

  // Three steps, each named; undo walks back through them, redo brings the last one back.
  const history = await run('history_list', {});
  assert.equal(history.split('\n').length, 3);
  assert.match(history, /Set text of e\d+ \(by you/);
  await run('undo', {});
  assert.match(ws.state.web.html, /class="new"/, 'undo brings the removed section back');
  await run('undo', {});
  assert.doesNotMatch(ws.state.web.html, /class="new"/);
  await run('undo', {});
  assert.equal(ws.state.web.html, startHtml, 'three undos give the starter page back');
  assert.equal(await run('undo', {}), 'Nothing to undo.');
  await run('redo', {});
  assert.match(ws.state.web.html, /Hello Anvil/, 'redo sets the text again');
  assert.ok(ws.publicState().canRedo);

  // Inline event handlers and Anvil's own id attribute are refused; bad input is refused before it runs.
  await assert.rejects(run('web_set_attribute', { id: h1, name: 'onclick', value: 'x()' }), /event handlers/);
  await assert.rejects(run('web_set_attribute', { id: h1, name: 'data-anvil-id', value: 'e1' }), /managed by Anvil/);
  await assert.rejects(run('web_set_text', { id: h1 }), /Missing "text"/);
  await assert.rejects(run('web_set_text', { id: h1, text: 'x', extra: 1 }), /Unknown field/);
  await assert.rejects(run('doc_get', {}), /Unknown command/);
  ws.close();
});

test('registry: set_mode asks the pages to switch, set_tool takes the Web tools, get_state names the mode', async () => {
  const { runAction, ACTIONS } = await studio('registry.mjs');
  const { ws, ctx } = await freshWorkspace('PM');
  const modes = [];
  ctx.setMode = (m) => (modes.push(m), 2);
  assert.equal(await runAction(ctx, 'set_mode', { mode: 'web' }), 'Mode is now web.');
  assert.equal(await runAction(ctx, 'set_mode', { mode: 'home' }), 'Mode is now home.');
  assert.deepEqual(modes, ['web', 'home']);
  await assert.rejects(runAction(ctx, 'set_mode', { mode: 'office' }), /must be one of/);
  assert.match(await runAction(ctx, 'set_tool', { tool: 'text' }), /text/);
  assert.equal(ws.state.tool, 'text');
  await assert.rejects(runAction(ctx, 'set_tool', { tool: 'brush' }), /isn't in web mode/);
  assert.match(await runAction(ctx, 'get_state', {}), /Mode: web \| Web cursor tool: text/);
  // Exactly the commands M2, M3 and M4 carry (no image_ai_redraw: ComfyUI stays off; no Blender).
  assert.deepEqual(ACTIONS.map((a) => a.name).sort(), [
    '3d_add', '3d_add_model', '3d_background', '3d_bulk', '3d_close_land', '3d_collider', '3d_duplicate', '3d_get', '3d_goto', '3d_land_art', '3d_land_get', '3d_layers', '3d_look', '3d_marker_edit', '3d_markers', '3d_open_land', '3d_probe', '3d_remove', '3d_replace', '3d_report_bounds', '3d_select', '3d_select_many', '3d_shape', '3d_terrain', '3d_update', '3d_water', '3d_window_check',
    'asset_add_file', 'asset_add_url', 'asset_list', 'asset_place', 'asset_remove', 'chat_show_media', 'flow_add_box', 'flow_connect',
    'flow_disconnect', 'flow_remove_box', 'flow_update_box', 'get_state', 'history_list', 'image_adjust', 'image_close',
    'image_diff', 'image_draw', 'image_export', 'image_fill', 'image_filter', 'image_get', 'image_layer', 'image_look', 'image_new',
    'image_open', 'image_probe', 'image_render_code', 'image_select', 'image_text', 'image_transform', 'redo', 'set_mode', 'set_tool',
    'ui_set_pane', 'undo', 'web_export_html', 'web_find', 'web_get_element', 'web_get_outline', 'web_get_page_css',
    'web_insert_html', 'web_remove_element', 'web_replace_element', 'web_replace_page', 'web_select', 'web_set_attribute',
    'web_set_page_css', 'web_set_style', 'web_set_text', 'web_set_title',
  ]);
  ws.close();
});

test('asset_add_url: only http(s) on the public web; this computer, private and home networks, the tailnet and Anvil itself are refused', async () => {
  const { runAction } = await studio('registry.mjs');
  const { checkAssetUrl } = await studio('urlguard.mjs');
  const { ws, ctx } = await freshWorkspace();
  const refused = [
    'ftp://example.com/a.png', 'file:///etc/passwd', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'not a url',
    'http://localhost:11460/api/state', 'http://LOCALHOST./x.png', 'http://foo.localhost/x.png',
    'http://127.0.0.1/x.png', 'http://127.1.2.3/x.png', 'http://2130706433/x.png', 'http://0x7f.1/x.png', 'http://0.0.0.0/x.png',
    'http://10.1.2.3/x.png', 'http://172.16.0.1/x.png', 'http://172.31.255.255/x.png', 'http://192.168.1.10/x.png',
    'http://100.64.1.2/x.png', 'http://100.127.0.1/x.png', 'http://169.254.169.254/latest', 'https://printer.local/x.png',
    'https://owner.example-tailnet.ts.net:11460/api/state', 'http://[::1]/x.png', 'http://[::]/x.png', 'http://[fd7a:115c:a1e0::1]/x.png',
    'http://[fc00::1]/x.png', 'http://[fe80::1]/x.png', 'http://[::ffff:127.0.0.1]/x.png', 'http://[::ffff:192.168.0.1]/x.png',
    'https://site.example.test/anvil/api/state', 'https://www.site.example.test/x.png', 'http://intranet/x.png', 'https://router.home.arpa/x.png',
  ];
  for (const url of refused) {
    await assert.rejects(runAction(ctx, 'asset_add_url', { url, type: 'image' }), /refused|http\(s\) address/, url);
  }
  assert.equal(ws.state.assets.length, 0, 'nothing refused was added');
  // Allowed: a public https address (stored as the parser writes it, quotes escaped), a public IP, and an upload's own address.
  assert.match(await runAction(ctx, 'asset_add_url', { url: 'https://example.com/a b".png', type: 'image' }), /Added a1/);
  assert.equal(ws.state.assets[0].url, 'https://example.com/a%20b%22.png');
  assert.match(await runAction(ctx, 'asset_add_url', { url: 'http://93.184.216.34/clip.mp4', type: 'video' }), /Added a2/);
  assert.match(await runAction(ctx, 'asset_add_url', { url: 'https://100.128.0.1/x.png', type: 'image' }), /Added a3/);
  assert.match(await runAction(ctx, 'asset_add_url', { url: 'assets/abc-pic.png', name: 'pic.png', type: 'image' }), /Added a4/);
  await assert.rejects(runAction(ctx, 'asset_add_url', { url: 'assets/../preview.key', type: 'other' }), /http\(s\) address/);
  await assert.rejects(runAction(ctx, 'asset_add_url', { url: 'assets/sub/x.png', type: 'image' }), /http\(s\) address/);
  // More of Anvil's own hosts can be named.
  assert.throws(() => checkAssetUrl('https://anvil.example.org/x.png', ['anvil.example.org']), /Anvil's own site/);
  ws.close();
});

test('chat_show_media: media pane assets and web addresses only, never a file on this computer', async () => {
  const { runAction } = await studio('registry.mjs');
  const { ws, ctx } = await freshWorkspace('PM');
  const shown = [];
  ctx.showMedia = async (media) => (shown.push(...media), 'Shown.');
  fs.writeFileSync(path.join(ctx.assetDir, 'up-pic.png'), 'x');
  await runAction(ctx, 'asset_add_url', { url: 'assets/up-pic.png', name: 'pic.png', type: 'image' });
  for (const source of ['/etc/passwd', path.join(os.homedir(), '.ssh', 'id_rsa.png'), '~/x.png', 'C:\\\\x.png', '../x.png', 'api/look/x', 'assets/../../etc/passwd', 'assets/missing.png']) {
    await assert.rejects(runAction(ctx, 'chat_show_media', { items: [{ source, type: 'image' }] }), /not files on this computer|No file|No asset/, source);
  }
  assert.equal(shown.length, 0);
  assert.equal(await runAction(ctx, 'chat_show_media', { items: [{ source: 'a1' }, { source: 'https://example.com/clip.mp4' }] }), 'Shown.');
  assert.deepEqual(shown.map((m) => [m.url, m.type]), [['assets/up-pic.png', 'image'], ['https://example.com/clip.mp4', 'video']]);
  // add_to_media puts a web address through the same guard as asset_add_url.
  await assert.rejects(runAction(ctx, 'chat_show_media', { items: [{ source: 'http://192.168.1.2/x.png' }], add_to_media: true }), /refused/);
  ws.close();
});

// ---- the real backend --------------------------------------------------------------------------------------------

test('backend: start the real server with its own home', { timeout: 60000 }, async () => {
  S.port = await freePort();
  S.sock = path.join(S.tmp, 'tmux.sock');
  S.home = path.join(S.tmp, 'home');
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('ANVIL_') && k !== 'TMUX') env[k] = v;
  const { start } = require('../server/index.js');
  S.handle = await start({
    env: {
      ...env,
      ANVIL_HOME: S.home,
      ANVIL_PORT: String(S.port),
      ANVIL_TOKEN: TOKEN,
      ANVIL_TMUX_SOCKET: S.sock,
      ANVIL_CLAUDE_BIN: FAKE,
      ANVIL_WRAPPIT_PROJECTS: path.join(S.tmp, 'wrappit-projects.json'),
      ANVIL_CLAUDE_PROJECTS: path.join(S.tmp, 'claude-projects'),
      ANVIL_VOICE: 'off',
      ANVIL_USAGE: 'off',
      ANVIL_MODELS: path.join(S.tmp, 'no-models'),
    },
    log: () => {},
  });
  S.ctx = S.handle.ctx;
  // The storage is in the test's own home: the key file is 64 hex characters, mode 0600.
  const keyFile = path.join(S.home, 'studio', 'preview.key');
  assert.match(fs.readFileSync(keyFile, 'utf8').trim(), /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  S.ws = new WebSocket(`ws://127.0.0.1:${S.port}/ws?token=${TOKEN}`);
  S.socketSeen = [];
  S.ws.on('message', (data) => S.socketSeen.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => {
    S.ws.once('open', resolve);
    S.ws.once('error', reject);
  });
});

test('backend routes: the owner and the main PM may use them, a project PM and no token may not, and the PM is locked out during a guest turn', async () => {
  const pmToken = S.ctx.pmToken;
  const realRole = S.ctx.ppm.roleOf;
  const PPM = 'ppm-studio-token';
  S.ctx.ppm.roleOf = (t) => (t === PPM ? 'ppm:demo' : realRole(t));
  try {
    for (const [method, p, body] of [
      ['GET', '/api/studio/state'],
      ['GET', '/api/studio/actions'],
      ['POST', '/api/studio/action', { name: 'get_state', input: {} }],
      ['GET', '/api/studio/export'],
    ]) {
      assert.equal((await api(method, p, body)).status, 200, `Sam ${method} ${p}`);
      assert.equal((await api(method, p, body, pmToken)).status, 200, `PM ${method} ${p}`);
      assert.equal((await api(method, p, body, PPM)).status, 403, `project PM ${method} ${p}`);
      assert.equal((await api(method, p, body, null)).status, 401, `no token ${method} ${p}`);
      assert.equal((await api(method, p, body, 'wrong')).status, 401, `wrong token ${method} ${p}`);
    }
    // 3D mode's model data: the same guard (a name that is not there is a 404 for those let through).
    for (const [token, status] of [[TOKEN, 404], [pmToken, 404], [PPM, 403], [null, 401], ['wrong', 401]]) {
      assert.equal((await api('GET', '/api/studio/3d/asset/none.glb', undefined, token)).status, status, `model data ${status}`);
      for (const part of ['none', 'none/art', 'none/model/tree']) assert.equal((await api('GET', `/api/studio/3d/land/${part}`, undefined, token)).status, status, `land data ${status}`);
    }
    // The preview key is the owner's only.
    assert.equal((await api('GET', '/api/studio/preview-key')).status, 200);
    assert.equal((await api('GET', '/api/studio/preview-key', undefined, pmToken)).status, 403);
    assert.equal((await api('POST', '/api/studio/preview-key/rotate', {}, pmToken)).status, 403);
    assert.equal((await api('GET', '/api/studio/preview-key', undefined, PPM)).status, 403);
    assert.equal((await api('POST', '/api/studio/upload?name=x.png', Buffer.from('x'), PPM)).status, 403);
  } finally {
    S.ctx.ppm.roleOf = realRole;
  }
  // A guest turn locks the PM's token out of every Studio route; the owner's still works.
  const realTurn = S.ctx.pm.guestTurn;
  S.ctx.pm.guestTurn = () => ({ inviteId: 'inv-aaaaaaaa', turnId: 't1' });
  try {
    const locked = await act('web_set_title', { title: 'Guest was here' }, pmToken);
    assert.equal(locked.status, 403);
    assert.match(locked.body.error, /guest turn/);
    assert.equal((await api('GET', '/api/studio/state', undefined, pmToken)).status, 403);
    assert.equal((await act('get_state')).status, 200, 'Sam is not locked');
  } finally {
    S.ctx.pm.guestTurn = realTurn;
  }
  assert.doesNotMatch(S.ctx.studio.exportHtml(), /Guest was here/);
});

test('backend actions: each change is a named step by "you" or "PM", pushed on the websocket as studio.state', async () => {
  const state = (await api('GET', '/api/studio/state')).body;
  const h1 = /\[(e\d+)\] <h1>/.exec(state.outline)[1];
  S.socketSeen.length = 0;
  const r = await act('web_set_text', { id: h1, text: 'Made by the PM' }, S.ctx.pmToken);
  assert.equal(r.status, 200);
  assert.match(r.body.result, /set/);
  const pushed = await until(() => S.socketSeen.find((m) => m.type === 'studio.state'), 'a studio.state push');
  assert.equal(pushed.state.rev, state.rev + 1);
  assert.equal(pushed.state.history.at(-1).by, 'PM');
  assert.match(pushed.state.outline, /Made by the PM/);
  await act('web_set_title', { title: 'By Sam' });
  const st = (await api('GET', '/api/studio/state')).body;
  assert.equal(st.history.at(-1).by, 'you');
  // A refused command is a 400 with the registry's own words.
  const bad = await act('web_set_text', { id: 'e99999', text: 'x' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /No element with id e99999/);
  // set_mode from the PM goes to every page as studio.mode; ui_set_pane as studio.ui.
  S.socketSeen.length = 0;
  assert.equal((await act('set_mode', { mode: 'web' }, S.ctx.pmToken)).body.result, 'Mode is now web.');
  await act('ui_set_pane', { pane: 'media', open: true }, S.ctx.pmToken);
  await until(() => S.socketSeen.find((m) => m.type === 'studio.mode' && m.mode === 'web'), 'studio.mode');
  await until(() => S.socketSeen.find((m) => m.type === 'studio.ui' && m.pane === 'media' && m.open === true), 'studio.ui');
});

test('backend upload and export: the file goes to <home>/studio/assets with a clean name; the export strips Anvil ids and keeps assets/ addresses', async () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const up = await api('POST', `/api/studio/upload?name=${encodeURIComponent('../My <pic>.png')}`, png);
  assert.equal(up.status, 200);
  const st = (await api('GET', '/api/studio/state')).body;
  const asset = st.assets.at(-1);
  assert.equal(asset.type, 'image');
  assert.equal(asset.name, 'My _pic_.png');
  assert.match(asset.url, /^assets\/[0-9a-z]+-My%20_pic_\.png$/);
  const file = path.join(S.home, 'studio', 'assets', decodeURIComponent(asset.url.slice(7)));
  assert.deepEqual(fs.readFileSync(file), png);
  assert.equal((await api('POST', '/api/studio/upload?name=empty.png', Buffer.alloc(0))).status, 400);
  // Placed on the page, then exported.
  const body = /\[(e\d+)\] <body>/.exec(st.outline)[1];
  assert.equal((await act('asset_place', { asset_id: asset.id, target_id: body })).status, 200);
  const exp = await api('GET', '/api/studio/export');
  assert.equal(exp.status, 200);
  assert.match(exp.headers.get('content-type'), /^text\/html/);
  assert.match(exp.headers.get('content-disposition'), /attachment; filename="index.html"/);
  assert.doesNotMatch(exp.text, /data-anvil-id/);
  assert.ok(exp.text.includes(`src="${asset.url}"`), 'the export keeps the relative assets/ address');
  S.asset = asset;
});

test('preview: a wrong key is a 404; the right one serves the page (CSP, no token) and Studio uploads only; no path gets out', async () => {
  const { prefix } = (await api('GET', '/api/studio/preview-key')).body;
  assert.match(prefix, /^\/api\/studio\/view\/[0-9a-f]{64}$/);
  S.prefix = prefix;
  const key = prefix.split('/').pop();
  const get = (p, headers = {}) => api('GET', p, undefined, null, headers);
  const pv = await get(`${prefix}/preview?rev=3`);
  assert.equal(pv.status, 200);
  assert.match(pv.headers.get('content-type'), /^text\/html/);
  assert.equal(pv.headers.get('cache-control'), 'no-store');
  const csp = pv.headers.get('content-security-policy');
  for (const part of ["connect-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self' file:", 'sandbox allow-scripts', "default-src 'none'"]) {
    assert.ok(csp.includes(part), `the CSP has ${part}`);
  }
  assert.doesNotMatch(csp, /allow-same-origin/);
  assert.ok(pv.text.includes('data-anvil-agent'), 'the preview agent is in the page');
  assert.ok(!pv.text.includes(TOKEN) && !pv.text.includes(S.ctx.pmToken), 'no token in the preview');
  assert.ok(pv.text.includes(`src="asset/${S.asset.url.slice(7)}"`), 'uploads point at the keyed asset route, beside the preview');
  // The upload, with a byte range.
  const name = S.asset.url.slice(7);
  const a = await get(`${prefix}/asset/${name}`);
  assert.equal(a.status, 200);
  assert.equal(a.headers.get('content-type'), 'image/png');
  assert.equal(a.headers.get('x-content-type-options'), 'nosniff');
  assert.match(a.headers.get('content-security-policy'), /sandbox/);
  const part = await get(`${prefix}/asset/${name}`, { Range: 'bytes=0-3' });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 0-3/16');
  // Wrong keys, other paths, traversal and other methods: all 404, and the key opens nothing else in Anvil.
  const wrong = key.slice(0, -1) + (key.endsWith('a') ? 'b' : 'a');
  for (const p of [
    `/api/studio/view/${wrong}/preview`, '/api/studio/view//preview', `/api/studio/view/${key.slice(0, 10)}/preview`,
    `/api/studio/view/${wrong}/asset/${name}`, `${prefix}/asset/..%2Fpreview.key`, `${prefix}/asset/%2E%2E%2Fworkspace.json`,
    `${prefix}/asset/.hidden`, `${prefix}/asset/missing.png`, `${prefix}/asset/../workspace.json`, `${prefix}/state`, `${prefix}/asset/a/b.png`,
  ]) {
    assert.equal((await get(p)).status, 404, p);
  }
  assert.equal((await get(`/api/studio/state?token=${key}`)).status, 401, 'the key is not a token');
  assert.equal((await api('GET', '/api/state', undefined, key)).status, 401);
  assert.equal((await api('POST', `${prefix}/preview`, {}, null)).status, 404);
  // A file that is not media goes out as a download, never as a page.
  fs.writeFileSync(path.join(S.home, 'studio', 'assets', 'zz-page.html'), '<script>alert(1)</script>');
  const html = await get(`${prefix}/asset/zz-page.html`);
  assert.equal(html.headers.get('content-type'), 'application/octet-stream');
  assert.equal(html.headers.get('content-disposition'), 'attachment');
  // A new key: the old address stops working, the pages are told.
  S.socketSeen.length = 0;
  const rotated = (await api('POST', '/api/studio/preview-key/rotate', {})).body.prefix;
  assert.notEqual(rotated, prefix);
  assert.equal((await get(`${prefix}/preview`)).status, 404);
  assert.equal((await get(`${rotated}/preview`)).status, 200);
  await until(() => S.socketSeen.find((m) => m.type === 'studio.key'), 'studio.key');
  assert.ok(!JSON.stringify(S.socketSeen).includes(rotated.split('/').pop()), 'the key itself is not broadcast');
  S.prefix = rotated;
});

test('view: a device reports a Studio mode (checked strictly), and the PM is told what the owner is pointing at', async () => {
  assert.equal((await api('POST', '/api/view', { view: { kind: 'studio', mode: 'web', selected: '[e9] <h1> "Hello"' } })).status, 200);
  assert.deepEqual(S.ctx.presence.latestView().mode, 'web');
  assert.match((await act('get_state')).body.result, /Mode: web/);
  for (const view of [
    { kind: 'studio' }, { kind: 'studio', mode: 'home' }, { kind: 'studio', mode: 'web', selected: 'a\nb' },
    { kind: 'studio', mode: 'web', selected: 'x'.repeat(161) }, { kind: 'studio', mode: 'web', selected: 5 },
  ]) {
    assert.equal((await api('POST', '/api/view', { view })).status, 400, JSON.stringify(view));
  }
  const { viewNote } = require('../server/pm.js');
  assert.equal(viewNote({ kind: 'studio', mode: 'web', selected: '[e9] <h1> "Build]"' }), '[Sam is in Web mode, pointing at e9 <h1> "Build"]');
  assert.equal(viewNote({ kind: 'studio', mode: '3d' }), '[Sam is in 3D mode]');
  assert.equal(viewNote({ kind: 'studio', mode: 'home' }), '');
  assert.equal(viewNote({ kind: 'studio', mode: 'web', device: 'phone' }, { client: 'phone', place: 'home' }).startsWith('[Sam is on phone'), true);
  assert.equal(viewNote({ kind: 'doc', label: 'Plan' }), '[Sam is viewing doc: Plan]', 'a doc view reads as before');
  assert.equal((await api('POST', '/api/view', { view: { kind: 'pm' } })).status, 200);
  assert.match((await act('get_state')).body.result, /Mode: home/);
});

test('gateway: the keyed preview is relayed with no web token, framed only by its own origin, and its pictures load cross-site', async () => {
  const { start } = require('../server/web.js');
  const OWNER = 'owner@example.test';
  const WEB = crypto.randomBytes(32).toString('hex');
  const SECRET = crypto.randomBytes(32).toString('hex');
  const logs = [];
  S.gw = await start({
    webToken: WEB,
    proxySecret: SECRET,
    ownerLogin: OWNER,
    backendUrl: `http://127.0.0.1:${S.port}`,
    masterToken: TOKEN,
    repoDir: REPO,
    whois: async (ip) => (ip === '127.0.0.1' ? OWNER : null),
    log: (line) => logs.push(line),
    proxy: { host: '127.0.0.1', port: 0, allowFrom: ['127.0.0.1'], origin: 'https://site.example.test' },
  });
  const port = S.gw.proxyAddress.port;
  const GOOD = { 'X-Anvil-Proxy-Secret': SECRET, Authorization: `Basic ${Buffer.from('owner:x').toString('base64')}` };
  const req = (method, p, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...GOOD, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const pv = await req('GET', `${S.prefix}/preview?rev=9`, { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Dest': 'iframe' });
  assert.equal(pv.status, 200);
  assert.ok(pv.body.includes('data-anvil-agent'));
  assert.equal(pv.headers['x-frame-options'], undefined, 'no DENY on the preview');
  assert.match(pv.headers['content-security-policy'], /frame-ancestors 'self'$/, 'the gateway narrows the frame rule to its own origin');
  assert.doesNotMatch(pv.headers['content-security-policy'], /file:/);
  assert.match(pv.headers['content-security-policy'], /sandbox allow-scripts/);
  assert.match(pv.headers['content-security-policy'], /connect-src 'none'/);
  assert.ok(!pv.body.includes(WEB) && !pv.body.includes(TOKEN), 'no token of any kind in the page');
  // The sandboxed frame asks for its pictures cross-site; that is let through for the view paths only.
  const pic = await req('GET', `${S.prefix}/asset/${S.asset.url.slice(7)}`, { 'Sec-Fetch-Site': 'cross-site', Range: 'bytes=0-1' });
  assert.equal(pic.status, 206);
  assert.equal(pic.headers['content-type'], 'image/png');
  assert.equal((await req('GET', '/api/studio/state', { 'Sec-Fetch-Site': 'cross-site', 'X-Anvil-Token': WEB })).status, 403, 'other paths stay same-site only');
  // The owner gate still runs: no nginx login or secret, no preview.
  assert.equal((await req('GET', `${S.prefix}/preview`, { 'X-Anvil-Proxy-Secret': 'nope' })).status, 403);
  assert.equal((await req('GET', `${S.prefix}/preview`, { Authorization: '' })).status, 403);
  // A wrong key is the backend's 404, and keeps the gateway's frame rule.
  const wrong = await req('GET', '/api/studio/view/abc/preview');
  assert.equal(wrong.status, 404);
  assert.equal(wrong.headers['x-frame-options'], 'DENY');
  // The rest of the Studio API needs the web token as always, and the upload may be bigger than 1 MB.
  assert.equal((await req('GET', '/api/studio/state')).status, 401);
  const big = Buffer.alloc(1.5 * 1024 * 1024, 7);
  const up = await req('POST', '/api/studio/upload?name=big.bin', { 'X-Anvil-Token': WEB, Origin: 'https://site.example.test', 'Content-Type': 'application/octet-stream' }, big);
  assert.equal(up.status, 200, up.body);
  assert.equal((await req('POST', '/api/studio/action', { 'X-Anvil-Token': WEB, Origin: 'https://site.example.test', 'Content-Type': 'application/json' }, Buffer.alloc(1.5 * 1024 * 1024, 32))).status, 413);
  assert.ok(!logs.join('\n').includes(S.prefix.split('/').pop()), 'the key is never logged');
});

// ---- the PM's tools ------------------------------------------------------------------------------------------------

test('MCP: the converter maps the registry schemas to zod, and every command becomes a studio_ tool', async () => {
  const { z } = require('zod');
  const { toZod, toZodShape, studioTools } = await studio('catalog.mjs');
  const shape = toZodShape({
    type: 'object',
    properties: {
      s: { type: 'string', description: 'a string' },
      n: { type: 'number' },
      i: { type: 'integer' },
      b: { type: 'boolean' },
      e: { type: 'string', enum: ['a', 'b'] },
      list: { type: 'array', items: { type: 'object', properties: { k: { type: 'string' } }, required: ['k'], additionalProperties: false }, minItems: 1, maxItems: 2 },
      map: { type: 'object', additionalProperties: { type: 'string' } },
    },
    required: ['s', 'e'],
  }, z);
  const obj = z.object(shape);
  assert.ok(obj.safeParse({ s: 'x', e: 'a' }).success, 'optional fields may be left out');
  assert.ok(!obj.safeParse({ e: 'a' }).success, 'a required field is required');
  assert.ok(!obj.safeParse({ s: 'x', e: 'c' }).success, 'the enum is kept');
  assert.ok(!obj.safeParse({ s: 'x', e: 'a', i: 1.5 }).success, 'an integer is whole');
  assert.ok(!obj.safeParse({ s: 'x', e: 'a', b: 'yes' }).success);
  assert.ok(!obj.safeParse({ s: 'x', e: 'a', list: [] }).success, 'minItems');
  assert.ok(!obj.safeParse({ s: 'x', e: 'a', list: [{ k: '1' }, { k: '2' }, { k: '3' }] }).success, 'maxItems');
  assert.ok(!obj.safeParse({ s: 'x', e: 'a', list: [{ k: 1 }] }).success, 'items are checked');
  assert.ok(obj.safeParse({ s: 'x', e: 'a', map: { color: 'red' } }).success, 'a map takes any key');
  assert.ok(!obj.safeParse({ s: 'x', e: 'a', map: { color: 1 } }).success);
  assert.equal(shape.s.description, 'a string');
  assert.throws(() => toZod({ type: 'null' }, z), /unknown schema type/);
  const tools = studioTools(z);
  assert.equal(tools.length, 76);
  assert.ok(tools.every((t) => t.name === `studio_${t.command}` && t.description));
  const style = z.object(tools.find((t) => t.name === 'studio_web_set_style').inputSchema);
  assert.ok(style.safeParse({ id: 'e1', styles: { color: '#c00' } }).success);
  assert.ok(!style.safeParse({ id: 'e1' }).success);
});

test('MCP: studio_* tools are offered to the main PM only, and call POST /api/studio/action', async () => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const seen = [];
  const stub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString() || 'null') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: 'Text of [e9] <h1> "Hi" set.' }));
    });
  });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${stub.address().port}`;
  const withServer = async (env, fn) => {
    const client = new Client({ name: 'studio-test', version: '0.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(REPO, 'bin', 'anvil-mcp')], env: { ANVIL_LOCAL_FILE: '/nonexistent-anvil-local', ANVIL_URL: url, ANVIL_TOKEN: 'main-pm', ...env } }));
    try {
      return await fn(client);
    } finally {
      await client.close();
    }
  };
  try {
    await withServer({}, async (client) => {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      assert.equal(names.filter((n) => n.startsWith('studio_')).length, 76);
      // The gradient's keys reach the PM, and a stop's two items are a number or a string.
      const gradient = tools.find((t) => t.name === 'studio_image_draw').inputSchema.properties.shapes.items.properties.gradient;
      assert.deepEqual(Object.keys(gradient.properties), ['type', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'stops']);
      assert.deepEqual(gradient.properties.stops.items.items.type, ['number', 'string']);
      const res = await client.callTool({ name: 'studio_web_set_text', arguments: { id: 'e9', text: 'Hi' } });
      assert.equal(res.content[0].text, 'Text of [e9] <h1> "Hi" set.');
      assert.deepEqual(seen.at(-1), { method: 'POST', url: '/api/studio/action', auth: 'Bearer main-pm', body: { name: 'web_set_text', input: { id: 'e9', text: 'Hi' } } });
      const bad = await client.callTool({ name: 'studio_set_mode', arguments: { mode: 'office' } }).catch(() => ({ isError: true }));
      assert.equal(bad.isError, true, 'zod refuses a mode that is not in the list');
    });
    await withServer({ ANVIL_PM_ROLE: 'project', ANVIL_PM_PROJECT: 'demo-city' }, async (client) => {
      const names = (await client.listTools()).tools.map((t) => t.name);
      assert.equal(names.filter((n) => n.startsWith('studio_')).length, 0, 'a project PM gets no Studio tools');
    });
  } finally {
    await new Promise((resolve) => stub.close(resolve));
  }
});

test('Game Studio routes: the owner and the main PM may use them, a project PM and no token may not, a guest turn locks the PM out, and a change goes out on the websocket', async () => {
  const pmToken = S.ctx.pmToken;
  const realRole = S.ctx.ppm.roleOf;
  const PPM = 'ppm-game-token';
  S.ctx.ppm.roleOf = (t) => (t === PPM ? 'ppm:demo' : realRole(t));
  try {
    const made = await api('POST', '/api/studio/games', { name: 'Route Game' });
    assert.equal(made.status, 200);
    const id = made.body.game.id;
    assert.equal(made.body.game.checks.blockout.length, 5, 'the checks come with the game');
    assert.deepEqual(made.body.game.stages.map((s) => s.id), ['blockout', 'assets', 'animation', 'look', 'audio', 'performance', 'ship']);
    assert.equal(made.body.game.stages[0].ready, true);
    assert.equal(made.body.game.stages[1].ready, false);
    await until(() => S.socketSeen.some((m) => m.type === 'studio.game' && m.game === id && m.list === true), 'the new game on the socket');
    for (const [method, p, body] of [
      ['GET', '/api/studio/games'],
      ['GET', `/api/studio/games/${id}`],
      ['GET', `/api/studio/games/${id}/brief`],
      ['GET', `/api/studio/games/${id}/msgs?n=3`],
      ['POST', '/api/studio/game/where', { query: 'boss' }],
      ['POST', '/api/studio/game/inbox', {}],
    ]) {
      assert.equal((await api(method, p, body, pmToken)).status, 200, `PM ${method} ${p}`);
      assert.equal((await api(method, p, body, PPM)).status, 403, `project PM ${method} ${p}`);
      assert.equal((await api(method, p, body, null)).status, 401, `no token ${method} ${p}`);
    }
    assert.equal((await api('GET', '/api/studio/games/g-nothing-here')).status, 404);
    // A change: the owner's token sets a check, the PM's token adds an item. Each one goes out on the socket with its rev.
    const check = await api('POST', `/api/studio/games/${id}/set`, { address: 'checks/blockout/promise', status: 'done' });
    assert.equal(check.status, 200);
    assert.equal(check.body.address, 'checks/blockout/promise');
    await until(() => S.socketSeen.some((m) => m.type === 'studio.game' && m.game === id && m.rev === check.body.rev && m.list === false), 'the check change on the socket');
    const item = await api('POST', `/api/studio/games/${id}/set`, { address: 'blockout/enemies/strawling', text: 'Hops.' }, pmToken);
    assert.equal(item.body.created, true);
    const tool = await api('POST', '/api/studio/game/where', { game: id, query: 'blind test' }, TOKEN);
    assert.match(tool.body.text.split('\n')[0], /update checks\/blockout\/blind-test$/);
    assert.equal((await api('POST', '/api/studio/game/set', { game: id, address: 'checks/blockout/promise', status: 'draft' })).status, 400);
    // The guest turn locks the PM out of the project routes too; the owner's still works.
    const realTurn = S.ctx.pm.guestTurn;
    S.ctx.pm.guestTurn = () => ({ inviteId: 'inv-bbbbbbbb', turnId: 't2' });
    try {
      assert.equal((await api('GET', '/api/studio/games', undefined, pmToken)).status, 403);
      assert.equal((await api('GET', '/api/studio/games', undefined, TOKEN)).status, 200, 'the owner is not locked');
    } finally {
      S.ctx.pm.guestTurn = realTurn;
    }
  } finally {
    S.ctx.ppm.roleOf = realRole;
  }
});
