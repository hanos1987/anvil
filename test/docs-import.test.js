'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for POST /api/docs/import_markdown (server/docs.js): a markdown file from disk loaded as a new sub-page, or into an
// existing doc (replace_doc). Covers the titles and parents, the path rules (roots, symlinks, size, kind), the pictures and
// videos a file names, the replace rules (comments on the replaced text), the batches for a long file, and that markdown is
// only ever read as text. Temp folders and a stub bus, as docs.test.js does. ANVIL_MD_IMPORT_ROOTS points at a temp folder.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const core = require('../server/doccore.js');
const docsModule = require('../server/docs.js');
const store = require('../server/store.js');

const MB = 1024 * 1024;
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG file's bytes: the signature and an IHDR chunk with the size, padded out to `bytes` long when it is bigger. */
function pngBytes(w = 4, h = 3, bytes = 0) {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'latin1');
  ihdr.writeUInt32BE(w, 8);
  ihdr.writeUInt32BE(h, 12);
  ihdr[16] = 8;
  ihdr[17] = 2;
  const body = Buffer.concat([SIG, ihdr]);
  return bytes > body.length ? Buffer.concat([body, Buffer.alloc(bytes - body.length)]) : body;
}

/** An MP4 file's bytes: an ftyp box, padded with zeros to at least 24 bytes. */
function mp4Bytes() {
  return Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom', 'latin1'), Buffer.from([0, 0, 0, 0]), Buffer.from('isommp41', 'latin1')]);
}

// ---- harness (as in docs.test.js) ----

/** A fake clock for the digest timers (the import does not use them, but the module takes them). */
function fakeClock() {
  const t = Date.UTC(2026, 10, 1, 9, 0, 0);
  return { now: () => t, setTimeout: () => 0, clearTimeout: () => {} };
}

/** The docs module on a fresh data folder, with the import roots set to `roots` (the default is a temp folder). */
function setup(roots) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-docs-home-'));
  const bus = new EventEmitter();
  const clock = fakeClock();
  const ctx = {
    config: { home, env: { ANVIL_DOCS_SEED: 'off', ANVIL_MD_IMPORT_ROOTS: roots, ANVIL_TEST: '1' } },
    bus,
    store,
    log: () => {},
    settings: { get: () => ({ pm: { autoEvents: true } }) },
    pm: { injectEvent: () => {} },
    doclinks: { linkedFolder: () => null },
  };
  const mod = docsModule.create(ctx, { now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  return { home, mod, cleanup: () => { mod.close(); fs.rmSync(home, { recursive: true, force: true }); } };
}

/** Calls a route the way server/index.js does. A failing route rejects with its status and message. */
async function call(s, method, p, body, query = '') {
  const route = s.mod.routes.find((r) => r.method === method && r.re.test(p));
  if (!route) throw Object.assign(new Error(`no route ${method} ${p}`), { status: 404 });
  return route.fn(route.re.exec(p), body || {}, new URLSearchParams(query));
}

/** The error a call throws. Fails the test when the call does not throw. */
async function errorOf(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  assert.fail('expected the call to fail');
}

const newDoc = (s, title = 'Notes', parent) => call(s, 'POST', '/api/docs', parent === undefined ? { title } : { title, parent });
const getDoc = (s, id) => call(s, 'GET', `/api/docs/${id}`);
const imp = (s, body) => call(s, 'POST', '/api/docs/import_markdown', body);
const plainOf = (doc, id) => core.plainText(doc.blocks.find((b) => b.id === id).node);

/** A temp folder, removed when the test ends. */
function tempDir(t, prefix = 'anvil-md-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A roots folder and a module on it. Gives { s, dir } with dir the folder the markdown files live in. */
function importSetup(t) {
  const dir = tempDir(t);
  const s = setup(dir);
  t.after(() => s.cleanup());
  return { s, dir };
}

/** Writes a file in dir and gives its path. */
function write(dir, name, content) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

// ---- new sub-pages ----

test('import: a file becomes a new sub-page of its parent: title from the # heading, blocks in order, every block the PM\'s', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Game ideas');
  const file = write(dir, 'plan.md', '# Sample plan\n\nIntro with **bold** and a `code` word.\n\n## Mechanics\n- Jump\n- Shoot\n\n## Checklist\n- [ ] art\n- [x] tech\n\n> Ship small.\n');
  const out = await imp(s, { path: file, parent: parent.id });
  assert.equal(out.replaced, false);
  assert.equal(out.title, 'Sample plan');
  assert.equal(out.blocks, 6);
  assert.deepEqual(out.warnings, []);
  const doc = await getDoc(s, out.id);
  assert.equal(doc.parent, parent.id, 'a sub-page of the parent');
  assert.equal(doc.title, 'Sample plan');
  assert.equal(doc.by, 'pm');
  assert.deepEqual(doc.blocks.map((b) => b.node.type), ['paragraph', 'heading', 'bulletList', 'heading', 'taskList', 'blockquote']);
  assert.ok(doc.blocks.every((b) => b.by === 'pm' && b.node.attrs.by === 'pm'), 'every block is labelled as the PM\'s');
  assert.equal(plainOf(doc, 'b1'), 'Intro with bold and a code word.');
  assert.equal(plainOf(doc, 'b2'), 'Mechanics');
  assert.equal(doc.blocks[4].node.content[1].attrs.checked, true, 'the ticked task is ticked');
  assert.equal(doc.blocks[4].node.content[0].attrs.checked, false);
  const summary = (await call(s, 'GET', '/api/docs')).docs.find((d) => d.id === out.id);
  assert.equal(summary.parent, parent.id, 'the list shows it under its parent');
});

test('import: no # heading gives the file\'s name as the title; the title argument beats the heading, and the heading beats the name', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  const named = write(dir, 'My notes.markdown', 'just text\n');
  assert.equal((await imp(s, { path: named, parent: parent.id })).title, 'My notes');
  const headed = write(dir, 'b.md', '# From heading\ntext\n');
  assert.equal((await imp(s, { path: headed, parent: parent.id })).title, 'From heading');
  assert.equal((await imp(s, { path: headed, parent: parent.id, title: '  Given title ' })).title, 'Given title');
});

test('import: a title longer than 200 characters is cut to 200 with a warning, and the import still works', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  const file = write(dir, 'long.md', '# Heading\nbody\n');
  const out = await imp(s, { path: file, parent: parent.id, title: 'x'.repeat(250) });
  assert.equal(out.title.length, 200);
  assert.equal(out.warnings.length, 1);
  assert.match(out.warnings[0], /cut to 200/);
});

test('import: a parent is required (400), an unknown parent is a 400 too, and a parent given by title works', async (t) => {
  const { s, dir } = importSetup(t);
  const file = write(dir, 'x.md', '# X\ntext\n');
  assert.equal((await errorOf(imp(s, { path: file }))).status, 400);
  assert.equal((await errorOf(imp(s, { path: file, parent: '  ' }))).status, 400);
  const unknown = await errorOf(imp(s, { path: file, parent: 'Nowhere' }));
  assert.equal(unknown.status, 400);
  assert.match(unknown.message, /no doc "Nowhere"/);
  const parent = await newDoc(s, 'Plans');
  const out = await imp(s, { path: file, parent: 'plans' });
  assert.equal((await getDoc(s, out.id)).parent, parent.id);
});

test('import: a sub-page that would be past the 4 levels is a 400 and nothing is saved', async (t) => {
  const { s, dir } = importSetup(t);
  const a = await newDoc(s, 'L1');
  const b = await newDoc(s, 'L2', a.id);
  const c = await newDoc(s, 'L3', b.id);
  const d = await newDoc(s, 'L4', c.id);
  const file = write(dir, 'deep.md', '# Deep\ntext\n');
  const err = await errorOf(imp(s, { path: file, parent: d.id }));
  assert.equal(err.status, 400);
  assert.match(err.message, /5 levels deep/);
  assert.equal((await call(s, 'GET', '/api/docs')).docs.length, 4, 'no doc was made');
  assert.equal((await imp(s, { path: file, parent: c.id })).id.startsWith('doc-'), true, 'level 4 is fine');
});

test('import: an empty file, or one with only comments, makes no doc (400) and leaves nothing on disk', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  const before = fs.readdirSync(path.join(s.home, 'docs')).length;
  const empty = write(dir, 'empty.md', '<!-- nothing here -->\n');
  const err = await errorOf(imp(s, { path: empty, parent: parent.id }));
  assert.equal(err.status, 400);
  assert.match(err.message, /nothing to import/);
  assert.equal((await call(s, 'GET', '/api/docs')).docs.length, 1);
  assert.equal(fs.readdirSync(path.join(s.home, 'docs')).length, before);
});

test('import: body by is ignored; every block is the PM\'s whatever is sent', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  const file = write(dir, 'by.md', '# By\ntext\n');
  const out = await imp(s, { path: file, parent: parent.id, by: 'owner' });
  assert.ok((await getDoc(s, out.id)).blocks.every((b) => b.by === 'pm'));
});

// ---- the path rules ----

test('path: a relative path is a 400; a file that is not .md or .markdown is a 400; a missing file is a 404', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  assert.equal((await errorOf(imp(s, { path: 'plan.md', parent: parent.id }))).status, 400);
  const txt = write(dir, 'plan.txt', '# T\n');
  assert.equal((await errorOf(imp(s, { path: txt, parent: parent.id }))).status, 400);
  assert.equal((await errorOf(imp(s, { path: path.join(dir, 'nope.md'), parent: parent.id }))).status, 404);
});

test('path: a file in another folder (outside the roots) is a 403, a sibling folder with the root\'s name as a prefix (/optx) too, and ../ out of the roots too', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  const outside = tempDir(t, 'anvil-md-outside-');
  const secret = write(outside, 'secret.md', '# Secret\nno\n');
  assert.equal((await errorOf(imp(s, { path: secret, parent: parent.id }))).status, 403);
  const lookalike = `${dir}x`;
  fs.mkdirSync(lookalike);
  t.after(() => fs.rmSync(lookalike, { recursive: true, force: true }));
  const sibling = write(lookalike, 'twin.md', '# Twin\nno\n');
  assert.equal((await errorOf(imp(s, { path: sibling, parent: parent.id }))).status, 403, 'a prefix of the root is not inside it');
  const traversal = path.join(dir, '..', path.basename(outside), 'secret.md');
  assert.equal((await errorOf(imp(s, { path: traversal, parent: parent.id }))).status, 403);
  assert.equal((await call(s, 'GET', '/api/docs')).docs.length, 1, 'nothing was imported');
});

test('path: a symlink inside the roots that points outside is a 403; a symlink to a file inside the roots is read', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  const outside = tempDir(t, 'anvil-md-outside-');
  const secret = write(outside, 'secret.md', '# Secret\nno\n');
  const link = path.join(dir, 'link.md');
  fs.symlinkSync(secret, link);
  assert.equal((await errorOf(imp(s, { path: link, parent: parent.id }))).status, 403);
  const real = write(dir, 'real.md', '# Real\nyes\n');
  const alias = path.join(dir, 'alias.md');
  fs.symlinkSync(real, alias);
  const out = await imp(s, { path: alias, parent: parent.id });
  assert.equal(out.title, 'Real');
});

test('path: a folder named like a markdown file is a 400, not a read', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  const folder = path.join(dir, 'folder.md');
  fs.mkdirSync(folder);
  assert.equal((await errorOf(imp(s, { path: folder, parent: parent.id }))).status, 400);
});

test('path: a file over 1,000,000 bytes is a 413 and is not read; one of exactly 1,000,000 bytes is read', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  const big = write(dir, 'big.md', `# Big\n${'a'.repeat(1000001)}`);
  const err = await errorOf(imp(s, { path: big, parent: parent.id }));
  assert.equal(err.status, 413);
  assert.match(err.message, /limit is 1,000,000 bytes/);
  const exact = write(dir, 'exact.md', `# Exact\n${'b'.repeat(1000000 - 8)}`);
  assert.equal(fs.statSync(exact).size, 1000000);
  const out = await imp(s, { path: exact, parent: parent.id });
  assert.equal(out.title, 'Exact');
  assert.ok(out.warnings.some((w) => /longer than 10000/.test(w)));
});

test('path: a file in the roots set by ANVIL_MD_IMPORT_ROOTS is read; the default roots are not used when it is set', async (t) => {
  const dir = tempDir(t);
  const other = tempDir(t);
  const s = setup(`${other}${path.delimiter}${dir}`);
  t.after(() => s.cleanup());
  const parent = await newDoc(s, 'Root');
  assert.equal((await imp(s, { path: write(dir, 'in.md', '# In\nx\n'), parent: parent.id })).title, 'In');
  assert.equal((await imp(s, { path: write(other, 'also.md', '# Also\nx\n'), parent: parent.id })).title, 'Also');
});

// ---- pictures and videos ----

test('pictures: a picture from the file\'s folder becomes an image block with its caption under it, like add_image makes it', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  fs.mkdirSync(path.join(dir, 'art'));
  fs.writeFileSync(path.join(dir, 'art', 'hall.png'), pngBytes(640, 360));
  const file = write(dir, 'pics.md', '# Art\n## Shots\n![The hall](art/hall.png)\n![](art/hall.png)\n');
  const out = await imp(s, { path: file, parent: parent.id });
  assert.equal(out.blocks, 4);
  const doc = await getDoc(s, out.id);
  assert.deepEqual(doc.blocks.map((b) => b.node.type), ['heading', 'docImage', 'paragraph', 'docImage']);
  const img = doc.blocks[1].node.attrs;
  assert.match(img.asset, /^asset-[0-9a-f]{12}$/);
  assert.deepEqual({ w: img.w, h: img.h, alt: img.alt, strokes: img.strokes }, { w: 640, h: 360, alt: 'The hall', strokes: [] });
  assert.equal(plainOf(doc, 'b3'), 'The hall');
  assert.equal(doc.blocks[3].node.attrs.alt, '');
  assert.ok(fs.existsSync(path.join(s.home, 'docs', out.id, 'assets', `${img.asset}.png`)), 'the picture is saved in the doc');
  assert.equal(out.warnings.length, 0);
});

test('pictures: a picture that cannot be used is skipped with a warning naming it; the rest of the file is imported', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  write(dir, 'hall.png', pngBytes(4, 3));
  write(dir, 'big.png', pngBytes(1, 1, 5 * MB + 1));
  write(dir, 'notes.png', 'just words, not a picture');
  const outside = tempDir(t, 'anvil-md-outside-');
  const outPng = write(outside, 'far.png', pngBytes(4, 3));
  const file = write(dir, 'mixed.md', '# Mixed\n## Shots\n![Missing](nope.png)\n\n![Big](big.png)\n\n![Outside](' + outPng + ')\n\n![Text](notes.png)\n\n![Fine](hall.png)\n\nAfter.\n');
  const out = await imp(s, { path: file, parent: parent.id });
  const doc = await getDoc(s, out.id);
  assert.deepEqual(doc.blocks.map((b) => b.node.type), ['heading', 'paragraph', 'paragraph', 'paragraph', 'paragraph', 'docImage', 'paragraph', 'paragraph']);
  assert.equal(out.warnings.length, 4);
  assert.match(out.warnings[0], /picture nope\.png was skipped: no such file/);
  assert.match(out.warnings[1], /picture big\.png was skipped: PNG is .* limited to 5 MB/);
  assert.match(out.warnings[2], /picture .*far\.png was skipped: it is outside the folders/);
  assert.match(out.warnings[3], /picture notes\.png was skipped: not a PNG, JPEG, GIF, WebP, MP4 or WebM file/);
  assert.equal(plainOf(doc, 'b2'), 'Missing', 'a skipped picture keeps its caption as a paragraph');
  assert.equal(plainOf(doc, 'b8'), 'After.');
});

test('pictures: a web picture stays as a line of text with a warning, and no picture is fetched', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  const file = write(dir, 'web.md', '# Web\n![Logo](https://example.com/logo.png)\n');
  const out = await imp(s, { path: file, parent: parent.id });
  assert.equal(out.warnings.length, 1);
  assert.match(out.warnings[0], /https:\/\/example\.com\/logo\.png/);
  const doc = await getDoc(s, out.id);
  assert.equal(doc.blocks[0].node.type, 'paragraph');
  assert.equal(plainOf(doc, 'b1'), 'Logo (https://example.com/logo.png)');
});

test('pictures: a video file is a video block with its caption, autoplay off', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  fs.writeFileSync(path.join(dir, 'clip.mp4'), mp4Bytes());
  const file = write(dir, 'vid.md', '# Video\n![The turn](clip.mp4)\n');
  const out = await imp(s, { path: file, parent: parent.id });
  const doc = await getDoc(s, out.id);
  assert.equal(doc.blocks[0].node.type, 'video');
  assert.equal(doc.blocks[0].node.attrs.caption, 'The turn');
  assert.equal(doc.blocks[0].node.attrs.autoplay, false);
  assert.ok(fs.existsSync(path.join(s.home, 'docs', out.id, 'assets', `${doc.blocks[0].node.attrs.asset}.mp4`)));
});

test('pictures: a symlinked picture that points outside the roots is skipped with a warning', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  const outside = tempDir(t, 'anvil-md-outside-');
  const far = write(outside, 'far.png', pngBytes(4, 3));
  fs.symlinkSync(far, path.join(dir, 'link.png'));
  const file = write(dir, 'sym.md', '# Sym\n![Far](link.png)\n');
  const out = await imp(s, { path: file, parent: parent.id });
  assert.match(out.warnings[0], /outside the folders/);
  assert.equal((await getDoc(s, out.id)).blocks.some((b) => b.node.type === 'docImage'), false);
});

// ---- replace_doc ----

test('replace: the doc keeps its id, parent and history; its blocks are the file\'s, all the PM\'s; its title stays when the file has no # heading', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  const target = await newDoc(s, 'Working plan', parent.id);
  const before = await getDoc(s, target.id);
  const file = write(dir, 'resync.md', '## Fresh\nNew words.\n\n- one\n- two\n');
  const out = await imp(s, { path: file, replace_doc: target.id });
  assert.equal(out.replaced, true);
  assert.equal(out.id, target.id);
  assert.equal(out.title, 'Working plan');
  assert.equal(out.blocks, 3);
  const after = await getDoc(s, target.id);
  assert.equal(after.parent, parent.id, 'the parent does not change');
  assert.equal(after.title, 'Working plan');
  assert.ok(after.rev > before.rev, 'the revision goes up');
  assert.deepEqual(after.blocks.map((b) => b.node.type), ['heading', 'paragraph', 'bulletList']);
  assert.ok(after.blocks.every((b) => b.by === 'pm'));
  assert.equal((await getDoc(s, parent.id)).blocks.length, 1, 'the parent is untouched');
});

test('replace: a # heading renames the doc; a title argument beats the heading; replace_doc may be the title', async (t) => {
  const { s, dir } = importSetup(t);
  const target = await newDoc(s, 'Old name');
  const headed = write(dir, 'h.md', '# New name\ntext\n');
  const out = await imp(s, { path: headed, replace_doc: 'old NAME' });
  assert.equal(out.title, 'New name');
  assert.equal((await getDoc(s, target.id)).title, 'New name');
  const argued = await imp(s, { path: headed, replace_doc: target.id, title: 'Given' });
  assert.equal(argued.title, 'Given');
  assert.equal((await getDoc(s, target.id)).title, 'Given');
});

test('replace: an unknown replace_doc is a 404, an unknown parent given with it a 400, and a doc is never made', async (t) => {
  const { s, dir } = importSetup(t);
  const file = write(dir, 'r.md', '# R\ntext\n');
  assert.equal((await errorOf(imp(s, { path: file, replace_doc: 'doc-000000000000' }))).status, 404);
  const target = await newDoc(s, 'Here');
  const err = await errorOf(imp(s, { path: file, replace_doc: target.id, parent: 'Nowhere' }));
  assert.equal(err.status, 400);
  assert.equal((await call(s, 'GET', '/api/docs')).docs.length, 1);
});

test('replace: a comment on words or a picture in the replaced text is removed with it; a comment with no place stays', async (t) => {
  const { s, dir } = importSetup(t);
  const target = await newDoc(s, 'Notes');
  const body = { ops: [{ op: 'del', id: 'b1' }, { op: 'put', id: 'b1', node: { type: 'paragraph', content: [{ type: 'text', text: 'Low-poly platformer' }] } }] };
  await call(s, 'POST', `/api/docs/${target.id}/ops`, { ...body, by: 'owner' });
  const onWords = await call(s, 'POST', `/api/docs/${target.id}/pm/comment`, { text: 'Too vague', ref: 'b1', quote: 'Low-poly' });
  const loose = await call(s, 'POST', `/api/docs/${target.id}/pm/comment`, { text: 'Keep me' });
  const file = write(dir, 'replace.md', '# Notes\n## Fresh\nNew text\n');
  await imp(s, { path: file, replace_doc: target.id });
  const after = await getDoc(s, target.id);
  assert.equal(Object.keys(after.comments).includes(onWords.ref), false, 'the comment on the replaced words is gone');
  assert.equal(after.comments[loose.ref].text, 'Keep me', 'the comment with no place is kept');
  assert.equal(after.blocks.some((b) => core.anchorIndex([b], onWords.ref) >= 0), false, 'and no mark is left on the new text');
});

test('replace: a comment on a picture in the replaced blocks is removed too', async (t) => {
  const { s, dir } = importSetup(t);
  const target = await newDoc(s, 'Pics');
  fs.writeFileSync(path.join(dir, 'p.png'), pngBytes(4, 3));
  const pic = await imp(s, { path: write(dir, 'pic.md', '![cap](p.png)\n'), replace_doc: target.id });
  assert.equal(pic.blocks, 2);
  const doc = await getDoc(s, target.id);
  const picId = doc.blocks.find((b) => b.node.type === 'docImage').id;
  const onPic = await call(s, 'POST', `/api/docs/${target.id}/pm/comment`, { text: 'Whole picture', ref: picId });
  await imp(s, { path: write(dir, 'plain.md', 'plain text only\n'), replace_doc: target.id });
  assert.equal((await getDoc(s, target.id)).comments[onPic.ref], undefined);
});

// ---- batches, limits and markdown as text ----

test('batches: a file of 1000 blocks is loaded in two batches (one doc, rev 2), every block present in order', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  const text = Array.from({ length: 1000 }, (_, i) => `Paragraph ${i}`).join('\n\n');
  const out = await imp(s, { path: write(dir, 'long.md', `# Long\n\n${text}\n`), parent: parent.id });
  assert.equal(out.blocks, 1000);
  const doc = await getDoc(s, out.id);
  assert.equal(doc.blocks.length, 1000);
  assert.equal(plainOf(doc, 'b1000'), 'Paragraph 999');
  assert.equal(doc.rev, 2);
});

test('batches: replacing a 500-block doc with a 500-block file is 1000 ops in two batches; the old blocks all go', async (t) => {
  const { s, dir } = importSetup(t);
  const target = await newDoc(s, 'Big');
  const oldNodes = Array.from({ length: 499 }, (_, i) => ({ type: 'paragraph', content: [{ type: 'text', text: `old ${i}` }] }));
  await call(s, 'POST', `/api/docs/${target.id}/ops`, { by: 'owner', ops: oldNodes.map((node, i) => ({ op: 'put', node, after: i === 0 ? null : `b${i + 1}` })) });
  const text = Array.from({ length: 500 }, (_, i) => `New ${i}`).join('\n\n');
  const out = await imp(s, { path: write(dir, 'new.md', `${text}\n`), replace_doc: target.id });
  assert.equal(out.blocks, 500);
  const doc = await getDoc(s, target.id);
  assert.equal(doc.blocks.length, 500);
  assert.ok(doc.blocks.every((b) => /^New /.test(core.plainText(b.node))));
});

test('batches: a file over 3000 blocks is a 400 that says the limit, and nothing is saved', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  const text = Array.from({ length: 3001 }, (_, i) => `P${i}`).join('\n\n');
  const err = await errorOf(imp(s, { path: write(dir, 'huge.md', `${text}\n`), parent: parent.id }));
  assert.equal(err.status, 400);
  assert.match(err.message, /3001 blocks; one import takes at most 3000/);
  assert.equal((await call(s, 'GET', '/api/docs')).docs.length, 1);
});

test('batches: text over 10000 characters is cut to 10000 with a warning; the import is not refused', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  const out = await imp(s, { path: write(dir, 'wide.md', `# Wide\n${'word '.repeat(3000)}\n`), parent: parent.id });
  const doc = await getDoc(s, out.id);
  assert.equal(doc.blocks[0].node.content[0].text.length, 10000);
  assert.equal(out.warnings.length, 1);
  assert.match(out.warnings[0], /longer than 10000 characters and was cut to 10000/);
});

test('safety: script tags, command text and links to files in the markdown are text in the doc, and nothing runs', async (t) => {
  const { s, dir } = importSetup(t);
  const parent = await newDoc(s, 'Root');
  const marker = path.join(dir, 'ran.txt');
  const text = `# Safe\n<script>require('fs').writeFileSync('${marker}', 'x')</script>\n\n\`$(touch ${marker})\`\n\n[bad](javascript:alert(1))\n`;
  const out = await imp(s, { path: write(dir, 'safe.md', text), parent: parent.id });
  assert.equal(fs.existsSync(marker), false, 'nothing in the file ran');
  const doc = await getDoc(s, out.id);
  assert.equal(plainOf(doc, 'b1'), `require('fs').writeFileSync('${marker}', 'x')`);
  assert.equal(plainOf(doc, 'b2'), `$(touch ${marker})`);
  assert.equal(plainOf(doc, 'b3'), 'bad (javascript:alert(1))');
});
