'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for the media side of server/files.js: which files are audio or video, the Range header parser, the raw bytes
// of a file (raw), the GET/HEAD /api/pm/files/<id>/raw route in server/index.js, and the .mov to .mp4 conversion
// (with a stub converter, and one real run when ffmpeg is installed). Runs the real modules on a temp ANVIL_HOME.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const filesModule = require('../server/files.js');

const CHUNK = 512 * 1024;
const MB = 1024 * 1024;
const TOKEN = 'testtoken';

/** A temp home with a file store. Extra ctx fields (convert, log) go to create as they are. */
function setup(extra = {}, capBytes = 200 * MB) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-media-'));
  const files = filesModule.create({ config: { home, filesMaxBytes: capBytes }, ...extra });
  return {
    home,
    files,
    dir: path.join(home, 'files'),
    cleanup() {
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Starts an upload and sends all of buf in 512 KB pieces. Returns the last reply from chunk. */
function uploadAll(files, name, buf, type) {
  const started = files.start({ name, type, size: buf.length });
  let last = { id: started.id, received: started.received, done: started.done };
  for (let off = 0; off < buf.length; off += CHUNK) {
    last = files.chunk(started.id, off, buf.subarray(off, off + CHUNK).toString('base64'));
  }
  return last;
}

/** Polls fn until it returns a truthy value. Throws after the timeout. */
async function waitFor(label, fn, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

/** A free TCP port on 127.0.0.1. */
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

/** True when ffmpeg runs on this machine. */
function haveFfmpeg() {
  const r = spawnSync('ffmpeg', ['-version']);
  return r.status === 0;
}

test('mediaKindOf: each known extension, ext beats type, the type decides for other names, unknown is null', () => {
  const { mediaKindOf } = filesModule;
  for (const name of ['a.mp3', 'a.wav', 'a.ogg', 'a.m4a', 'a.flac', 'A.MP3']) assert.equal(mediaKindOf(name, 'application/octet-stream'), 'audio', name);
  for (const name of ['a.mp4', 'a.webm', 'a.mov', 'A.MOV']) assert.equal(mediaKindOf(name, 'application/octet-stream'), 'video', name);
  assert.equal(mediaKindOf('a.mp3', 'video/mp4'), 'audio', 'the extension wins over the type');
  assert.equal(mediaKindOf('a.mp4', 'audio/mp4'), 'video', 'the extension wins over the type');
  assert.equal(mediaKindOf('clip.avi', 'video/x-msvideo'), 'video', 'other names take the type');
  assert.equal(mediaKindOf('song.bin', 'audio/x-foo'), 'audio');
  assert.equal(mediaKindOf('notes.txt', 'Video/Whatever'), 'video', 'the type is lowercased first');
  assert.equal(mediaKindOf('a.pdf', 'application/pdf'), null);
  assert.equal(mediaKindOf('a.pdf', undefined), null);
  assert.equal(mediaKindOf(undefined, 'video/mp4'), 'video', 'no name, the type decides');
  assert.equal(mediaKindOf(undefined, undefined), null);
});

test('parseRange: a-b, a-, -n, a clamped end, a start past the end, several ranges and junk', () => {
  const { parseRange } = filesModule;
  const size = 1000;
  assert.deepEqual(parseRange('bytes=0-99', size), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=500-', size), { start: 500, end: 999 });
  assert.deepEqual(parseRange('bytes=-100', size), { start: 900, end: 999 });
  assert.deepEqual(parseRange('bytes=-5000', size), { start: 0, end: 999 }, 'a suffix longer than the file is the whole file');
  assert.deepEqual(parseRange('bytes=0-5000', size), { start: 0, end: 999 }, 'the end is clamped to size - 1');
  assert.deepEqual(parseRange('bytes=999-999', size), { start: 999, end: 999 });
  assert.equal(parseRange('bytes=1000-', size), 'unsatisfiable', 'a start at the size is past the end');
  assert.equal(parseRange('bytes=2000-3000', size), 'unsatisfiable');
  assert.equal(parseRange('bytes=-0', size), 'unsatisfiable', 'an empty suffix');

  assert.equal(parseRange('bytes=0-1,5-6', size), null, 'several ranges are ignored');
  assert.equal(parseRange('bytes=5-2', size), null, 'an end before the start is ignored');
  assert.equal(parseRange('bytes=abc', size), null);
  assert.equal(parseRange('bytes=', size), null);
  assert.equal(parseRange('bytes=-', size), null);
  assert.equal(parseRange('items=0-1', size), null);
  assert.deepEqual(parseRange('bytes=0-1 ', size), { start: 0, end: 1 }, 'spaces around the header are fine');
  assert.equal(parseRange(undefined, size), null);
  assert.equal(parseRange(42, size), null);

  assert.equal(parseRange('bytes=0-', 0), null, 'a 0-byte file ignores the range and is sent whole');
  assert.equal(parseRange('bytes=-5', 0), null);
});

test('raw: 200 whole file with the headers, and the content type rules', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const buf = crypto.randomBytes(MB);
  const last = uploadAll(s.files, 'clip.webm', buf, 'video/webm');
  const r = s.files.raw(last.id);
  assert.equal(r.status, 200);
  assert.deepEqual(r.headers, {
    'Accept-Ranges': 'bytes',
    ETag: `"${last.id}-${MB}"`,
    'Content-Type': 'video/webm',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': MB,
  });
  assert.equal(r.start, 0);
  assert.equal(r.end, MB - 1);
  assert.equal(r.path, path.join(s.dir, last.id, 'clip.webm'));
  assert.ok(fs.readFileSync(r.path).equals(buf));

  // The file's own type only counts for audio and video. Other types fall back to the extension, then octet-stream.
  const song = uploadAll(s.files, 'song.mp3', Buffer.alloc(10, 1), 'application/octet-stream');
  assert.equal(s.files.raw(song.id).headers['Content-Type'], 'audio/mpeg');
  const pdf = uploadAll(s.files, 'a.pdf', Buffer.alloc(10, 1), 'application/pdf');
  assert.equal(s.files.raw(pdf.id).headers['Content-Type'], 'application/pdf');
  const odd = uploadAll(s.files, 'a.xyz', Buffer.alloc(10, 1), 'application/octet-stream');
  assert.equal(s.files.raw(odd.id).headers['Content-Type'], 'application/octet-stream');
  const odder = uploadAll(s.files, 'a.xyz', Buffer.alloc(10, 1), 'audio/x-odd');
  assert.equal(s.files.raw(odder.id).headers['Content-Type'], 'audio/x-odd', 'an audio type given is kept');
});

test('raw: a range gives 206 with the slice, Content-Range and Content-Length; the ends and suffixes work', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const buf = crypto.randomBytes(MB);
  const last = uploadAll(s.files, 'long.mp4', buf, 'video/mp4');

  const mid = s.files.raw(last.id, 'bytes=1000-1999');
  assert.equal(mid.status, 206);
  assert.equal(mid.headers['Content-Range'], `bytes 1000-1999/${MB}`);
  assert.equal(mid.headers['Content-Length'], 1000);
  assert.equal(mid.headers['Accept-Ranges'], 'bytes');
  assert.equal(mid.start, 1000);
  assert.equal(mid.end, 1999);
  const slice = Buffer.alloc(1000);
  const fd = fs.openSync(mid.path, 'r');
  fs.readSync(fd, slice, 0, 1000, mid.start);
  fs.closeSync(fd);
  assert.ok(slice.equals(buf.subarray(1000, 2000)), 'the bytes are the ones asked for');

  const open = s.files.raw(last.id, `bytes=${MB - 10}-`);
  assert.equal(open.status, 206);
  assert.equal(open.headers['Content-Range'], `bytes ${MB - 10}-${MB - 1}/${MB}`);
  assert.equal(open.headers['Content-Length'], 10);

  const suffix = s.files.raw(last.id, 'bytes=-25');
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers['Content-Range'], `bytes ${MB - 25}-${MB - 1}/${MB}`);
  assert.equal(suffix.headers['Content-Length'], 25);

  const clamped = s.files.raw(last.id, `bytes=${MB - 5}-${MB + 500}`);
  assert.equal(clamped.status, 206);
  assert.equal(clamped.headers['Content-Length'], 5);

  const ignored = s.files.raw(last.id, 'bytes=0-1,5-6');
  assert.equal(ignored.status, 200, 'several ranges get the whole file');
  assert.equal(ignored.headers['Content-Length'], MB);
  assert.equal(ignored.headers['Content-Range'], undefined);
});

test('raw: If-Range with this copy\'s ETag keeps the range; any other one sends the whole file', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const { id } = uploadAll(s.files, 'clip.mp4', crypto.randomBytes(1000), 'video/mp4');
  const { ETag } = s.files.raw(id).headers;
  const same = s.files.raw(id, 'bytes=400-', ETag);
  assert.equal(same.status, 206);
  assert.equal(same.headers['Content-Range'], 'bytes 400-999/1000');
  assert.equal(same.headers.ETag, ETag);
  const other = s.files.raw(id, 'bytes=400-', '"another"');
  assert.equal(other.status, 200);
  assert.equal(other.headers['Content-Length'], 1000);
  assert.equal(s.files.raw(id, undefined, ETag).status, 200, 'no range asked, so the whole file');
});

test('raw: a range past the end gives 416 with bytes */size; a missing or unfinished file gives 404', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const last = uploadAll(s.files, 'short.wav', crypto.randomBytes(1000), 'audio/wav');
  const bad = s.files.raw(last.id, 'bytes=1000-');
  assert.equal(bad.status, 416);
  assert.equal(bad.headers['Content-Range'], 'bytes */1000');
  assert.equal(bad.headers['Content-Length'], 0);
  assert.equal(bad.start, null);
  assert.equal(bad.end, null);

  assert.throws(() => s.files.raw('file-000000000000'), { status: 404, message: 'file not found' });
  const half = s.files.start({ name: 'half.mp3', size: 10 });
  assert.throws(() => s.files.raw(half.id), { status: 404, message: 'file not found' }, 'an unfinished upload is not there');
  assert.throws(() => s.files.raw('../secret'), { status: 400, message: 'bad file id' });
});

test('raw: a 0-byte file is 200 with no body, even when a range is asked for', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const started = s.files.start({ name: 'empty.mp3', size: 0 });
  const r = s.files.raw(started.id, 'bytes=0-');
  assert.equal(r.status, 200);
  assert.equal(r.headers['Content-Length'], 0);
  assert.equal(r.headers['Content-Type'], 'audio/mpeg');
});

test('conversion: a .mov that finishes is swapped for a .mp4 (video/mp4), and the .mov is removed', async (t) => {
  const calls = [];
  const s = setup({
    convert: async (input, output) => {
      calls.push({ input, output });
      fs.writeFileSync(output, Buffer.from('fake mp4 bytes'));
    },
  });
  t.after(() => s.cleanup());
  const last = uploadAll(s.files, 'clip.mov', Buffer.alloc(2000, 7), 'video/quicktime');
  await waitFor('the .mov to become .mp4', () => s.files.read(last.id).name === 'clip.mp4');

  const folder = path.join(s.dir, last.id);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, path.join(folder, 'clip.mov'));
  assert.equal(path.dirname(calls[0].output), folder, 'the temp copy is in the same folder');
  assert.ok(calls[0].output.endsWith('.mp4'));
  const meta = s.files.meta(last.id);
  assert.deepEqual(meta, { id: last.id, name: 'clip.mp4', type: 'video/mp4', bytes: 'fake mp4 bytes'.length, from: 'owner' });
  assert.deepEqual(fs.readdirSync(folder), ['clip.mp4'], 'the original and the temp copy are gone');
  assert.equal(s.files.data(last.id, 0).data, Buffer.from('fake mp4 bytes').toString('base64'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, `${last.id}.json`), 'utf8')).name, 'clip.mp4', 'the record is saved');
});

test('conversion: a failed conversion keeps the .mov, removes the temp copy, and logs once', async (t) => {
  const logged = [];
  const s = setup({
    log: (msg) => logged.push(msg),
    convert: async (input, output) => {
      fs.writeFileSync(output, Buffer.from('half done'));
      throw new Error('ffmpeg exited with code 1');
    },
  });
  t.after(() => s.cleanup());
  const last = uploadAll(s.files, 'bad.mov', Buffer.alloc(500, 1), 'video/quicktime');
  await waitFor('the failure to be logged', () => logged.length === 1);
  assert.match(logged[0], /could not convert .* kept the original: ffmpeg exited with code 1/);
  assert.equal(s.files.read(last.id).name, 'bad.mov');
  assert.equal(s.files.meta(last.id).type, 'video/quicktime');
  assert.deepEqual(fs.readdirSync(path.join(s.dir, last.id)), ['bad.mov'], 'the temp copy is removed');
});

test('conversion: only .mov, .avi and .mkv are queued; other video and audio are left alone', async (t) => {
  const calls = [];
  const s = setup({
    convert: async (input, output) => {
      calls.push(input);
      fs.writeFileSync(output, Buffer.from('x'));
    },
  });
  t.after(() => s.cleanup());
  const mp4 = uploadAll(s.files, 'keep.mp4', Buffer.alloc(100, 1), 'video/mp4');
  const mp3 = uploadAll(s.files, 'song.mp3', Buffer.alloc(100, 1), 'audio/mpeg');
  const mkv = uploadAll(s.files, 'movie.MKV', Buffer.alloc(100, 1), 'video/x-matroska');
  await waitFor('the .mkv to convert', () => s.files.read(mkv.id).name === 'movie.mp4');
  assert.equal(calls.length, 1, 'only the .mkv was converted');
  assert.equal(s.files.read(mp4.id).name, 'keep.mp4');
  assert.equal(s.files.read(mp3.id).name, 'song.mp3');
});

test('conversion: a target name that is already there is left alone, and the .mov stays', async (t) => {
  const logged = [];
  let calls = 0;
  const s = setup({
    log: (msg) => logged.push(msg),
    convert: async () => {
      calls += 1;
    },
  });
  t.after(() => s.cleanup());
  const started = s.files.start({ name: 'dup.mov', size: 4 });
  s.files.chunk(started.id, 0, Buffer.alloc(4, 2).toString('base64'));
  // The job runs after this turn, so the name is taken before it looks.
  fs.writeFileSync(path.join(s.dir, started.id, 'dup.mp4'), 'someone else');
  await waitFor('the skip to be logged', () => logged.length === 1);
  assert.match(logged[0], /not converting dup\.mov: dup\.mp4 is already there/);
  assert.equal(calls, 0);
  assert.equal(s.files.read(started.id).name, 'dup.mov');
  assert.equal(fs.readFileSync(path.join(s.dir, started.id, 'dup.mp4'), 'utf8'), 'someone else');
});

test('conversion: a record pruned during the conversion means the new copy is thrown away', async (t) => {
  let tmpPath = null;
  let ran = false;
  let folder = null;
  const logged = [];
  const s = setup({
    log: (msg) => logged.push(msg),
    convert: async (input, output) => {
      tmpPath = output;
      fs.writeFileSync(output, Buffer.from('new copy'));
      // The file is removed while ffmpeg was running (as the cap would do).
      fs.rmSync(folder, { recursive: true, force: true });
      fs.rmSync(`${folder}.json`, { force: true });
      ran = true;
    },
  });
  t.after(() => s.cleanup());
  const last = uploadAll(s.files, 'gone.mov', Buffer.alloc(300, 1), 'video/quicktime');
  folder = path.join(s.dir, last.id);
  await waitFor('the conversion to finish', () => ran && !fs.existsSync(tmpPath));
  assert.equal(fs.existsSync(folder), false, 'nothing is left behind');
  assert.equal(s.files.read(last.id), null);
  assert.deepEqual(logged, [], 'a pruned file is not an error');
});

test('conversion: without ffmpeg on PATH, a .mov is kept and one note is logged; the upload still works', async (t) => {
  const logged = [];
  const savedPath = process.env.PATH;
  process.env.PATH = '/nonexistent-anvil-path';
  let s;
  try {
    s = setup({ log: (msg) => logged.push(msg) });
  } finally {
    process.env.PATH = savedPath;
  }
  t.after(() => s.cleanup());
  const a = uploadAll(s.files, 'a.mov', Buffer.alloc(50, 1), 'video/quicktime');
  const b = uploadAll(s.files, 'b.mov', Buffer.alloc(50, 1), 'video/quicktime');
  await waitFor('the note to be logged', () => logged.length >= 1);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(logged.length, 1, 'the note is logged once');
  assert.match(logged[0], /ffmpeg is not on PATH/);
  assert.equal(s.files.read(a.id).name, 'a.mov');
  assert.equal(s.files.read(b.id).name, 'b.mov');
});

test('conversion with the real ffmpeg: a 1 second testsrc .mov becomes a playable .mp4', { timeout: 120000 }, async (t) => {
  if (!haveFfmpeg()) {
    t.skip('ffmpeg is not installed, so the real conversion is not run');
    return;
  }
  const s = setup();
  t.after(() => s.cleanup());
  const src = path.join(s.home, 'src.mov');
  execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x240:rate=10', '-c:v', 'mpeg4', src], {
    stdio: 'ignore',
    timeout: 60000,
  });
  const last = uploadAll(s.files, 'real.mov', fs.readFileSync(src), 'video/quicktime');
  await waitFor('the real conversion to finish', () => s.files.read(last.id).name === 'real.mp4', 60000);
  const meta = s.files.meta(last.id);
  assert.equal(meta.name, 'real.mp4');
  assert.equal(meta.type, 'video/mp4');
  const head = s.files.data(last.id, 0);
  assert.equal(Buffer.from(head.data, 'base64').subarray(4, 8).toString('latin1'), 'ftyp', 'the output is an mp4 container');
  assert.deepEqual(fs.readdirSync(path.join(s.dir, last.id)), ['real.mp4']);
});

test('the raw route: Bearer or ?token= on this route only; 200, 206, 416, HEAD and 404 over HTTP', { timeout: 60000 }, async (t) => {
  // A real backend on a free port, with the same settings the other server tests use. Nothing outside the temp folder is touched.
  const { start } = require('../server/index.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-media-srv-'));
  const sock = path.join(root, 'tmux.sock');
  const claudeProjects = path.join(root, 'claude-projects');
  const wrappitList = path.join(root, 'wrappit-projects.json');
  fs.mkdirSync(claudeProjects);
  fs.writeFileSync(wrappitList, '[]');
  // A stub wrappit first on the PATH, so no export from this server reaches the real one.
  const stubBin = path.join(root, 'bin');
  fs.mkdirSync(stubBin);
  fs.symlinkSync(path.join(__dirname, 'fake', 'wrappit-stub.js'), path.join(stubBin, 'wrappit'));
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('ANVIL_') && k !== 'TMUX') env[k] = v;
  }
  const port = await freePort();
  const handle = await start({
    log: () => {},
    env: {
      ...env,
      PATH: `${stubBin}:${process.env.PATH}`,
      ANVIL_HOME: path.join(root, 'home'),
      ANVIL_PORT: String(port),
      ANVIL_TOKEN: TOKEN,
      ANVIL_TMUX_SOCKET: sock,
      ANVIL_CLAUDE_BIN: path.join(__dirname, 'fake-claude.js'),
      ANVIL_WRAPPIT_PROJECTS: wrappitList,
      ANVIL_VOICE: 'off',
      ANVIL_USAGE: 'off',
      ANVIL_MODELS: path.join(root, 'no-models'),
      ANVIL_CLAUDE_PROJECTS: claudeProjects,
    },
  });
  t.after(async () => {
    await handle.close();
    spawnSync('tmux', ['-S', sock, 'kill-server'], { stdio: 'ignore' });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const base = handle.ctx.config.url;
  const buf = crypto.randomBytes(300 * 1024);

  // Put one file in the store the way the app does: start, then one chunk.
  const started = await fetch(`${base}/api/pm/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'song.mp3', type: 'audio/mpeg', size: buf.length }),
  });
  const { id } = await started.json();
  const sent = await fetch(`${base}/api/pm/files/${id}/chunk`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ offset: 0, data: buf.toString('base64') }),
  });
  assert.equal(sent.status, 200);
  const raw = `${base}/api/pm/files/${id}/raw`;

  const bearer = await fetch(raw, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(bearer.status, 200);
  assert.equal(bearer.headers.get('content-type'), 'audio/mpeg');
  assert.equal(bearer.headers.get('accept-ranges'), 'bytes');
  assert.equal(bearer.headers.get('content-length'), String(buf.length));
  assert.ok(Buffer.from(await bearer.arrayBuffer()).equals(buf));

  const query = await fetch(`${raw}?token=${TOKEN}`);
  assert.equal(query.status, 200, 'the token in the query works on the raw route');
  assert.ok(Buffer.from(await query.arrayBuffer()).equals(buf));

  const ranged = await fetch(raw, { headers: { Authorization: `Bearer ${TOKEN}`, Range: 'bytes=100-199' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), `bytes 100-199/${buf.length}`);
  assert.equal(ranged.headers.get('content-length'), '100');
  assert.ok(Buffer.from(await ranged.arrayBuffer()).equals(buf.subarray(100, 200)));

  const far = await fetch(raw, { headers: { Authorization: `Bearer ${TOKEN}`, Range: `bytes=${buf.length}-` } });
  assert.equal(far.status, 416);
  assert.equal(far.headers.get('content-range'), `bytes */${buf.length}`);
  assert.deepEqual(await far.json(), { error: 'range not satisfiable' });

  const head = await fetch(raw, { method: 'HEAD', headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(buf.length));
  assert.equal((await head.arrayBuffer()).byteLength, 0, 'HEAD has no body');

  assert.equal((await fetch(raw)).status, 401, 'no token is refused');
  assert.equal((await fetch(`${raw}?token=wrong`)).status, 401, 'a wrong query token is refused');
  const wrongHeader = await fetch(`${base}/api/pm/files/${id}/raw?token=${TOKEN}`, { headers: { Authorization: 'Bearer nope' } });
  assert.equal(wrongHeader.status, 401, 'a bad header is refused even with a good query token');

  const other = await fetch(`${base}/api/state?token=${TOKEN}`);
  assert.equal(other.status, 401, 'other routes still take the header only');
  const otherMeta = await fetch(`${base}/api/pm/files/${id}?token=${TOKEN}`);
  assert.equal(otherMeta.status, 401);

  const missing = await fetch(`${base}/api/pm/files/file-000000000000/raw`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'file not found' });
  const badId = await fetch(`${base}/api/pm/files/..%2Fsecret/raw`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(badId.status, 400);
});
