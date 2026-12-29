'use strict';
// Tests for server/files.js: uploads in pieces, reading them back, the checks on ids, sizes, offsets and base64,
// safe names and media types, the size cap, stale uploads, the file modes, send_file's copy from disk, and the file
// settings in server/config.js. Runs the real module on a temp ANVIL_HOME.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const configModule = require('../server/config.js');
const filesModule = require('../server/files.js');

const CHUNK = 512 * 1024;
const MB = 1024 * 1024;

/** A temp home with a file store. capBytes is the folder cap; the default is far above what a test uses. */
function setup(capBytes = 200 * MB) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-files-'));
  const files = filesModule.create({ config: { home, filesMaxBytes: capBytes } });
  return {
    home,
    files,
    dir: path.join(home, 'files'),
    cleanup() {
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Random bytes of the given size. */
function bytesOf(size) {
  return crypto.randomBytes(size);
}

/** Starts an upload and sends all of buf in 512 KB pieces. Returns the last reply from chunk (or start for size 0). */
function uploadAll(files, name, buf, type) {
  const started = files.start({ name, type, size: buf.length });
  let last = { id: started.id, received: started.received, done: started.done };
  for (let off = 0; off < buf.length; off += CHUNK) {
    last = files.chunk(started.id, off, buf.subarray(off, off + CHUNK).toString('base64'));
  }
  return last;
}

/** Reads a whole finished file back through the data pieces, the way the app does. */
function downloadAll(files, id) {
  const parts = [];
  let offset = 0;
  for (;;) {
    const piece = files.data(id, offset);
    parts.push(Buffer.from(piece.data, 'base64'));
    offset = piece.next;
    if (piece.done) break;
  }
  return Buffer.concat(parts);
}

/** Sets the created time of a file's record, so tests can make a file old without waiting. */
function setCreated(s, id, ms) {
  const file = path.join(s.dir, `${id}.json`);
  const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
  meta.created = ms;
  fs.writeFileSync(file, JSON.stringify(meta));
}

test('start, chunk, meta and data: a small file is stored under its safe name and reads back exactly', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const body = Buffer.from('{"type":"service_account"}\n');
  const started = s.files.start({ name: 'service-account.json', type: 'application/json', size: body.length });
  assert.deepEqual(started, { id: started.id, chunkBytes: CHUNK, received: 0, done: false });
  assert.match(started.id, /^file-[0-9a-f]{12}$/);
  assert.deepEqual(s.files.chunk(started.id, 0, body.toString('base64')), { id: started.id, received: body.length, done: true, name: 'service-account.json', type: 'application/json', bytes: body.length });

  assert.deepEqual(s.files.meta(started.id), { id: started.id, name: 'service-account.json', type: 'application/json', bytes: body.length, from: 'owner' });
  assert.deepEqual(s.files.data(started.id, 0), { id: started.id, offset: 0, data: body.toString('base64'), next: body.length, done: true });
  assert.ok(downloadAll(s.files, started.id).equals(body));

  const read = s.files.read(started.id);
  assert.deepEqual(read, { id: started.id, name: 'service-account.json', type: 'application/json', bytes: body.length, path: path.join(s.dir, started.id, 'service-account.json') });
  assert.ok(fs.readFileSync(read.path).equals(body));
  assert.deepEqual(fs.readdirSync(path.join(s.dir, started.id)), ['service-account.json'], 'no .part file is left');
  assert.equal(s.files.has(started.id), true);
});

test('a 1.2 MB upload in three pieces reassembles byte-exact, and reads back in pieces', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const buf = bytesOf(Math.round(1.2 * MB));
  const last = uploadAll(s.files, 'big.bin', buf, 'application/octet-stream');
  assert.equal(last.done, true);
  assert.equal(last.bytes, buf.length);
  assert.ok(downloadAll(s.files, last.id).equals(buf));
  const first = s.files.data(last.id, 0);
  assert.equal(first.next, CHUNK, 'a piece is at most 512 KB');
  assert.equal(first.done, false);
  const tail = s.files.data(last.id, CHUNK * 2);
  assert.equal(tail.next, buf.length);
  assert.equal(tail.done, true);
  assert.ok(Buffer.from(tail.data, 'base64').equals(buf.subarray(CHUNK * 2)));
});

test('a file of 0 bytes is finished at once, and reads back as an empty piece', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const started = s.files.start({ name: 'empty.txt', type: 'text/plain', size: 0 });
  assert.deepEqual(started, { id: started.id, chunkBytes: CHUNK, received: 0, done: true });
  assert.equal(fs.readFileSync(s.files.read(started.id).path).length, 0);
  assert.deepEqual(s.files.data(started.id, 0), { id: started.id, offset: 0, data: '', next: 0, done: true });
});

test('an unfinished upload is not there for the app or the PM, and a bad id is refused before the disk is touched', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const started = s.files.start({ name: 'half.bin', size: 10 });
  s.files.chunk(started.id, 0, Buffer.alloc(4, 1).toString('base64'));
  assert.throws(() => s.files.meta(started.id), { status: 404, message: 'file not found' });
  assert.throws(() => s.files.data(started.id, 0), { status: 404, message: 'file not found' });
  assert.equal(s.files.read(started.id), null);
  assert.equal(s.files.has(started.id), false);

  // Ids from outside: a traversal, a wrong shape and junk are all 400 'bad file id', and nothing outside is read.
  fs.writeFileSync(path.join(s.home, 'secret.json'), '{}');
  for (const bad of ['../secret', `${started.id}/..`, '../../secret', 'file-ABCDEF123456', 'file-0123456789', '', undefined, 42]) {
    assert.throws(() => s.files.meta(bad), { status: 400, message: 'bad file id' }, `meta(${String(bad)})`);
    assert.throws(() => s.files.data(bad, 0), { status: 400, message: 'bad file id' }, `data(${String(bad)})`);
    assert.throws(() => s.files.chunk(bad, 0, 'AAAA'), { status: 400, message: 'bad file id' }, `chunk(${String(bad)})`);
    assert.equal(s.files.read(bad), null, `read(${String(bad)})`);
    assert.equal(s.files.has(bad), false, `has(${String(bad)})`);
  }
  assert.throws(() => s.files.chunk('file-000000000000', 0, 'AAAA'), { status: 404, message: 'upload not found' });
});

test('bad sizes, offsets and pieces are refused with 400, and a finished upload takes no more pieces', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  for (const size of [-1, 1.5, '12', NaN, undefined, null]) {
    assert.throws(() => s.files.start({ name: 'x', size }), { status: 400, message: 'size must be a whole number of bytes' }, `size ${String(size)}`);
  }
  assert.throws(() => s.files.start({ name: 'x' }), { status: 400 });
  assert.throws(() => s.files.start(), { status: 400 });

  const started = s.files.start({ name: 'pieces.bin', size: 8 });
  assert.throws(() => s.files.chunk(started.id, 2, 'AAAA'), { status: 400, message: 'offset must be 0' });
  assert.throws(() => s.files.chunk(started.id, '0', 'AAAA'), { status: 400, message: 'offset must be 0' });
  assert.throws(() => s.files.chunk(started.id, 0, ''), { status: 400, message: 'data is empty' });
  assert.throws(() => s.files.chunk(started.id, 0, undefined), { status: 400, message: 'data is empty' });
  assert.throws(() => s.files.chunk(started.id, 0, 'A'), { status: 400, message: 'data is empty' }, 'one letter is not a whole byte');
  assert.throws(() => s.files.chunk(started.id, 0, `data:application/octet-stream;base64,${Buffer.alloc(8).toString('base64')}`), { status: 400, message: 'data must be plain base64, without a data: prefix' });
  assert.throws(() => s.files.chunk(started.id, 0, 'not base64!'), { status: 400 });
  assert.throws(() => s.files.chunk(started.id, 0, Buffer.alloc(9, 1).toString('base64')), { status: 400, message: 'chunk goes past the end of the file' });
  assert.throws(() => s.files.chunk(started.id, 0, Buffer.alloc(CHUNK + 1, 1).toString('base64')), { status: 400, message: 'chunk is larger than 512 KB' });
  assert.equal(s.files.chunk(started.id, 0, Buffer.alloc(8, 3).toString('base64')).done, true);
  assert.throws(() => s.files.chunk(started.id, 8, 'AAAA'), { status: 400, message: 'upload already done' });

  const kept = fs.readFileSync(s.files.read(started.id).path);
  assert.ok(kept.equals(Buffer.alloc(8, 3)), 'the refused pieces wrote nothing');

  assert.throws(() => s.files.data(started.id, -1), { status: 400, message: 'offset must be a whole number from 0 to 8' });
  assert.throws(() => s.files.data(started.id, 9), { status: 400 });
  assert.throws(() => s.files.data(started.id, '1.5'), { status: 400 });
  assert.throws(() => s.files.data(started.id, 'abc'), { status: 400 });
  assert.equal(s.files.data(started.id, '8').done, true, 'the end is a valid offset');
  assert.equal(s.files.data(started.id, '3').data, Buffer.alloc(5, 3).toString('base64'));
});

test('a file over 25 MB is refused with 413 at start; exactly 25 MB is allowed', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  assert.throws(() => s.files.start({ name: 'huge.bin', size: 30 * MB }), { status: 413, message: 'file is 30.0 MB; the limit is 25 MB' });
  assert.deepEqual(fs.readdirSync(s.dir), [], 'nothing was written');
  const ok = s.files.start({ name: 'edge.bin', size: 25 * MB });
  assert.equal(ok.done, false);
});

test('safe names: slashes, control characters, leading dots, dot names and length are all handled', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const { safeName } = filesModule;
  assert.equal(safeName('../x'), '_._x');
  assert.equal(safeName('..\\..\\x'), '_._.._x', 'backslashes become underscores too');
  assert.equal(safeName('a/b\\c.txt'), 'a_b_c.txt');
  assert.equal(safeName('.env'), '_env');
  assert.equal(safeName('a\x00b\x1fc\x7fd.txt'), 'abcd.txt');
  assert.equal(safeName('  spaced name.pdf  '), 'spaced name.pdf');
  assert.equal(safeName('.'), 'file');
  assert.equal(safeName('..'), 'file');
  assert.equal(safeName(''), 'file');
  assert.equal(safeName('   '), 'file');
  assert.equal(safeName('\x01\x02'), 'file');
  assert.equal(safeName(42), 'file');
  assert.equal(safeName(undefined), 'file');
  assert.equal(safeName('x'.repeat(200)).length, 150);
  const long = safeName(`${'x'.repeat(200)}.pdf`);
  assert.equal(long.length, 150);
  assert.ok(long.endsWith('.pdf'), 'a cut name keeps its extension');

  // Through the store: the name is stored as the safe name, inside the file's own folder.
  const started = s.files.start({ name: '../x', size: 3 });
  s.files.chunk(started.id, 0, 'AAAA');
  const read = s.files.read(started.id);
  assert.equal(read.name, '_._x');
  assert.equal(path.dirname(read.path), path.join(s.dir, started.id));
  assert.equal(fs.existsSync(path.join(s.home, 'x')), false, 'nothing is written outside the folder');
});

test('media types: lowercased when they look like type/subtype, else octet-stream', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const typeOf = (type) => {
    const started = s.files.start({ name: 'a', type, size: 0 });
    return s.files.meta(started.id).type;
  };
  assert.equal(typeOf('Image/PNG'), 'image/png');
  assert.equal(typeOf('application/vnd.ms-excel+xml'), 'application/vnd.ms-excel+xml');
  assert.equal(typeOf('not a type'), 'application/octet-stream');
  assert.equal(typeOf('a/b/c'), 'application/octet-stream');
  assert.equal(typeOf('/x'), 'application/octet-stream');
  assert.equal(typeOf(42), 'application/octet-stream');
  assert.equal(typeOf(undefined), 'application/octet-stream');
});

test('the cap removes the oldest finished files first, file and record together, and never the one just finished', (t) => {
  // Each file is 1000 bytes. The cap holds two of them, so the third finished file pushes the oldest out.
  const s = setup(2500);
  t.after(() => s.cleanup());
  const a = uploadAll(s.files, 'a.bin', bytesOf(1000));
  setCreated(s, a.id, 1000);
  const b = uploadAll(s.files, 'b.bin', bytesOf(1000));
  setCreated(s, b.id, 2000);
  const c = uploadAll(s.files, 'c.bin', bytesOf(1000));
  assert.equal(s.files.has(a.id), false, 'the oldest file is gone');
  assert.equal(fs.existsSync(path.join(s.dir, a.id)), false);
  assert.equal(fs.existsSync(path.join(s.dir, `${a.id}.json`)), false);
  assert.equal(s.files.has(b.id), true);
  assert.equal(s.files.has(c.id), true, 'the file just finished is kept');
});

test('a single file over the cap on its own is still kept; the older ones go', (t) => {
  const s = setup(500);
  t.after(() => s.cleanup());
  const a = uploadAll(s.files, 'a.bin', bytesOf(200));
  setCreated(s, a.id, 1000);
  const b = uploadAll(s.files, 'b.bin', bytesOf(1000));
  assert.equal(s.files.has(a.id), false);
  assert.equal(s.files.has(b.id), true, 'the file just finished is never deleted');
});

test('unfinished uploads older than an hour are removed when a new upload starts; young ones and folders with a record are kept', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const old = s.files.start({ name: 'old.bin', size: 10 });
  s.files.chunk(old.id, 0, Buffer.alloc(4).toString('base64'));
  setCreated(s, old.id, Date.now() - 2 * 60 * 60 * 1000);
  assert.equal(fs.existsSync(path.join(s.dir, old.id)), true, 'the old one is still there before the next start');
  const young = s.files.start({ name: 'young.bin', size: 10 });

  // A folder with no record (the backend stopped during a start) goes too, once it is an hour old.
  const orphan = path.join(s.dir, 'file-aaaaaaaaaaaa');
  fs.mkdirSync(orphan, { mode: 0o700 });
  const hourAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(orphan, hourAgo, hourAgo);

  s.files.start({ name: 'new.bin', size: 10 });
  assert.equal(fs.existsSync(path.join(s.dir, old.id)), false, 'the stale folder is gone');
  assert.equal(fs.existsSync(path.join(s.dir, `${old.id}.json`)), false, 'and its record');
  assert.equal(fs.existsSync(orphan), false, 'the stale folder without a record is gone');
  assert.throws(() => s.files.chunk(old.id, 4, 'AAAA'), { status: 404, message: 'upload not found' });
  assert.equal(fs.existsSync(path.join(s.dir, `${young.id}.json`)), true, 'a young upload is kept');
  assert.equal(fs.existsSync(path.join(s.dir, young.id)), true);
});

test('modes: the files folder and each file folder are 0700; files and records are 0600', { skip: process.platform === 'win32' && 'POSIX mode bits only. Windows ACLs are checked in the installer tests' }, (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const started = s.files.start({ name: 'mode.bin', size: 4 });
  if (process.platform !== 'win32') assert.equal(fs.statSync(s.dir).mode & 0o777, 0o700);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(s.dir, started.id)).mode & 0o777, 0o700);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(s.dir, `${started.id}.json`)).mode & 0o777, 0o600);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(s.dir, started.id, 'mode.bin.part')).mode & 0o777, 0o600, 'the .part copy is owner-only while it arrives');
  s.files.chunk(started.id, 0, Buffer.alloc(4).toString('base64'));
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(s.dir, started.id, 'mode.bin')).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(s.dir, started.id, 'mode.bin.part')), false);
});

test('saveFile: an absolute regular file is copied in as from pm, named by its basename, typed by its extension', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const src = path.join(s.home, 'report.PDF');
  const body = bytesOf(3000);
  fs.writeFileSync(src, body);
  const saved = s.files.saveFile(src);
  assert.deepEqual(saved, { id: saved.id, name: 'report.PDF', type: 'application/pdf', bytes: 3000 });
  assert.equal(s.files.meta(saved.id).from, 'pm');
  assert.ok(fs.readFileSync(s.files.read(saved.id).path).equals(body));
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(s.dir, saved.id, 'report.PDF')).mode & 0o777, 0o600);
  assert.ok(downloadAll(s.files, saved.id).equals(body));

  const odd = path.join(s.home, 'notes.xyz');
  fs.writeFileSync(odd, 'x');
  assert.equal(s.files.saveFile(odd).type, 'application/octet-stream');
  const dot = path.join(s.home, '.env');
  fs.writeFileSync(dot, 'KEY=1');
  assert.equal(s.files.saveFile(dot).name, '_env');
});

test('saveFile: bad paths get clear errors, and a file over 25 MB is refused with 413 and nothing is kept', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  assert.throws(() => s.files.saveFile('report.pdf'), { status: 400, message: 'path must be an absolute path' });
  assert.throws(() => s.files.saveFile(undefined), { status: 400, message: 'path must be an absolute path' });
  assert.throws(() => s.files.saveFile(path.join(s.home, 'nope.pdf')), { status: 404, message: 'no such file' });
  assert.throws(() => s.files.saveFile(path.join(s.home, 'nope', 'deeper.pdf')), { status: 404, message: 'no such file' });
  assert.throws(() => s.files.saveFile(s.home), { status: 400, message: 'path is not a regular file' });
  const big = path.join(s.home, 'big.zip');
  fs.writeFileSync(big, '');
  fs.truncateSync(big, 30 * MB);
  assert.throws(() => s.files.saveFile(big), { status: 413, message: 'file is 30.0 MB; the limit is 25 MB' });
  assert.deepEqual(fs.readdirSync(s.dir), [], 'nothing was written');
});

test('sizeText: 512 B, 2.3 KB and 7.2 MB, one decimal, 1024-based', () => {
  const { sizeText } = filesModule;
  assert.equal(sizeText(0), '0 B');
  assert.equal(sizeText(512), '512 B');
  assert.equal(sizeText(1023), '1023 B');
  assert.equal(sizeText(2355), '2.3 KB');
  assert.equal(sizeText(Math.round(7.2 * MB)), '7.2 MB');
});

test('ANVIL_FILES_MAX_MB sets the folder cap in bytes: 500 MB by default, decimals allowed, junk refused', () => {
  const env = { ANVIL_TOKEN: 'testtoken', ANVIL_HOME: '/nonexistent-anvil-test' };
  assert.equal(configModule.load(env).filesMaxBytes, 500 * MB);
  assert.equal(configModule.load({ ...env, ANVIL_FILES_MAX_MB: '0.5' }).filesMaxBytes, 512 * 1024);
  assert.equal(configModule.load({ ...env, ANVIL_FILES_MAX_MB: '20' }).filesMaxBytes, 20 * MB);
  assert.throws(() => configModule.load({ ...env, ANVIL_FILES_MAX_MB: '0' }), /ANVIL_FILES_MAX_MB/);
  assert.throws(() => configModule.load({ ...env, ANVIL_FILES_MAX_MB: 'lots' }), /ANVIL_FILES_MAX_MB/);
});
