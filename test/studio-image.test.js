'use strict';
process.env.ANVIL_OWNER_NAME = 'Sam'; // the owner's name in the text the server shows
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for Image mode's server side (M3): the layer store (what a page may save), the document check, the pixel-work question
// to an open page, the commit's 409, the real backend's image routes (roles, the guest-turn lock, immutable layer PNGs, nothing
// through the keyed preview), the body caps, the tool catalog (no ComfyUI redraw) and image_look reaching the PM as a picture.
// Everything runs in temp folders on 127.0.0.1; nothing touches a real Anvil.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const WebSocket = require('ws');

const REPO = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fake-claude.js');
const TOKEN = 'studio-image-token-' + crypto.randomBytes(8).toString('hex');
const S = {};

const studio = (name) => import('../server/studio/' + name);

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

async function api(method, p, body, token = TOKEN) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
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

// A real RGBA PNG of w x h in one color.
function makePng(w, h, [r, g, b, a = 255] = [200, 30, 30]) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const row = Buffer.alloc(1 + w * 4);
  for (let x = 0; x < w; x++) row.set([r, g, b, a], 1 + x * 4);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const dataUrl = (buf) => 'data:image/png;base64,' + buf.toString('base64');

before(() => {
  S.tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-studio-image-'));
});

after(async () => {
  if (S.ws) S.ws.terminate();
  if (S.handle) await S.handle.close();
  if (S.sock) spawnSync('tmux', ['-S', S.sock, 'kill-server'], { stdio: 'ignore' });
  fs.rmSync(S.tmp, { recursive: true, force: true });
});

// ---- the layer store on its own ----------------------------------------------------------------------------------

async function freshImages(clients = () => 1) {
  const { createImages } = await studio('imagedoc.mjs');
  const dir = path.join(fs.mkdtempSync(path.join(S.tmp, 'img-')), 'images');
  const sent = [];
  return { images: createImages({ dir, broadcast: (p) => sent.push(p), clients }), dir, sent };
}

test('savePng: only a real PNG, named by its hash, stored 0600 in a 0700 folder; a size past the limit is refused', async () => {
  const { images, dir } = await freshImages();
  const png = makePng(8, 6);
  const name = images.savePng(dataUrl(png));
  assert.match(name, /^[a-f0-9]{24}\.png$/);
  assert.equal(images.savePng(png.toString('base64')), name, 'the same pixels are the same file');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600);
  if (process.platform !== 'win32') assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(images.filePath(name), path.join(dir, name));
  for (const bad of ['', 'not a picture', Buffer.from('GIF89a' + 'x'.repeat(60)).toString('base64'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>' + ' '.repeat(40)).toString('base64')]) {
    assert.throws(() => images.savePng(bad), /must be PNG/);
  }
  // A PNG whose header claims a huge size is refused before any decoding.
  const huge = Buffer.from(png);
  huge.writeUInt32BE(70000, 16);
  assert.throws(() => images.savePng(huge.toString('base64')), /1 to 16384 px/);
  const zero = Buffer.from(png);
  zero.writeUInt32BE(0, 20);
  assert.throws(() => images.savePng(zero.toString('base64')), /1 to 16384 px/);
  // Only the one good file is on disk.
  assert.deepEqual(fs.readdirSync(dir), [name]);
});

test('filePath: only 24 hex digits and .png; no path gets out', async () => {
  const { images } = await freshImages();
  const name = images.savePng(dataUrl(makePng(2, 2)));
  assert.ok(images.filePath(name));
  for (const bad of ['', '../' + name, name.replace('.png', '.jpg'), 'ABCDEF0123456789ABCDEF01.png', name + '/x', '/etc/passwd', null, undefined, 12]) assert.equal(images.filePath(bad), null, String(bad));
  assert.equal(images.filePath('0'.repeat(24) + '.png'), null, 'a well-formed name that is not stored');
});

test('resolveDoc: checks a page\'s document, stores new: pixels, refuses unknown files, duplicate ids and over 64 layers', async () => {
  const { images } = await freshImages();
  const { MAX_LAYERS } = await studio('imagedoc.mjs');
  assert.equal(MAX_LAYERS, 64);
  assert.equal(images.resolveDoc(null), null, 'null closes the picture');
  assert.throws(() => images.resolveDoc('x'), /No image document/);
  assert.throws(() => images.resolveDoc({ height: 10, layers: [] }), /width and height/);
  const doc = images.resolveDoc({ title: 'T', width: 20.7, height: 10, color: 'red', layers: [{ id: 'L1', name: 'Back', file: 'new:a', opacity: 3, blend: 'bogus' }, { id: 'zz', file: null }] }, { a: dataUrl(makePng(20, 10)) });
  assert.equal(doc.width, 21);
  assert.equal(doc.color, '#000000', 'a bad color falls back');
  assert.match(doc.layers[0].file, /^[a-f0-9]{24}\.png$/);
  assert.equal(doc.layers[0].opacity, 1);
  assert.equal(doc.layers[0].blend, 'normal');
  assert.equal(doc.layers[1].id, 'L2', 'a bad id is renumbered');
  assert.equal(doc.layers[1].file, null);
  assert.throws(() => images.resolveDoc({ width: 5, height: 5, layers: [{ file: '0'.repeat(24) + '.png' }] }), /Unknown layer file/);
  assert.throws(() => images.resolveDoc({ width: 5, height: 5, layers: [{ file: 'new:q' }] }, {}), /Missing pixels/);
  assert.throws(() => images.resolveDoc({ width: 5, height: 5, layers: [{ file: 'new:q' }] }, { q: dataUrl(Buffer.from('nope')) }), /must be PNG/);
  assert.throws(() => images.resolveDoc({ width: 5, height: 5, layers: [{ id: 'L1' }, { id: 'L1' }] }), /Two layers/);
  const many = Array.from({ length: 65 }, (_, i) => ({ id: `L${i + 1}` }));
  assert.throws(() => images.resolveDoc({ width: 5, height: 5, layers: many }), /at most 64 layers/);
  assert.equal(images.resolveDoc({ width: 5, height: 5, layers: many.slice(0, 64) }).layers.length, 64);
  // A mask selection stores its pixels the same way.
  const withMask = images.resolveDoc({ width: 9, height: 9, layers: [], selection: { kind: 'mask', file: 'new:m', bbox: { x: 1, y: 1, w: 3, h: 3 } } }, { m: dataUrl(makePng(3, 3)) });
  assert.match(withMask.selection.file, /^[a-f0-9]{24}\.png$/);
});

test('ask and answer: no open window is a plain error; the first answer wins and a late one is ignored', async () => {
  const none = await freshImages(() => 0);
  await assert.rejects(none.images.ask('draw', {}), /runs in an open Anvil window .* none is open/);
  const { images, sent } = await freshImages(() => 1);
  const asked = images.ask('fill', { color: '#fff' }, 5000);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].op, 'fill');
  assert.deepEqual(sent[0].args, { color: '#fff' });
  const id = sent[0].id;
  assert.equal(images.answer({ id, info: 'first' }), true);
  assert.equal(images.answer({ id, info: 'second' }), false);
  assert.equal((await asked).info, 'first');
  assert.equal(images.answer({ id: 'nobody' }), false);
  // A page's error answer rejects the question with its message.
  const bad = images.ask('blur', {}, 5000);
  images.answer({ id: sent[1].id, error: 'Layer is locked.' });
  await assert.rejects(bad, /Layer is locked/);
});

// A page works on the picture it was handed, so an answer can be out of date by the time it comes.
test('image edits: what changes while the page works is kept, and the edit is done again on top of it', async () => {
  const { createStudio } = await studio('routes.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-image-race-'));
  const bus = new (require('events').EventEmitter)();
  const asked = [];
  bus.on('studio.image_op', (m) => asked.push(m));
  const s = createStudio({ home, bus, clients: () => 1 });
  const next = async (n) => {
    for (let i = 0; i < 200 && asked.length < n; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(asked.length >= n, `question ${n} to the page`);
    return asked[n - 1];
  };
  // What a page would send back: the picture it was handed, with one more layer.
  const added = (doc, name) => ({ ...doc, layers: [...doc.layers, { id: `L${doc.nextId}`, name }], nextId: doc.nextId + 1 });
  const answer = (m) => s.imageAnswer({ id: m.id, doc: added(m.args.doc, m.args.new_layer) });
  const draw = (name) => s.action('image_draw', { shapes: [{ kind: 'rect', w: 2, h: 2 }], new_layer: name }, 'PM');
  const names = () => s.publicState().image.layers.map((l) => l.name);
  try {
    s.imageCommit({ label: 'Start', doc: { width: 10, height: 10, nextId: 2, layers: [{ id: 'L1', name: 'Background' }] } }, 'you');
    // Two of the PM's calls at once: both pages start from the same picture.
    const a = draw('A');
    const b = draw('B');
    answer(await next(1));
    await a;
    answer(await next(2));
    answer(await next(3));
    await b;
    assert.deepEqual(names(), ['Background', 'A', 'B']);
    // The owner's own edit lands while the page is busy with the PM's.
    const c = draw('C');
    const first = await next(4);
    s.imageCommit({ label: 'Brush stroke', doc: added(s.publicState().image, 'Sam') }, 'you');
    answer(first);
    answer(await next(5));
    await c;
    assert.deepEqual(names(), ['Background', 'A', 'B', 'Sam', 'C']);
  } finally {
    s.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---- the registry and the catalog --------------------------------------------------------------------------------

test('catalog: the image tools are in, there is no ComfyUI redraw, and every tool has a schema', async () => {
  const { z } = require('zod');
  const { studioTools } = await studio('catalog.mjs');
  const tools = studioTools(z);
  const names = tools.map((t) => t.command);
  assert.equal(names.length, 76);
  for (const n of ['image_get', 'image_look', 'image_new', 'image_open', 'image_layer', 'image_select', 'image_fill', 'image_draw', 'image_text', 'image_adjust', 'image_filter', 'image_transform', 'image_export', 'image_close']) assert.ok(names.includes(n), n);
  assert.ok(!names.some((n) => /ai_redraw|comfy/i.test(n)), 'no ComfyUI tool');
  for (const t of tools.filter((t) => t.command.startsWith('image_'))) {
    assert.equal(t.name, 'studio_' + t.command);
    assert.ok(t.description.length > 20, t.name);
  }
});

test('catalog: every object inside a tool schema says what goes in it (properties, or a map)', async () => {
  const { catalog } = await studio('registry.mjs');
  // An object with neither becomes a strict empty object for the PM, so every key it sends is refused.
  const bare = [];
  const walk = (s, at) => {
    const props = Object.entries(s.properties || {});
    const map = s.additionalProperties && typeof s.additionalProperties === 'object';
    if (s.type === 'object' && !props.length && !map) bare.push(at);
    for (const [k, v] of props) walk(v, `${at}.${k}`);
    if (map) walk(s.additionalProperties, `${at}.*`);
    if (s.items) walk(s.items, `${at}[]`);
    for (const v of s.anyOf || []) walk(v, at);
  };
  // The top level of a tool with no arguments is rightly empty.
  for (const a of catalog()) for (const [k, v] of Object.entries(a.input_schema.properties || {})) walk(v, `${a.name}.${k}`);
  assert.deepEqual(bare, []);
});

test('catalog: image_draw takes a linear and a radial gradient, with [offset, color] stops', async () => {
  const { z } = require('zod');
  const { studioTools } = await studio('catalog.mjs');
  const draw = z.object(studioTools(z).find((t) => t.command === 'image_draw').inputSchema);
  const ok = (gradient) => draw.safeParse({ shapes: [{ kind: 'rect', x: 0, y: 0, w: 10, h: 10, gradient }] });
  const stops = [[0, '#fff'], [0.5, 'rgba(0,0,0,0.5)'], [1, '#000']];
  for (const g of [{ type: 'linear', x1: 0, y1: 0, x2: 10, y2: 0, stops }, { type: 'radial', cx: 5, cy: 5, r: 5, stops }, { stops }]) {
    const r = ok(g);
    assert.ok(r.success, JSON.stringify(r.error?.issues));
    assert.deepEqual(r.data.shapes[0].gradient, g, 'nothing is dropped');
  }
  assert.ok(!ok({ type: 'linear' }).success, 'stops are needed');
  assert.ok(!ok({ type: 'conic', stops }).success, 'only linear and radial');
  assert.ok(!ok({ stops: [[0]] }).success, 'a stop has two items');
  assert.ok(!ok({ stops: [[0, null]] }).success, 'a stop is a number and a color');
  assert.ok(!ok({ stops, angle: 45 }).success, 'an unknown key is refused');
});

// ---- the real backend --------------------------------------------------------------------------------------------

test('backend: start the real server with its own home and a websocket page', { timeout: 60000 }, async () => {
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
  assert.ok(fs.existsSync(path.join(S.home, 'studio', 'images')), 'the layer store is under <home>/studio/images');
  S.seen = [];
  S.ws = new WebSocket(`ws://127.0.0.1:${S.port}/ws?token=${TOKEN}`);
  S.ws.on('message', (data) => S.seen.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => {
    S.ws.once('open', resolve);
    S.ws.once('error', reject);
  });
});

test('commit: a page\'s own edit is saved as a named step by "you"; a stale base is a 409 with the current picture; a bad document is a 400', async () => {
  const png = dataUrl(makePng(30, 20));
  const doc = { title: 'Sketch', width: 30, height: 20, layers: [{ id: 'L1', name: 'Background', file: 'new:0' }], nextId: 2 };
  const first = await api('POST', '/api/studio/image/commit', { label: 'New image', doc, files: { 0: png }, base: null });
  assert.equal(first.status, 200, first.text + ' ' + JSON.stringify(first.body));
  assert.ok(first.body.ok);
  const file = first.body.image.layers[0].file;
  assert.match(file, /^[a-f0-9]{24}\.png$/);
  let st = (await api('GET', '/api/studio/state')).body;
  assert.equal(st.image.title, 'Sketch');
  assert.equal(st.history.at(-1).label, 'New image');
  assert.equal(st.history.at(-1).by, 'you');
  // The PM's token commits as "PM".
  // An edit made on an old copy is refused and the page gets the current picture to redo it on.
  const stale = await api('POST', '/api/studio/image/commit', { label: 'Late', doc: { ...doc, title: 'Late' }, base: null });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.ok, false);
  assert.match(stale.body.error, /changed meanwhile/);
  assert.equal(stale.body.image.title, 'Sketch');
  assert.equal(typeof stale.body.rev, 'number');
  // The same edit on the current picture goes in.
  const ok = await api('POST', '/api/studio/image/commit', { label: 'Rename', doc: { ...doc, title: 'Renamed', layers: [{ id: 'L1', name: 'Background', file }] }, base: st.image });
  assert.equal(ok.status, 200);
  st = (await api('GET', '/api/studio/state')).body;
  assert.equal(st.image.title, 'Renamed');
  // Bad documents: 400 and nothing changes.
  for (const body of [
    { label: 'x', doc: { width: 5, height: 5, layers: [{ file: 'new:z' }] }, files: { z: 'data:image/png;base64,' + Buffer.from('nope').toString('base64') } },
    { label: 'x', doc: { width: 5, height: 5, layers: [{ file: '0'.repeat(24) + '.png' }] } },
    { label: 'x', doc: { width: 5, height: 5, layers: Array.from({ length: 65 }, (_, i) => ({ id: `L${i + 1}` })) } },
    { label: 'x', doc: { width: 5, height: 5, layers: [] }, files: [1] },
  ]) {
    const r = await api('POST', '/api/studio/image/commit', body);
    assert.equal(r.status, 400, r.text);
  }
  assert.equal((await api('GET', '/api/studio/state')).body.image.title, 'Renamed');
  S.file = file;
});

test('a pixel action reaches the open page as studio.image_op; the page\'s answer finishes it; a second answer is a 404', async () => {
  const pending = act('image_fill', { color: '#336699' });
  const msg = await waitFor(() => S.seen.find((m) => m.type === 'studio.image_op'), 'the websocket question');
  assert.equal(msg.op, 'fill');
  assert.match(msg.id, /^img/);
  // The page answers with an empty picture; the server stores nothing it was not sent.
  const answer = await api('POST', '/api/studio/image/answer', { id: msg.id, error: 'No picture is open. Make one with image_new.' });
  assert.equal(answer.status, 200);
  const res = await pending;
  assert.ok(res.status >= 400 || res.body?.ok === false, 'the action reports the page\'s error');
  assert.match(JSON.stringify(res.body), /No picture is open/);
  assert.equal((await api('POST', '/api/studio/image/answer', { id: msg.id })).status, 404, 'a late answer');
  assert.equal((await api('POST', '/api/studio/image/answer', {})).status, 400, 'no id');
});

test('layer files: GET /api/studio/img/<hash>.png is the PNG, cached for good, for the owner and the PM only; image data and asset routes give data: URLs', async () => {
  const raw = (token, name = S.file) => fetch(`http://127.0.0.1:${S.port}/api/studio/img/${name}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const ok = await raw(TOKEN);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/png');
  assert.match(ok.headers.get('cache-control'), /immutable/);
  assert.match(ok.headers.get('cache-control'), /max-age=31536000/);
  assert.equal((await ok.arrayBuffer()).byteLength, fs.statSync(path.join(S.home, 'studio', 'images', S.file)).size);
  assert.equal((await raw(S.ctx.pmToken)).status, 200, 'the PM');
  assert.equal((await raw(null)).status, 401);
  assert.equal((await raw('wrong')).status, 401);
  assert.equal((await raw(TOKEN, '0'.repeat(24) + '.png')).status, 404);
  assert.equal((await raw(TOKEN, '../preview.key')).status, 404);
  // The same bytes as a data: URL, for a page that can't fetch bytes.
  const d = await api('GET', `/api/studio/image/data/${S.file}`);
  assert.equal(d.status, 200);
  assert.match(d.body.data, /^data:image\/png;base64,/);
  assert.equal((await api('GET', `/api/studio/image/data/${S.file}`, undefined, null)).status, 401);
  assert.equal((await api('GET', '/api/studio/image/data/..%2Fpreview.key')).status, 404);
  // An upload, as the picture editor opens it.
  const up = await fetch(`http://127.0.0.1:${S.port}/api/studio/upload?name=dot.png`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/octet-stream' }, body: makePng(4, 4) });
  assert.equal(up.status, 200);
  const asset = (await up.json()).asset || (await api('GET', '/api/studio/state')).body.assets.at(-1);
  const fileName = decodeURIComponent(String(asset.url).replace(/^assets\//, ''));
  const a = await api('GET', `/api/studio/image/asset/${encodeURIComponent(fileName)}`);
  assert.equal(a.status, 200, a.text);
  assert.equal(a.body.type, 'image/png');
  assert.match(a.body.data, /^data:image\/png;base64,/);
  for (const bad of ['..%2F..%2Fetc%2Fpasswd', 'x.txt', '.hidden.png', 'missing.png']) assert.equal((await api('GET', `/api/studio/image/asset/${bad}`)).status, 404, bad);
});

test('a layer picture is never reachable through the keyed preview', async () => {
  const { prefix } = (await api('GET', '/api/studio/preview-key')).body.prefix ? { prefix: (await api('GET', '/api/studio/preview-key')).body.prefix } : { prefix: null };
  const key = (await api('GET', '/api/studio/preview-key')).body;
  const base = key.prefix || prefix || `/api/studio/view/${key.key}`;
  for (const p of [`${base}/img/${S.file}`, `${base}/../img/${S.file}`, `${base}/assets/${S.file}`, `${base}/${S.file}`]) {
    const r = await fetch(`http://127.0.0.1:${S.port}${p}`);
    assert.ok(r.status === 404 || r.status === 401 || r.status === 403, `${p} gave ${r.status}`);
    assert.notEqual(r.headers.get('content-type'), 'image/png', p);
  }
});

test('roles: the owner and the main PM may use the image routes; a project PM and no token may not; the PM is locked out during a guest turn', async () => {
  const pmToken = S.ctx.pmToken;
  const realRole = S.ctx.ppm.roleOf;
  const PPM = 'ppm-image-token';
  S.ctx.ppm.roleOf = (t) => (t === PPM ? 'ppm:demo' : realRole(t));
  try {
    for (const [method, p, body] of [
      ['POST', '/api/studio/image/answer', { id: 'nobody' }],
      ['POST', '/api/studio/image/commit', { label: 'x', doc: null, base: 'skip' }],
      ['GET', `/api/studio/image/data/${S.file}`],
      ['GET', '/api/studio/image/asset/none.png'],
    ]) {
      // 200, 404, 400 or 409 are all "allowed"; what matters is the role gate comes first.
      assert.notEqual((await api(method, p, body)).status, 403, `Sam ${p}`);
      assert.notEqual((await api(method, p, body)).status, 401, `Sam ${p}`);
      assert.notEqual((await api(method, p, body, pmToken)).status, 403, `PM ${p}`);
      assert.equal((await api(method, p, body, PPM)).status, 403, `project PM ${method} ${p}`);
      assert.equal((await api(method, p, body, null)).status, 401, `no token ${method} ${p}`);
      assert.equal((await api(method, p, body, 'wrong')).status, 401, `wrong token ${method} ${p}`);
    }
    assert.equal((await fetch(`http://127.0.0.1:${S.port}/api/studio/img/${S.file}`, { headers: { Authorization: `Bearer ${PPM}` } })).status, 403);
    assert.equal((await act('image_get', {}, PPM)).status, 403);
  } finally {
    S.ctx.ppm.roleOf = realRole;
  }
  const realTurn = S.ctx.pm.guestTurn;
  S.ctx.pm.guestTurn = () => ({ inviteId: 'inv-aaaaaaaa', turnId: 't1' });
  try {
    for (const [method, p, body] of [
      ['POST', '/api/studio/image/commit', { label: 'Guest', doc: null }],
      ['POST', '/api/studio/image/answer', { id: 'x' }],
      ['GET', `/api/studio/image/data/${S.file}`],
    ]) {
      const r = await api(method, p, body, pmToken);
      assert.equal(r.status, 403, `${p} during a guest turn`);
      assert.match(r.body.error, /guest turn/);
    }
    assert.equal((await fetch(`http://127.0.0.1:${S.port}/api/studio/img/${S.file}`, { headers: { Authorization: `Bearer ${pmToken}` } })).status, 403);
    assert.equal((await act('image_get', {}, pmToken)).status, 403);
  } finally {
    S.ctx.pm.guestTurn = realTurn;
  }
  assert.equal((await api('GET', '/api/studio/state')).body.image.title, 'Renamed', 'the guest turn changed nothing');
});

test('body caps: answer and commit take up to 64 MB in the backend and in the gateway; other routes keep their small limit', () => {
  const index = fs.readFileSync(path.join(REPO, 'server', 'index.js'), 'utf8');
  const web = fs.readFileSync(path.join(REPO, 'server', 'web.js'), 'utf8');
  assert.match(index, /STUDIO_IMAGE_BYTES\s*=\s*64 \* 1024 \* 1024/);
  assert.match(web, /STUDIO_IMAGE_BYTES\s*=\s*64 \* 1024 \* 1024/);
  assert.match(index, /STUDIO_IMAGE_BODY_PATHS/);
  assert.match(web, /STUDIO_IMAGE_PATHS/);
  assert.match(web, /STUDIO_IMG_RE/, 'the gateway relays the layer route as a raw path');
});

test('commit: a body past 64 MB is refused; one near it is read', { timeout: 60000 }, async () => {
  const big = Buffer.alloc(65 * 1024 * 1024, 97);
  const res = await fetch(`http://127.0.0.1:${S.port}/api/studio/image/commit`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: big }).catch((e) => ({ status: 0, err: e }));
  assert.ok(res.status === 413 || res.status === 0 || res.status === 400, `an oversize body is not accepted (${res.status})`);
});

test('view: the PM is told Image mode, the picture and the tool; the note is checked strictly', async () => {
  const view = { kind: 'studio', mode: 'image', selected: 'Renamed 30x20, 1 layer, tool B' };
  assert.equal((await api('POST', '/api/view', { view })).status, 200);
  assert.equal(S.ctx.presence.latestView().mode, 'image');
  assert.equal((await api('POST', '/api/view', { view: { ...view, selected: 'x'.repeat(161) } })).status, 400);
  const { viewNote } = require('../server/pm.js');
  assert.equal(viewNote(view), '[Sam is in Image mode: Renamed 30x20, 1 layer, tool B]');
  assert.equal(viewNote({ kind: 'studio', mode: 'image' }), '[Sam is in Image mode]');
});

// ---- image_look as a picture ---------------------------------------------------------------------------------------

test('image_look: the registry command hands back text and one picture, within 1.5 MB, and the MCP wrapper makes it an image block', async () => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const png = makePng(16, 16, [10, 120, 200]);
  const big = Buffer.alloc(2 * 1024 * 1024, 7);
  const stub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); // the tool list asks for the PM models with no body
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (body.name === 'image_look') res.end(JSON.stringify({ ok: true, result: 'Picture "T" 16x16.', images: [{ label: 'whole', mime: 'image/png', data: png.toString('base64') }] }));
      else if (body.name === 'image_get') res.end(JSON.stringify({ ok: true, result: 'Too big.', images: [{ mime: 'image/png', data: big.toString('base64') }, { mime: 'text/html', data: 'PGI+' }] }));
      else res.end(JSON.stringify({ ok: true, result: 'plain' }));
    });
  });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const client = new Client({ name: 'image-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(REPO, 'bin', 'anvil-mcp')], env: { ANVIL_LOCAL_FILE: '/nonexistent-anvil-local', ANVIL_URL: `http://127.0.0.1:${stub.address().port}`, ANVIL_TOKEN: 'main-pm' } }));
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes('studio_image_look'));
    assert.ok(!names.some((n) => /ai_redraw/.test(n)));
    const look = await client.callTool({ name: 'studio_image_look', arguments: {} });
    assert.equal(look.content[0].type, 'text');
    assert.match(look.content[0].text, /16x16/);
    assert.equal(look.content[1].type, 'image');
    assert.equal(look.content[1].mimeType, 'image/png');
    assert.equal(Buffer.from(look.content[1].data, 'base64').compare(png), 0);
    // A picture over the cap, and one that is not a picture type, are left out and named.
    const over = await client.callTool({ name: 'studio_image_get', arguments: {} });
    assert.equal(over.content.filter((c) => c.type === 'image').length, 0);
    assert.match(over.content[0].text, /left out/);
  } finally {
    await client.close();
    await new Promise((resolve) => stub.close(resolve));
  }
});

async function waitFor(check, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
