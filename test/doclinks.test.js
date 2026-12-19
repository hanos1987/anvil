'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for server/doclinks.js: the folders a doc links (the folder POST, DELETE and the links GET), the pictures in them
// (the listing and the fetch, with every path and symlink rule), and one run of the real server for the token and the 201.
// Temp data folders and temp linked folders; nothing touches the owner's files.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const doclinks = require('../server/doclinks.js');
const docsModule = require('../server/docs.js');
const store = require('../server/store.js');

const TOKEN = 'testtoken';
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// A PNG, a JPEG, a GIF and a WebP: the signature and a little more, enough for the first-bytes check.
const PNG = Buffer.concat([SIG, Buffer.from('0000000d49484452000000040000000308020000', 'hex')]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const GIF = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(8)]);
const WEBP = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBPVP8 ', 'latin1'), Buffer.alloc(8)]);
const TEXT_AS_PNG = Buffer.from('this is not a picture, only text', 'utf8');

/**
 * The module pair on a data folder (a fresh temp one by default): the docs module and the linked-folder module, with a stub
 * bus, a fake PM whose transcript is the `entries` array the test fills, and the seed off unless opts.env turns it on.
 * Returns the parts and a cleanup that closes the docs and, for a home the test made, removes it.
 */
function setup(opts = {}) {
  const ownsHome = !opts.home;
  const home = opts.home || fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-doclinks-home-'));
  const fixtures = opts.fixtures || fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-doclinks-fix-'));
  const entries = opts.entries || [];
  const bus = new EventEmitter();
  const ctx = {
    config: { home, env: { ANVIL_DOCS_SEED: 'off', ...(opts.env || {}) } },
    bus,
    store,
    log: () => {},
    settings: { get: () => ({ pm: { autoEvents: true } }) },
    pm: { transcript: (n) => entries.slice(-n), injectEvent() {} },
  };
  const docs = docsModule.create(ctx, { digestQuietMs: 60000, digestMaxMs: 600000 });
  const dl = doclinks.create(ctx, docs);
  // server/index.js gives the docs module the same link: a folder block is checked against the doc's linked folders.
  ctx.doclinks = dl;
  return {
    home, fixtures, entries, ctx, docs, dl,
    cleanup() {
      docs.close();
      if (ownsHome) fs.rmSync(home, { recursive: true, force: true });
      if (!opts.fixtures) fs.rmSync(fixtures, { recursive: true, force: true });
    },
  };
}

/**
 * Calls a route of the docs or linked-folder module the way server/index.js does. Returns { status, body }: a Reply gives
 * its own status; a thrown error gives its status (500 when it has none) and its message.
 */
function send(s, method, p, body = {}, query = '') {
  const route = [...s.docs.routes, ...s.dl.routes].find((r) => r.method === method && r.re.test(p));
  if (!route) return { status: 404, body: { error: `no route ${method} ${p}` } };
  try {
    const out = route.fn(route.re.exec(p), body, new URLSearchParams(query));
    if (out instanceof doclinks.Reply) return { status: out.status, body: out.body };
    return { status: 200, body: out };
  } catch (e) {
    return { status: e.status || 500, body: { error: e.message } };
  }
}

/** A new doc with the given title; returns its id. */
function newDoc(s, title) {
  return send(s, 'POST', '/api/docs', { title }).body.id;
}

/** Links a folder to a doc through the route; returns the reply. */
function link(s, docId, folder, label) {
  return send(s, 'POST', `/api/docs/${docId}/folders`, label === undefined ? { path: folder } : { path: folder, label });
}

/** A folder with pictures in it and the trouble the tests look at. Returns its path. */
function makeFolder(s, name = 'pics') {
  const dir = path.join(s.fixtures, name);
  fs.mkdirSync(path.join(dir, 'sub', 'deep', 'l2', 'l3', 'l4'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.png'), PNG);
  fs.writeFileSync(path.join(dir, 'UP.PNG'), PNG);
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'hello');
  fs.writeFileSync(path.join(dir, 'page.html'), '<p>hi</p>');
  fs.writeFileSync(path.join(dir, 'art.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  fs.writeFileSync(path.join(dir, 'fake.png'), TEXT_AS_PNG);
  fs.writeFileSync(path.join(dir, 'sub', 'b.jpg'), JPEG);
  fs.writeFileSync(path.join(dir, 'sub', 'deep', 'l2', 'l3', 'c.webp'), WEBP);
  fs.writeFileSync(path.join(dir, 'sub', 'deep', 'l2', 'l3', 'l4', 'too-deep.png'), PNG);
  const outside = path.join(s.fixtures, `${name}-outside`);
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.png'), PNG);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'the password is hunter2');
  fs.symlinkSync(path.join(outside, 'secret.png'), path.join(dir, 'link.png'));
  fs.symlinkSync(path.join(dir, 'a.png'), path.join(dir, 'inlink.png'));
  fs.symlinkSync(outside, path.join(dir, 'linkdir'));
  return dir;
}

/** The outside folder that makeFolder made for this name. */
function outsideOf(s, name = 'pics') {
  return path.join(s.fixtures, `${name}-outside`);
}

/** The picture route for a folder link of a doc, with a name in the query. */
function imageUrl(docId, fid, name) {
  return { p: `/api/docs/${docId}/folders/${fid}/image`, query: `name=${encodeURIComponent(name)}` };
}

/** Fetches one picture through the route. */
function image(s, docId, fid, name) {
  const { p, query } = imageUrl(docId, fid, name);
  return send(s, 'GET', p, {}, query);
}

/** The id of a folder link the reply of link() gives. */
const fidOf = (reply) => reply.body.id;

// ---- links, folders and the GET links ----

test('links: the GET gives the pictures and web links of the doc\'s own entries, newest first, no repeats', () => {
  const entries = [];
  const s = setup({ entries });
  const plans = newDoc(s, 'Plans');
  const ideas = newDoc(s, 'Ideas');
  entries.push(
    { id: 'e-1', ts: '2026-10-30T09:00:00.000Z', role: 'owner', text: 'see https://example.test/one and http://example.test/two.', docId: plans, images: [{ id: 'asset-111', type: 'image/png' }] },
    { id: 'e-2', ts: '2026-10-30T09:01:00.000Z', role: 'pm', text: 'Got it. Also https://example.test/three), (see https://example.test/one again', docId: plans, images: [{ id: 'asset-222', type: 'image/png' }, { id: 'asset-111', type: 'image/png' }] },
    { id: 'e-3', ts: '2026-10-30T09:02:00.000Z', role: 'owner', text: 'https://other.test/ is for ideas', docId: ideas, images: [{ id: 'asset-999', type: 'image/png' }] },
    { id: 'e-4', ts: '2026-10-30T09:03:00.000Z', role: 'owner', text: 'https://untagged.test/', images: [{ id: 'asset-888', type: 'image/png' }] },
    { id: 'e-5', ts: '2026-10-30T09:04:00.000Z', role: 'event', text: 'a digest, see https://event.test/', docId: plans },
  );
  const r = send(s, 'GET', `/api/docs/${plans}/links`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.images, [
    { id: 'asset-222', ts: '2026-10-30T09:01:00.000Z' },
    { id: 'asset-111', ts: '2026-10-30T09:01:00.000Z' },
  ], 'newest first, and asset-111 once, under its newest entry');
  assert.deepEqual(r.body.links, [
    { url: 'https://event.test/', ts: '2026-10-30T09:04:00.000Z' },
    { url: 'https://example.test/three', ts: '2026-10-30T09:01:00.000Z' },
    { url: 'https://example.test/one', ts: '2026-10-30T09:01:00.000Z' },
    { url: 'http://example.test/two', ts: '2026-10-30T09:00:00.000Z' },
  ], 'trailing punctuation is trimmed; the other doc and the untagged entry are left out');
  assert.deepEqual(r.body.folders, []);
  s.cleanup();
});

test('links: at most 100 web links, newest first', () => {
  const entries = [];
  const s = setup({ entries });
  const plans = newDoc(s, 'Plans');
  for (let i = 0; i < 120; i += 1) entries.push({ id: `e-${i}`, ts: 'x', role: 'owner', text: `https://example.test/${i}`, docId: plans });
  const { links } = send(s, 'GET', `/api/docs/${plans}/links`).body;
  assert.equal(links.length, 100);
  assert.equal(links[0].url, 'https://example.test/119');
  assert.equal(links[99].url, 'https://example.test/20');
  s.cleanup();
});

test('links: no entries (or no PM) gives empty lists; an unknown doc is a 404', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  assert.deepEqual(send(s, 'GET', `/api/docs/${plans}/links`).body, { images: [], links: [], folders: [] });
  const r = send(s, 'GET', '/api/docs/doc-000000000000/links');
  assert.equal(r.status, 404);
  s.cleanup();
});

test('folders: a folder links with 201, its label defaults to the folder name, and it shows in the links GET', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = makeFolder(s);
  const r = link(s, plans, dir);
  assert.equal(r.status, 201);
  assert.match(r.body.id, /^f-[0-9a-f]{8}$/);
  assert.equal(r.body.label, 'pics');
  assert.equal(r.body.path, fs.realpathSync(dir), 'the path is the realpath at link time');
  assert.deepEqual(send(s, 'GET', `/api/docs/${plans}/links`).body.folders, [r.body]);
  s.cleanup();
});

test('folders: the label is cleaned (line breaks and runs of spaces made one) and clipped to 80 characters', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = makeFolder(s);
  assert.equal(link(s, plans, dir, '  My\n  pictures \t here ').body.label, 'My pictures here');
  const other = makeFolder(s, 'other');
  const long = link(s, plans, other, 'x'.repeat(200));
  assert.equal(long.status, 201);
  assert.equal(long.body.label.length, 80);
  assert.equal(link(s, plans, dir, '   ').status, 200, 'a blank label is the folder name (the folder is already linked, so 200)');
  s.cleanup();
});

test('folders: a relative path, a file, the root, system folders, the data folder and a missing folder are 400s', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = makeFolder(s);
  const relative = link(s, plans, 'pics');
  assert.equal(relative.status, 400);
  assert.match(relative.body.error, /absolute/);
  const file = link(s, plans, path.join(dir, 'a.png'));
  assert.equal(file.status, 400);
  assert.match(file.body.error, /not a folder/);
  for (const bad of ['/', '/etc', '/proc', '/sys', '/dev', '/boot', '/usr', '/usr/share', '/bin', '/sbin', '/lib', '/lib64', '/var', '/var/lib', '/run', path.join(os.homedir(), '.ssh'), s.home]) {
    const r = link(s, plans, bad);
    assert.equal(r.status, 400, `${bad} is refused`);
  }
  assert.match(link(s, plans, '/').body.error, /root|cannot be linked/);
  assert.equal(link(s, plans, path.join(dir, 'does-not-exist')).status, 400);
  assert.equal(send(s, 'POST', `/api/docs/${plans}/folders`, { path: 'bad\0path' }).status, 400);
  assert.equal(send(s, 'POST', `/api/docs/${plans}/folders`, {}).status, 400, 'no path at all');
  assert.equal(send(s, 'POST', `/api/docs/${plans}/folders`, { path: dir, by: 'robot' }).status, 400, 'by must be owner or pm');
  s.cleanup();
});

test('folders: a symlink to a system folder is refused too (the real path is what counts)', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const trick = path.join(s.fixtures, 'trick-etc');
  fs.symlinkSync('/etc', trick);
  assert.equal(link(s, plans, trick).status, 400);
  s.cleanup();
});

test('folders: a folder linked again comes back as it was (200, same id), and a symlink to it is the same folder', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = makeFolder(s);
  const first = link(s, plans, dir);
  const again = link(s, plans, dir, 'Another name');
  assert.equal(again.status, 200);
  assert.equal(again.body.id, fidOf(first));
  const alias = path.join(s.fixtures, 'pics-alias');
  fs.symlinkSync(dir, alias);
  const viaLink = link(s, plans, alias);
  assert.equal(viaLink.status, 200);
  assert.equal(viaLink.body.id, fidOf(first));
  assert.equal(send(s, 'GET', `/api/docs/${plans}/links`).body.folders.length, 1);
  s.cleanup();
});

test('folders: the same folder can be linked to two docs, each with its own id', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const ideas = newDoc(s, 'Ideas');
  const dir = makeFolder(s);
  const a = link(s, plans, dir);
  const b = link(s, ideas, dir);
  assert.equal(b.status, 201);
  assert.notEqual(a.body.id, b.body.id);
  s.cleanup();
});

test('folders: linkedFolder gives a folder of the doc by its id, and null for another doc or an unknown id (folder blocks use it)', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const ideas = newDoc(s, 'Ideas');
  const r = link(s, plans, makeFolder(s), 'Sketches');
  assert.equal(s.dl.linkedFolder(plans, r.body.id).label, 'Sketches');
  assert.equal(s.dl.linkedFolder(ideas, r.body.id), null, 'another doc has no such folder');
  assert.equal(s.dl.linkedFolder(plans, 'f-00000000'), null, 'an unknown id is null, not an error');
  s.cleanup();
});

test('folder blocks: a block can name a folder the doc has linked (by its id), and the doc reads it by the folder\'s name', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const ideas = newDoc(s, 'Ideas');
  const fid = fidOf(link(s, plans, makeFolder(s), 'Sketches'));
  const block = { type: 'folderLink', attrs: { folderId: fid } };
  const put = send(s, 'POST', `/api/docs/${plans}/ops`, { ops: [{ op: 'put', node: block }], by: 'owner' });
  assert.equal(put.status, 200);
  const read = send(s, 'GET', `/api/docs/${plans}/pm/read`);
  assert.match(read.body.text, new RegExp(`folder: Sketches \\(${fid}\\)`));
  const other = send(s, 'POST', `/api/docs/${ideas}/ops`, { ops: [{ op: 'put', node: block }], by: 'owner' });
  assert.equal(other.status, 400, 'a folder of another doc is refused');
  assert.equal(other.body.error, 'that folder is not linked to this doc: link it first');
  s.cleanup();
});

test('folders: the PM may link too (by pm), with the same checks', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = makeFolder(s);
  const r = send(s, 'POST', `/api/docs/${plans}/folders`, { by: 'pm', path: dir, label: 'Shots' });
  assert.equal(r.status, 201);
  assert.equal(r.body.label, 'Shots');
  assert.equal(send(s, 'POST', `/api/docs/${plans}/folders`, { by: 'pm', path: '/etc' }).status, 400);
  s.cleanup();
});

test('folders: DELETE takes one link off and leaves the folder alone; a second delete is a 404', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = makeFolder(s);
  const keep = link(s, plans, dir, 'Keep');
  const drop = link(s, plans, makeFolder(s, 'more'), 'Drop');
  const gone = send(s, 'DELETE', `/api/docs/${plans}/folders/${fidOf(drop)}`);
  assert.deepEqual(gone, { status: 200, body: { ok: true } });
  assert.equal(send(s, 'DELETE', `/api/docs/${plans}/folders/${fidOf(drop)}`).status, 404);
  assert.deepEqual(send(s, 'GET', `/api/docs/${plans}/links`).body.folders, [keep.body]);
  assert.ok(fs.existsSync(path.join(dir, 'a.png')), 'the folder and its pictures are still there');
  s.cleanup();
});

test('folders: a folder id of another doc, or an unknown one, is a 404 for every folder route', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const ideas = newDoc(s, 'Ideas');
  const fid = fidOf(link(s, plans, makeFolder(s)));
  assert.equal(send(s, 'GET', `/api/docs/${ideas}/folders/${fid}/images`).status, 404);
  assert.equal(image(s, ideas, fid, 'a.png').status, 404);
  assert.equal(send(s, 'DELETE', `/api/docs/${ideas}/folders/${fid}`).status, 404);
  assert.equal(send(s, 'GET', `/api/docs/${plans}/folders/f-00000000/images`).status, 404);
  assert.equal(image(s, plans, 'f-00000000', 'a.png').status, 404);
  assert.equal(image(s, plans, fid, 'a.png').status, 200, 'and the right doc gets its picture');
  s.cleanup();
});

// ---- pictures: the listing and the fetch ----

test('images: the listing gives pictures (by extension) under the folder, to four folders down, and skips links out', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const fid = fidOf(link(s, plans, makeFolder(s)));
  const r = send(s, 'GET', `/api/docs/${plans}/folders/${fid}/images`);
  assert.equal(r.status, 200);
  const names = r.body.images.map((i) => i.name);
  assert.deepEqual(names, ['UP.PNG', 'a.png', 'fake.png', 'inlink.png', 'sub/b.jpg', 'sub/deep/l2/l3/c.webp']);
  assert.equal(r.body.images.find((i) => i.name === 'a.png').bytes, PNG.length);
  assert.ok(!names.includes('link.png'), 'a link to a file outside is not listed');
  assert.ok(!names.some((n) => n.startsWith('linkdir')), 'a link to a folder is never followed');
  assert.ok(!names.includes('sub/deep/l2/l3/l4/too-deep.png'), 'five folders down is too deep');
  assert.ok(!names.includes('notes.txt') && !names.includes('art.svg') && !names.includes('page.html'));
  s.cleanup();
});

test('images: the listing gives at most 500 pictures', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = path.join(s.fixtures, 'many');
  fs.mkdirSync(dir);
  for (let i = 0; i < 510; i += 1) fs.writeFileSync(path.join(dir, `p${String(i).padStart(3, '0')}.png`), PNG);
  const fid = fidOf(link(s, plans, dir));
  assert.equal(send(s, 'GET', `/api/docs/${plans}/folders/${fid}/images`).body.images.length, 500);
  s.cleanup();
});

test('image: a real PNG, JPEG, GIF and WebP come back as base64 with their type; an upper-case extension is fine', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = makeFolder(s);
  fs.writeFileSync(path.join(dir, 'anim.gif'), GIF);
  const fid = fidOf(link(s, plans, dir));
  const png = image(s, plans, fid, 'a.png');
  assert.equal(png.status, 200);
  assert.deepEqual(png.body, { type: 'image/png', data: PNG.toString('base64') });
  assert.deepEqual(image(s, plans, fid, 'sub/b.jpg').body, { type: 'image/jpeg', data: JPEG.toString('base64') });
  assert.deepEqual(image(s, plans, fid, 'sub/deep/l2/l3/c.webp').body, { type: 'image/webp', data: WEBP.toString('base64') });
  assert.deepEqual(image(s, plans, fid, 'anim.gif').body, { type: 'image/gif', data: GIF.toString('base64') });
  assert.equal(image(s, plans, fid, 'UP.PNG').status, 200);
  assert.equal(image(s, plans, fid, 'inlink.png').status, 200, 'a link that stays inside the folder is fine');
  s.cleanup();
});

test('image: names that climb out, or are absolute, or carry a NUL, are 400s (never normalised away)', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const fid = fidOf(link(s, plans, makeFolder(s)));
  assert.equal(image(s, plans, fid, '../pics-outside/secret.png').status, 400);
  assert.equal(image(s, plans, fid, 'sub/../../pics-outside/secret.png').status, 400);
  assert.equal(image(s, plans, fid, '/etc/passwd').status, 400);
  assert.equal(image(s, plans, fid, '..').status, 400);
  assert.equal(image(s, plans, fid, 'sub/..').status, 400);
  assert.equal(image(s, plans, fid, 'a\0.png').status, 400);
  assert.equal(image(s, plans, fid, '').status, 400);
  assert.equal(send(s, 'GET', `/api/docs/${plans}/folders/${fid}/image`, {}, '').status, 400, 'no name at all');
  // The encoded forms: the query is decoded once, so %2f becomes a slash and the .. segment is still there.
  const encoded = send(s, 'GET', `/api/docs/${plans}/folders/${fid}/image`, {}, 'name=..%2fpics-outside%2fsecret.png');
  assert.equal(encoded.status, 400);
  const encodedSlash = send(s, 'GET', `/api/docs/${plans}/folders/${fid}/image`, {}, 'name=..%252fsecret.png');
  assert.equal(encodedSlash.status, 404, 'a double-encoded name is a plain (missing) file name, not a path');
  s.cleanup();
});

test('image: a symlink that points outside the folder, or a folder link that does, is a 404', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  makeFolder(s);
  const fid = fidOf(link(s, plans, path.join(s.fixtures, 'pics')));
  assert.equal(image(s, plans, fid, 'link.png').status, 404);
  assert.equal(image(s, plans, fid, 'linkdir/secret.png').status, 404);
  s.cleanup();
});

test('image: a symlink made after the folder was linked, to a file outside, is refused when it is fetched', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = makeFolder(s);
  const fid = fidOf(link(s, plans, dir));
  fs.symlinkSync(path.join(outsideOf(s), 'secret.png'), path.join(dir, 'late.png'));
  assert.equal(image(s, plans, fid, 'late.png').status, 404, 'the link is checked again on every request');
  assert.ok(!send(s, 'GET', `/api/docs/${plans}/folders/${fid}/images`).body.images.some((i) => i.name === 'late.png'));
  s.cleanup();
});

test('image: a picture swapped for a link to outside after it was shown is refused on the next request', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = makeFolder(s);
  const fid = fidOf(link(s, plans, dir));
  fs.writeFileSync(path.join(dir, 'swap.png'), PNG);
  assert.equal(image(s, plans, fid, 'swap.png').status, 200);
  fs.rmSync(path.join(dir, 'swap.png'));
  fs.symlinkSync(path.join(outsideOf(s), 'secret.png'), path.join(dir, 'swap.png'));
  assert.equal(image(s, plans, fid, 'swap.png').status, 404);
  s.cleanup();
});

test('image: a folder that is gone (or swapped for a system folder) is a 404 for every picture route', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = makeFolder(s);
  const fid = fidOf(link(s, plans, dir));
  fs.renameSync(dir, `${dir}-moved`);
  assert.equal(image(s, plans, fid, 'a.png').status, 404);
  assert.equal(send(s, 'GET', `/api/docs/${plans}/folders/${fid}/images`).status, 404);
  fs.renameSync(`${dir}-moved`, dir);
  fs.rmSync(dir, { recursive: true });
  fs.symlinkSync('/etc', dir);
  assert.equal(image(s, plans, fid, 'hosts').status, 404, 'a folder now pointing at /etc is not read');
  s.cleanup();
});

test('image: a non-picture extension is 415 (txt, svg, html), and a picture name with text inside is 415', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const fid = fidOf(link(s, plans, makeFolder(s)));
  assert.equal(image(s, plans, fid, 'notes.txt').status, 415);
  assert.equal(image(s, plans, fid, 'art.svg').status, 415);
  assert.equal(image(s, plans, fid, 'page.html').status, 415);
  const text = image(s, plans, fid, 'fake.png');
  assert.equal(text.status, 415, 'a .png with text in it is not a picture');
  assert.match(text.body.error, /not a PNG, JPEG, GIF or WebP/);
  s.cleanup();
});

test('image: a picture over 10 MB is a 413', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = makeFolder(s);
  const big = Buffer.alloc(10 * 1024 * 1024 + 1);
  PNG.copy(big);
  fs.writeFileSync(path.join(dir, 'big.png'), big);
  const fid = fidOf(link(s, plans, dir));
  assert.equal(image(s, plans, fid, 'big.png').status, 413);
  s.cleanup();
});

test('image: a missing picture is a 404', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const fid = fidOf(link(s, plans, makeFolder(s)));
  assert.equal(image(s, plans, fid, 'nope.png').status, 404);
  assert.equal(image(s, plans, fid, 'a.png/x.png').status, 404, 'a file is not a folder to look in');
  s.cleanup();
});

// ---- videos and animated pictures in a linked folder ----

const MB_ = 1024 * 1024;
/** An MP4 file of `bytes` bytes: an ftyp box with 'ftyp' at byte 4, then zeros. */
const mp4 = (bytes) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom', 'latin1'), Buffer.alloc(12), Buffer.alloc(bytes - 24)]);
/** A WebM file of `bytes` bytes: the EBML header, then zeros. */
const webm = (bytes) => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(bytes - 4)]);
/** A GIF file of 4 x 3 with `frames` images, padded with zeros after the trailer to `bytes`. */
const gifOf = (frames, bytes) => {
  const frame = Buffer.from([0x2c, 0, 0, 0, 0, 4, 0, 3, 0, 0x00, 0x02, 0x01, 0x00, 0x00]);
  const body = Buffer.concat([Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 4, 0, 3, 0, 0, 0, 0]), ...Array(frames).fill(frame), Buffer.from([0x3b])]);
  return Buffer.concat([body, Buffer.alloc(Math.max(0, bytes - body.length))]);
};

test('videos: the listing gives an MP4 and a WebM as videos, and the pictures as images, each with its kind', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = makeFolder(s);
  fs.writeFileSync(path.join(dir, 'clip.mp4'), mp4(3000));
  fs.writeFileSync(path.join(dir, 'sub', 'talk.webm'), webm(2000));
  const fid = fidOf(link(s, plans, dir));
  const list = send(s, 'GET', `/api/docs/${plans}/folders/${fid}/images`).body.images;
  assert.deepEqual(list.find((i) => i.name === 'clip.mp4'), { name: 'clip.mp4', bytes: 3000, kind: 'video' });
  assert.deepEqual(list.find((i) => i.name === 'sub/talk.webm'), { name: 'sub/talk.webm', bytes: 2000, kind: 'video' });
  assert.equal(list.find((i) => i.name === 'a.png').kind, 'image');
  assert.ok(!list.some((i) => i.name === 'notes.txt'), 'other files are still not listed');
  s.cleanup();
});

test('videos: the raw route streams an MP4 or WebM from a linked folder with Range; a link out, a name that climbs, and a text file named .mp4 are refused', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = makeFolder(s);
  fs.writeFileSync(path.join(dir, 'clip.mp4'), mp4(1000));
  fs.writeFileSync(path.join(dir, 'sub', 'talk.webm'), webm(500));
  fs.writeFileSync(path.join(dir, 'fake.mp4'), TEXT_AS_PNG);
  fs.symlinkSync(path.join(outsideOf(s), 'secret.png'), path.join(dir, 'out.mp4'));
  const fid = fidOf(link(s, plans, dir));
  // The raw route's answer, or the status and message of the refusal.
  const raw = (name, range, doc = plans, folder = fid) => {
    try {
      return s.dl.raw(doc, folder, name, range);
    } catch (e) {
      return { status: e.status, message: e.message };
    }
  };
  const whole = raw('clip.mp4');
  assert.equal(whole.status, 200);
  assert.equal(whole.headers['Content-Type'], 'video/mp4');
  assert.equal(whole.headers['Content-Length'], 1000);
  assert.equal(whole.path, fs.realpathSync(path.join(dir, 'clip.mp4')));
  assert.deepEqual([raw('clip.mp4', 'bytes=2-').status, raw('clip.mp4', 'bytes=2-').start], [206, 2]);
  assert.equal(raw('clip.mp4', 'bytes=-3').start, 997);
  assert.equal(raw('clip.mp4', 'bytes=1000-').status, 416);
  assert.equal(raw('sub/talk.webm', undefined).headers['Content-Type'], 'video/webm');
  assert.equal(raw('a.png', 'bytes=0-7').headers['Content-Type'], 'image/png', 'a picture streams too');
  assert.equal(raw('out.mp4', undefined).status, 404, 'a link to outside is not followed');
  assert.equal(raw('../pics-outside/secret.png', undefined).status, 400);
  assert.equal(raw('fake.mp4', undefined).status, 415, 'text with an .mp4 name is not a video');
  assert.equal(raw('notes.txt', undefined).status, 415);
  assert.equal(raw('missing.mp4', undefined).status, 404);
  assert.equal(raw('clip.mp4', undefined, plans, 'f-00000000').status, 404, 'no such folder in this doc');
  assert.equal(raw('clip.mp4', undefined, 'doc-000000000000').status, 404, 'no such doc');
  s.cleanup();
});

test('videos: an MP4 over 50 MB is a 413 on the raw route, and a video is a 415 on the picture route', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = makeFolder(s);
  fs.writeFileSync(path.join(dir, 'long.mp4'), mp4(50 * MB_ + 1));
  fs.writeFileSync(path.join(dir, 'fifty.mp4'), mp4(50 * MB_));
  const fid = fidOf(link(s, plans, dir));
  const tooBig = (() => {
    try {
      return s.dl.raw(plans, fid, 'long.mp4', undefined);
    } catch (e) {
      return e;
    }
  })();
  assert.equal(tooBig.status, 413);
  assert.equal(s.dl.raw(plans, fid, 'fifty.mp4', undefined).headers['Content-Length'], 50 * MB_, 'exactly 50 MB is streamed');
  assert.equal(image(s, plans, fid, 'fifty.mp4').status, 415, 'the picture route does not send videos');
  s.cleanup();
});

test('animated: an animated GIF up to 20 MB is shown; a still GIF over 10 MB is a 413, and an animated one over 20 MB too', () => {
  const s = setup();
  const plans = newDoc(s, 'Plans');
  const dir = makeFolder(s);
  fs.writeFileSync(path.join(dir, 'moving.gif'), gifOf(2, 15 * MB_));
  fs.writeFileSync(path.join(dir, 'still.gif'), gifOf(1, 15 * MB_));
  fs.writeFileSync(path.join(dir, 'long.gif'), gifOf(2, 21 * MB_));
  const fid = fidOf(link(s, plans, dir));
  const moving = image(s, plans, fid, 'moving.gif');
  assert.equal(moving.status, 200);
  assert.equal(moving.body.type, 'image/gif');
  assert.equal(moving.body.data.length, Math.ceil(15 * MB_ / 3) * 4);
  assert.equal(image(s, plans, fid, 'still.gif').status, 413, 'a still picture keeps the 10 MB cap');
  assert.equal(image(s, plans, fid, 'long.gif').status, 413, 'and an animated one the 20 MB cap');
  assert.equal(image(s, plans, fid, 'long.gif').body.error, 'the picture is larger than 20 MB');
  s.cleanup();
});

// ---- one run of the real server: the token, the 201 and the picture route over HTTP ----

/** A port that is free right now. */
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

test('the real server: the folder routes sit under the token; a new link is 201 over HTTP; pictures and links come back', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-doclinks-http-'));
  const runDir = `/run/anvil-test-${crypto.randomUUID().slice(0, 8)}`;
  fs.mkdirSync(runDir, { recursive: true, mode: 0o755 });
  const sock = path.join(runDir, 'tmux.sock');
  const claudeProjects = path.join(root, 'claude-projects');
  fs.mkdirSync(claudeProjects, { recursive: true });
  const wrappitList = path.join(root, 'wrappit-projects.json');
  fs.writeFileSync(wrappitList, '[]');
  const home = path.join(root, 'home');
  // A stub wrappit first on the PATH, so no export from this server reaches the real one.
  const stubBin = path.join(root, 'bin');
  fs.mkdirSync(stubBin);
  fs.symlinkSync(path.join(__dirname, 'fake', 'wrappit-stub.js'), path.join(stubBin, 'wrappit'));
  const port = await freePort();
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ANVIL_') && k !== 'TMUX')),
    PATH: `${stubBin}:${process.env.PATH}`,
    ANVIL_HOME: home,
    ANVIL_PORT: String(port),
    ANVIL_TOKEN: TOKEN,
    ANVIL_TMUX_SOCKET: sock,
    ANVIL_CLAUDE_BIN: path.join(__dirname, 'fake-claude.js'),
    ANVIL_WRAPPIT_PROJECTS: wrappitList,
    ANVIL_VOICE: 'off',
    ANVIL_USAGE: 'off',
    ANVIL_DOCS_SEED: 'off',
    ANVIL_MODELS: path.join(root, 'no-models'),
    ANVIL_CLAUDE_PROJECTS: claudeProjects,
  };
  // The PM's transcript is read for a doc's pictures, so the test writes one entry tagged with the doc after it is made.
  const { start } = require('../server/index.js');
  const handle = await start({ env, log: () => {} });
  t.after(async () => {
    await handle.close();
    spawnSync('tmux', ['-S', sock, 'kill-server'], { stdio: 'ignore' });
    fs.rmSync(runDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
  const fixtures = path.join(root, 'fixtures');
  fs.mkdirSync(fixtures);
  const dir = makeFolder({ fixtures });

  // No token: refused on every folder route, so nothing can be linked or read from outside.
  assert.equal((await fetch(`${base}/api/docs/doc-000000000000/links`)).status, 401);
  assert.equal((await fetch(`${base}/api/docs/doc-000000000000/folders`, { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await fetch(`${base}/api/docs/doc-000000000000/folders/f-00000000/image?name=a.png`)).status, 401);

  const made = await (await fetch(`${base}/api/docs`, { method: 'POST', headers: auth, body: JSON.stringify({ title: 'Plans' }) })).json();
  const docId = made.id;
  const created = await fetch(`${base}/api/docs/${docId}/folders`, { method: 'POST', headers: auth, body: JSON.stringify({ path: dir }) });
  assert.equal(created.status, 201);
  const folder = await created.json();
  assert.equal(folder.label, 'pics');
  const again = await fetch(`${base}/api/docs/${docId}/folders`, { method: 'POST', headers: auth, body: JSON.stringify({ path: dir }) });
  assert.equal(again.status, 200, 'the same folder again is the existing link');
  assert.equal((await again.json()).id, folder.id);
  const refused = await fetch(`${base}/api/docs/${docId}/folders`, { method: 'POST', headers: auth, body: JSON.stringify({ path: 'relative' }) });
  assert.equal(refused.status, 400);

  const pic = await (await fetch(`${base}/api/docs/${docId}/folders/${folder.id}/image?name=a.png`, { headers: auth })).json();
  assert.deepEqual(pic, { type: 'image/png', data: PNG.toString('base64') });
  const trick = await fetch(`${base}/api/docs/${docId}/folders/${folder.id}/image?name=${encodeURIComponent('../../etc/passwd')}`, { headers: auth });
  assert.equal(trick.status, 400);
  const absolute = await fetch(`${base}/api/docs/${docId}/folders/${folder.id}/image?name=${encodeURIComponent('/etc/passwd')}`, { headers: auth });
  assert.equal(absolute.status, 400);

  // The PM's transcript (the real pm reads its file): one entry tagged with the doc, with a picture and a link.
  fs.mkdirSync(path.join(home, 'pm'), { recursive: true });
  fs.appendFileSync(path.join(home, 'pm', 'transcript.jsonl'), `${JSON.stringify({
    id: 'e-real01', ts: '2026-10-31T10:00:00.000Z', role: 'owner', text: 'look at https://example.test/ref.', docId, images: [{ id: 'asset-abcdef123456', type: 'image/png' }],
  })}\n`);
  const links = await (await fetch(`${base}/api/docs/${docId}/links`, { headers: auth })).json();
  assert.deepEqual(links.images, [{ id: 'asset-abcdef123456', ts: '2026-10-31T10:00:00.000Z' }]);
  assert.deepEqual(links.links, [{ url: 'https://example.test/ref', ts: '2026-10-31T10:00:00.000Z' }]);
  assert.deepEqual(links.folders, [folder]);

  const removed = await fetch(`${base}/api/docs/${docId}/folders/${folder.id}`, { method: 'DELETE', headers: auth });
  assert.deepEqual(await removed.json(), { ok: true });
});
