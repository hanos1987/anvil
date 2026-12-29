'use strict';
process.env.ANVIL_REVIEWS_DIR = '/home/user/reviews'; // the seeded default viewers come from this folder (it need not exist)
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for the live Iteration Viewer's server side (server/iterations.js and the /api/iterations routes): the watch glob, which
// pictures count (complete, the glob's, not the reference, not a montage), their order and count, the store's seeding, the
// security rules (allowed roots, symlinks out, traversal in ?file=), and the real backend's routes and websocket push.
// Everything runs in temp folders on 127.0.0.1; nothing touches a real Anvil or a real review folder.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { tempDir } = require('./fake/temp-dir');
const crypto = require('crypto');
const WebSocket = require('ws');
const it = require('../server/iterations.js');

// A 1x1 PNG (with its IEND chunk) and a JPEG-shaped file with its end marker. The server only sniffs and streams these bytes.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const PNG_HALF = PNG.subarray(0, PNG.length - 12); // the same picture with no IEND chunk: still being written
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(24, 7), Buffer.from([0xff, 0xd9])]);
const JPG_HALF = JPG.subarray(0, JPG.length - 2);

const TOKEN = 'iterations-test-token-' + crypto.randomBytes(8).toString('hex');
const S = {};

/** A fresh temp folder, real path (so the roots compare equal to realpaths). */
function tmpDir(name) {
  return fs.realpathSync(tempDir(`anvil-iter-${name}-`));
}

/** Writes a file and sets its mtime to t seconds after the epoch. */
function put(file, bytes, t) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  if (t !== undefined) fs.utimesSync(file, t, t);
  return file;
}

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

/** A module instance on a temp home with the given roots. */
function moduleFor(home, roots) {
  const bus = new EventEmitter();
  const logs = [];
  const mod = it.create({ config: { home, iterationRoots: roots }, bus, log: (m) => logs.push(m) });
  return { mod, bus, logs };
}

/** Throws unless fn throws an Error with the given HTTP status. */
function assertStatus(fn, status) {
  assert.throws(fn, (err) => err.status === status, `expected HTTP ${status}`);
}

// ---- the glob, names and picture checks ----

test('watch glob: * ? and {a,b} only, escaped; nothing else in the pattern is a regex', () => {
  const re = it.patternRe('{after*.png,pass*.png}');
  for (const ok of ['after1.png', 'after.png', 'pass5.png', 'pass.png']) assert.ok(re.test(ok), ok);
  for (const no of ['passX.jpg', 'after.png.bak', 'xafter.png', 'afterXpng', 'pass5.png/x']) assert.ok(!re.test(no), no);
  assert.ok(it.patternRe('a?c.png').test('abc.png'));
  assert.ok(!it.patternRe('a?c.png').test('abbc.png'), '? is one character');
  // The dot is a dot, and + ( ) are plain characters.
  assert.ok(!it.patternRe('x.png').test('xxpng'));
  assert.ok(it.patternRe('a+(b).png').test('a+(b).png'));
});

test('watch glob: refused unless it is an absolute folder and a plain file pattern', () => {
  const bad = [
    '', 'relative/*.png', '/a/*/x.png', '/a/b/', '/a/b/[x].png', '/a/b/{x,y', '/a/b/x}.png', '/a/b/{a,b,c,d,e,f,g,h,i}.png',
    '/a/b/x\u0000.png', '/a/b/../c/%2e%2e.png', '/a/b/.', `/a/b/${'x'.repeat(400)}.png`, 42,
  ];
  for (const g of bad) assertStatus(() => it.parseGlob(g), 400);
  assert.equal(it.parseGlob('/a/b/{after*.png,pass*.png}').dir, path.normalize('/a/b'), 'the folder part is the literal folder');
});

test('viewer ids are the name slug', () => {
  assert.equal(it.slugOf('Stars'), 'stars');
  assert.equal(it.slugOf('  Brind ford!! '), 'brind-ford');
  assert.equal(it.slugOf('--x--'), 'x');
  assert.equal(it.slugOf('!!!'), '');
});

test('a picture is whole only when its end is there: PNG IEND, JPEG FFD9, GIF trailer, WebP length', () => {
  const dir = tmpDir('whole');
  const cases = [
    ['ok.png', PNG, true],
    ['half.png', PNG_HALF, false],
    ['ok.jpg', JPG, true],
    ['half.jpg', JPG_HALF, false],
    ['ok.gif', Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(8), Buffer.from([0x3b])]), true],
    ['half.gif', Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(8)]), false],
    ['text.png', Buffer.from('not a picture at all, just words'), false],
  ];
  for (const [name, bytes, whole] of cases) {
    const file = put(path.join(dir, name), bytes);
    assert.equal(it.isWhole(file, bytes.length), whole, name);
  }
  const webp = Buffer.alloc(20);
  webp.write('RIFF', 0, 'latin1');
  webp.writeUInt32LE(12, 4);
  webp.write('WEBP', 8, 'latin1');
  const w = put(path.join(dir, 'ok.webp'), webp);
  assert.equal(it.isWhole(w, 20), true);
  assert.equal(it.isWhole(w, 19), false, 'a WebP shorter than its header says is half-written');
  assert.equal(it.sniffHead(PNG), 'image/png');
  assert.equal(it.sniffHead(JPG), 'image/jpeg');
  assert.equal(it.sniffHead(Buffer.from('hello')), null);
});

// ---- the store, the listing and the serving ----

test('store: the two defaults are seeded only while the file is absent; a removed default stays removed', () => {
  const home = tmpDir('seed');
  const roots = [tmpDir('seedroot')];
  const first = moduleFor(home, roots).mod;
  assert.deepEqual(first.list().map((v) => v.name), ['Stars', 'Puzzlebox']);
  const stars = first.list()[0];
  assert.equal(stars.reference_path, `${process.env.ANVIL_REVIEWS_DIR}/stars/target.png`);
  assert.equal(stars.watch_glob, `${process.env.ANVIL_REVIEWS_DIR}/stars/{after*.png,pass*.png}`);
  first.remove('stars');
  const again = moduleFor(home, roots).mod;
  assert.deepEqual(again.list().map((v) => v.id), ['puzzlebox'], 'the file exists, so nothing is seeded again');
  assert.ok(fs.existsSync(path.join(home, 'iterations.json')));
});

test('listing: only the glob\'s complete pictures, oldest first, numbered; never the reference, a montage or a half-written file', async () => {
  const root = tmpDir('list');
  const home = tmpDir('listhome');
  const folder = path.join(root, 'stars');
  const ref = put(path.join(folder, 'target.png'), PNG, 1000);
  put(path.join(folder, 'after1.png'), PNG, 1001);
  put(path.join(folder, 'pass2.png'), JPG, 1002);
  put(path.join(folder, 'pass3.png'), PNG_HALF, 1003);
  put(path.join(folder, 'after4.png'), PNG, 1004);
  put(path.join(folder, 'triptych-after.png'), PNG, 1005);
  put(path.join(folder, 'close-v4.jpg'), JPG, 1006);
  put(path.join(folder, 'other.png'), PNG, 1007);
  put(path.join(folder, 'after5.txt'), PNG, 1008);
  put(path.join(folder, '.after6.png'), PNG, 1009);
  put(path.join(folder, 'afterfake.png'), Buffer.from('words'), 1010);
  const { mod } = moduleFor(home, [root]);
  mod.set({ name: 'Stars', reference_path: ref, watch_glob: `${folder}/{after*.png,pass*.png}` });
  const d = mod.detail('stars');
  assert.deepEqual(d.reference, { name: 'target.png', mtime: 1000000, size: PNG.length });
  assert.deepEqual(d.iterations.map((x) => [x.n, x.name]), [[1, 'after1.png'], [2, 'pass2.png'], [3, 'after4.png']]);
  assert.equal(d.count, 3);
  assert.equal(d.viewer.watch_glob, `${folder}/{after*.png,pass*.png}`);
  // The half-written pass3 counts once it is whole, and it is then the newest. A folder scan is kept for a moment (SCAN_MS),
  // so the new state shows after that.
  put(path.join(folder, 'pass3.png'), PNG, 1011);
  await new Promise((resolve) => setTimeout(resolve, 1600));
  const later = mod.detail('stars');
  assert.equal(later.count, 4);
  assert.equal(later.iterations[3].name, 'pass3.png');
  assert.equal(later.iterations[3].n, 4);
});

test('listing is bounded: the newest 200 are listed and all of them are counted', () => {
  const root = tmpDir('bound');
  const folder = path.join(root, 'run');
  for (let i = 0; i < 205; i += 1) put(path.join(folder, `after${String(i).padStart(3, '0')}.png`), PNG, 2000 + i);
  const { mod } = moduleFor(tmpDir('boundhome'), [root]);
  mod.set({ name: 'Run', reference_path: path.join(folder, 'missing.png'), watch_glob: `${folder}/after*.png` });
  const d = mod.detail('run');
  assert.equal(d.count, 205);
  assert.equal(d.iterations.length, it.LIST_MAX);
  assert.equal(d.iterations[0].n, 6, 'numbered over all of them');
  assert.equal(d.iterations[d.iterations.length - 1].n, 205);
  assert.equal(d.reference, null, 'a reference that is not there is null, not an error');
});

test('a missing folder is an empty listing, not an error', () => {
  const root = tmpDir('missing');
  const { mod } = moduleFor(tmpDir('missinghome'), [root]);
  mod.set({ name: 'Nowhere', reference_path: path.join(root, 'none.png'), watch_glob: path.join(root, 'nope', '*.png') });
  const d = mod.detail('nowhere');
  assert.deepEqual(d.iterations, []);
  assert.equal(d.count, 0);
  assert.equal(d.reference, null);
});

test('set: create, update by name, remove; the id is the name slug; an empty name is refused', () => {
  const root = tmpDir('crud');
  const folder = put(path.join(root, 'f', 'x.png'), PNG, 1).replace(/\/x\.png$/, '');
  const { mod, bus } = moduleFor(tmpDir('crudhome'), [root]);
  // A fresh home starts with the two defaults.
  const v = mod.set({ name: 'Puzzle Box', reference_path: path.join(folder, 'x.png'), watch_glob: `${folder}/*.png` });
  assert.equal(v.id, 'puzzle-box');
  assert.deepEqual(mod.list().map((x) => x.id), ['stars', 'puzzlebox', 'puzzle-box']);
  mod.set({ name: 'Puzzle Box', reference_path: path.join(folder, 'x.png'), watch_glob: `${folder}/p*.png` });
  assert.equal(mod.list().length, 3, 'the same name updates the viewer');
  assert.equal(mod.list()[2].watch_glob, `${folder}/p*.png`);
  assertStatus(() => mod.set({ name: '   ', reference_path: path.join(folder, 'x.png'), watch_glob: `${folder}/*.png` }), 400);
  assertStatus(() => mod.set({ name: '!!', reference_path: path.join(folder, 'x.png'), watch_glob: `${folder}/*.png` }), 400);
  const seen = [];
  bus.on('iterations.show', (ev) => seen.push(ev));
  assert.deepEqual(mod.show('puzzle-box'), { ok: true, id: 'puzzle-box' });
  assert.deepEqual(seen, [{ id: 'puzzle-box' }]);
  assertStatus(() => mod.show('nope'), 404);
  mod.remove('puzzle-box');
  assert.deepEqual(mod.list().map((x) => x.id), ['stars', 'puzzlebox']);
  assertStatus(() => mod.remove('puzzle-box'), 404);
  assertStatus(() => mod.detail('puzzle-box'), 404);
});

test('security: paths outside the allowed roots are refused at set time', () => {
  const root = tmpDir('roots');
  const outside = tmpDir('outside');
  const inFolder = put(path.join(root, 'a', 'ref.png'), PNG, 1);
  put(path.join(outside, 'secret.png'), PNG, 1);
  const { mod } = moduleFor(tmpDir('rootshome'), [root]);
  assertStatus(() => mod.set({ name: 'Out', reference_path: path.join(outside, 'secret.png'), watch_glob: `${root}/a/*.png` }), 400);
  assertStatus(() => mod.set({ name: 'Out', reference_path: inFolder, watch_glob: `${outside}/*.png` }), 400);
  assertStatus(() => mod.set({ name: 'Out', reference_path: `${root}/a/../../etc/passwd`, watch_glob: `${root}/a/*.png` }), 400);
  assertStatus(() => mod.set({ name: 'Out', reference_path: 'ref.png', watch_glob: `${root}/a/*.png` }), 400);
  assert.ok(!mod.list().some((v) => v.name === 'Out'), 'nothing was stored');
});

test('the projects folders in the settings are roots too, at once and without their secret folders', () => {
  const anvilHome = tmpDir('projhome');
  const user = tmpDir('projuser'); // stands for a home folder that is listed as a project folder
  const project = put(path.join(tmpDir('projroot'), 'delta', 'after1.png'), PNG, 1);
  const listed = put(path.join(user, 'work', 'after1.png'), PNG, 1);
  const key = put(path.join(user, '.ssh', 'after1.png'), PNG, 1);
  const data = put(path.join(anvilHome, 'pm', 'after1.png'), PNG, 1);
  const values = { agents: { projectsRoot: path.dirname(path.dirname(project)) }, permissions: { projectFolders: [] } };
  const make = (config) => it.create({ config: { home: anvilHome, iterationRoots: [], ...config }, settings: { get: () => values }, bus: new EventEmitter() });
  const set = (mod, file) => mod.set({ name: 'Run', reference_path: file, watch_glob: `${path.dirname(file)}/*.png` });
  const profile = process.env.USERPROFILE;
  if (process.platform === 'win32') process.env.USERPROFILE = user;
  const realHome = process.env.HOME;
  process.env.HOME = user;
  try {
    const mod = make({});
    set(mod, project);
    assert.equal(mod.image('run', { ref: true }).path, project);
    assertStatus(() => set(mod, listed), 400);

    values.permissions.projectFolders = [user, anvilHome, 'not/absolute', path.join(user, 'missing')];
    set(mod, listed);
    assert.equal(mod.detail('run').reference.name, 'after1.png', 'a folder listed later works without a restart');
    assertStatus(() => set(mod, key), 400);
    assertStatus(() => set(mod, data), 400);
    fs.symlinkSync(key, path.join(user, 'work', 'after2.png'));
    assertStatus(() => mod.image('run', { file: 'after2.png' }), 404);
    values.permissions.projectFolders = [path.join(user, '.ssh')];
    assertStatus(() => set(mod, key), 400);

    // ANVIL_ITERATION_ROOTS replaces every default, these folders too.
    assertStatus(() => set(make({ iterationRootsSet: true }), project), 400);
  } finally {
    if (process.platform === 'win32') process.env.USERPROFILE = profile;
    process.env.HOME = realHome;
  }
});

test('security: a symlink out of the roots is never listed, never served, and a reference that turns into one is refused', () => {
  const root = tmpDir('links');
  const outside = tmpDir('linksout');
  const secret = put(path.join(outside, 'secret.png'), PNG, 1);
  const folder = path.join(root, 'run');
  const ref = put(path.join(folder, 'target.png'), PNG, 1);
  put(path.join(folder, 'after1.png'), PNG, 2);
  fs.symlinkSync(secret, path.join(folder, 'after2.png'));
  fs.utimesSync(path.join(folder, 'after2.png'), 3, 3);
  const { mod } = moduleFor(tmpDir('linkshome'), [root]);
  mod.set({ name: 'Run', reference_path: ref, watch_glob: `${folder}/after*.png` });
  const d = mod.detail('run');
  assert.deepEqual(d.iterations.map((x) => x.name), ['after1.png'], 'the link out is not a listed iteration');
  assertStatus(() => mod.image('run', { file: 'after2.png' }), 404);
  // The reference is swapped for a link out after it was set: it is no longer shown, nor served.
  fs.unlinkSync(ref);
  fs.symlinkSync(secret, ref);
  assert.equal(mod.detail('run').reference, null);
  assertStatus(() => mod.image('run', { ref: true }), 404);
});

test('serving: a listed name only (no traversal, no slash, no unknown name), and the reference by ?ref', () => {
  const root = tmpDir('serve');
  const folder = path.join(root, 'run');
  const ref = put(path.join(folder, 'target.png'), PNG, 1);
  put(path.join(folder, 'after1.png'), PNG, 2);
  put(path.join(root, 'secret.png'), PNG, 1);
  const { mod } = moduleFor(tmpDir('servehome'), [root]);
  mod.set({ name: 'Run', reference_path: ref, watch_glob: `${folder}/after*.png` });
  for (const file of ['../secret.png', 'a/../after1.png', '/etc/passwd', '..', '.', 'nope.png', '', undefined, 'after1.png\u0000']) {
    assertStatus(() => mod.image('run', { file }), 404);
  }
  const pic = mod.image('run', { file: 'after1.png' });
  assert.equal(pic.status, 200);
  assert.equal(pic.headers['Content-Type'], 'image/png');
  assert.equal(pic.headers['Content-Length'], PNG.length);
  assert.equal(pic.path, fs.realpathSync(path.join(folder, 'after1.png')));
  assert.equal(mod.image('run', { ref: true }).headers['Content-Type'], 'image/png');
  assertStatus(() => mod.image('nope', { file: 'after1.png' }), 404);
});

// ---- the real backend: its routes, its roles, and the websocket push ----

const ANVIL_ROOT = tmpDir('routes');
const ANVIL_FOLDER = path.join(ANVIL_ROOT, 'run');
const ANVIL_REF = put(path.join(ANVIL_FOLDER, 'target.png'), PNG, 1);
put(path.join(ANVIL_FOLDER, 'after1.png'), PNG, 2);

/** One request to the test backend with a bearer token (none when token is null). */
async function api(method, p, body, token = TOKEN) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`http://127.0.0.1:${S.port}${p}`, { method, headers, body: payload });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try {
    json = JSON.parse(buf.toString('utf8'));
  } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, json, buf };
}

/** Waits for a websocket message that matches, or fails after 5 s. */
function nextEvent(match) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no matching websocket message')), 5000);
    const onMsg = (data) => {
      const m = JSON.parse(String(data));
      if (match(m)) {
        clearTimeout(timer);
        S.ws.off('message', onMsg);
        resolve(m);
      }
    };
    S.ws.on('message', onMsg);
  });
}

before(async () => {
  S.port = await freePort();
  S.home = path.join(tmpDir('routeshome'), 'home');
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('ANVIL_') && k !== 'TMUX') env[k] = v;
  const { start } = require('../server/index.js');
  S.handle = await start({
    env: {
      ...env,
      ANVIL_HOME: S.home,
      ANVIL_PORT: String(S.port),
      ANVIL_TOKEN: TOKEN,
      ANVIL_TMUX_SOCKET: path.join(S.home, 'tmux.sock'),
      ANVIL_CLAUDE_BIN: path.join(__dirname, 'fake-claude.js'),
      ANVIL_WRAPPIT_PROJECTS: path.join(S.home, 'wrappit-projects.json'),
      ANVIL_CLAUDE_PROJECTS: path.join(S.home, 'claude-projects'),
      ANVIL_VOICE: 'off',
      ANVIL_USAGE: 'off',
      ANVIL_MODELS: path.join(S.home, 'no-models'),
      ANVIL_ITERATION_ROOTS: ANVIL_ROOT,
    },
    log: () => {},
  });
  S.ctx = S.handle.ctx;
  S.ws = new WebSocket(`ws://127.0.0.1:${S.port}/ws?token=${TOKEN}`);
  await new Promise((resolve, reject) => {
    S.ws.once('open', resolve);
    S.ws.once('error', reject);
  });
});

after(async () => {
  if (S.ws) S.ws.close();
  if (S.handle) await S.handle.close();
});

test('routes: every /api/iterations route refuses a request with no token, and answers the owner and the main PM', async () => {
  for (const [method, p] of [['GET', '/api/iterations'], ['GET', '/api/iterations/stars'], ['POST', '/api/iterations/stars/show']]) {
    assert.equal((await api(method, p, undefined, null)).status, 401, `${method} ${p}`);
  }
  assert.equal((await api('GET', '/api/iterations', undefined, 'not-a-token')).status, 401);
  const asPm = await api('GET', '/api/iterations', undefined, S.ctx.pmToken);
  assert.equal(asPm.status, 200, 'the main PM may read the viewers');
  assert.ok(asPm.json.some((v) => v.id === 'stars'), 'the seeded Stars viewer is there');
});

test('routes: a project PM token gets 403 on every /api/iterations route, the picture route included', async () => {
  // The project PM pilot on for one project, then its token from the registry (no wake, no process started).
  assert.equal((await api('PUT', '/api/settings', { pm: { projectPms: true, projectPmProjects: ['city-demo'] } })).status, 200);
  try {
    S.ctx.ppm.get('city-demo');
    const cfg = JSON.parse(fs.readFileSync(path.join(S.home, 'ppm', 'city-demo', 'mcp.json'), 'utf8'));
    const ppmToken = cfg.mcpServers.anvil.env.ANVIL_TOKEN;
    assert.equal(S.ctx.ppm.roleOf(ppmToken), 'ppm:city-demo', 'the token is the project PM\'s own');

    const routes = [
      ['GET', '/api/iterations'],
      ['POST', '/api/iterations'],
      ['GET', '/api/iterations/stars'],
      ['POST', '/api/iterations/stars/remove'],
      ['POST', '/api/iterations/stars/show'],
      ['GET', '/api/iterations/stars/image?ref=1'],
      ['GET', '/api/iterations/stars/image?file=after1.png'],
      ['HEAD', '/api/iterations/stars/image?ref=1'],
    ];
    for (const [method, p] of routes) {
      const body = method === 'POST' ? { name: 'Other', reference_path: ANVIL_REF, watch_glob: `${ANVIL_FOLDER}/{after*.png}` } : undefined;
      const r = await api(method, p, body, ppmToken);
      assert.equal(r.status, 403, `${method} ${p}`);
    }
    // The picture route also takes the token in the query; that must not get past the refusal either.
    const q = await fetch(`http://127.0.0.1:${S.port}/api/iterations/stars/image?ref=1&token=${ppmToken}`);
    assert.equal(q.status, 403, 'the query token');
    await q.arrayBuffer();

    // The refused calls changed nothing: Stars is there and the refused set made no viewer.
    const list = await api('GET', '/api/iterations', undefined, S.ctx.pmToken);
    assert.ok(list.json.some((v) => v.id === 'stars'), 'Stars is still there');
    assert.equal(list.json.some((v) => v.id === 'other'), false, 'the refused set made no viewer');
  } finally {
    await api('PUT', '/api/settings', { pm: { projectPms: false } });
  }
});

test('routes: set, detail, the picture bytes, show and remove over the real server', async () => {
  const set = await api('POST', '/api/iterations', { name: 'Run', reference_path: ANVIL_REF, watch_glob: `${ANVIL_FOLDER}/after*.png` });
  assert.equal(set.status, 200);
  assert.equal(set.json.id, 'run');
  const detail = await api('GET', '/api/iterations/run');
  assert.equal(detail.status, 200);
  assert.equal(detail.json.count, 1);
  assert.deepEqual(detail.json.iterations.map((x) => [x.n, x.name]), [[1, 'after1.png']]);
  assert.equal(detail.json.reference.name, 'target.png');
  assert.equal(detail.headers.get('cache-control'), 'no-store, max-age=0');

  // The picture is a raw route: GET or HEAD with ?token=, the bytes as an image, and nothing for a name that is not listed.
  const pic = await fetch(`http://127.0.0.1:${S.port}/api/iterations/run/image?file=after1.png&v=1-1&token=${TOKEN}`);
  assert.equal(pic.status, 200);
  assert.equal(pic.headers.get('content-type'), 'image/png');
  assert.ok(Buffer.from(await pic.arrayBuffer()).equals(PNG));
  const head = await fetch(`http://127.0.0.1:${S.port}/api/iterations/run/image?ref=1&token=${TOKEN}`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  const trav = await api('GET', `/api/iterations/run/image?file=..%2F..%2Fetc%2Fpasswd&token=${TOKEN}`, undefined, null);
  assert.equal(trav.status, 404);
  const none = await fetch(`http://127.0.0.1:${S.port}/api/iterations/run/image?file=nope.png&token=${TOKEN}`);
  assert.equal(none.status, 404);
  const noToken = await fetch(`http://127.0.0.1:${S.port}/api/iterations/run/image?file=after1.png`);
  assert.equal(noToken.status, 401);

  const shown = nextEvent((m) => m.type === 'iterations.show');
  const sent = await api('POST', '/api/iterations/run/show', {});
  assert.equal(sent.status, 200);
  assert.deepEqual(await shown, { type: 'iterations.show', id: 'run' });

  // A set outside the roots is refused over the route too.
  const outside = await api('POST', '/api/iterations', { name: 'Bad', reference_path: '/etc/hostname', watch_glob: '/etc/*.png' });
  assert.equal(outside.status, 400);

  const removed = await api('POST', '/api/iterations/run/remove', {});
  assert.equal(removed.status, 200);
  assert.equal((await api('GET', '/api/iterations/run')).status, 404);
});
