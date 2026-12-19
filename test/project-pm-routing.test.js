'use strict';
// Tests for the Demo City pilot's routing pieces: the pilot from settings and the project PM keys (server/chat-owner.js), the
// project PM view (server/presence.js), and the project of a top-level doc (server/docs.js: setProject, projectOf and the
// docs list). Nothing starts a real claude: the docs module runs on a temp folder, a stub bus and a fixed clock.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const chatOwner = require('../server/chat-owner.js');
const presenceModule = require('../server/presence.js');
const docsModule = require('../server/docs.js');
const store = require('../server/store.js');

/** A docs stand-in with the two lookups chat-owner.js uses: hasDoc and findDoc (id or title, as docs.js does). */
function docsStub(list) {
  const byId = new Map(list.map((d) => [d.id, d]));
  return {
    hasDoc: (id) => byId.has(id),
    findDoc: (ref) => {
      if (byId.has(ref)) return byId.get(ref);
      const same = list.filter((d) => d.title.trim().toLowerCase() === String(ref).trim().toLowerCase());
      if (same.length === 1) return same[0];
      throw Object.assign(new Error(`no doc "${ref}"`), { status: 404 });
    },
  };
}

const DOCS = docsStub([
  { id: 'doc-city', title: 'Demo City: Immersion list' },
  { id: 'doc-bench', title: 'Bonsai benchmark' },
]);

/** The settings object with the pilot on for the given projects (the pm keys as settings.js keeps them). */
const SETTINGS_ON = (projects) => ({ pm: { projectPms: true, projectPmProjects: projects, projectPmDocTrees: true } });
const PILOT = chatOwner.pilotFrom(SETTINGS_ON(['city-demo']));

test('pilotFrom: null when pm.projectPms is not true, else the set of the listed projects', () => {
  assert.equal(chatOwner.pilotFrom({ pm: { projectPms: false, projectPmProjects: ['city-demo'] } }), null, 'switch off');
  assert.equal(chatOwner.pilotFrom({ pm: { projectPmProjects: ['city-demo'] } }), null, 'no switch at all');
  assert.equal(chatOwner.pilotFrom({}), null, 'no pm settings');
  assert.equal(chatOwner.pilotFrom(null), null, 'no settings');
  assert.deepEqual([...PILOT.projects], ['city-demo']);
  assert.equal(chatOwner.pilotFrom(SETTINGS_ON([])).projects.size, 0, 'on with no projects: no project PM is alive');
});

test('projectOfKey: the project of a "ppm:" key; null for the PM tab, a doc, null and "ppm:" with no name', () => {
  assert.equal(chatOwner.projectOfKey('ppm:city-demo'), 'city-demo');
  assert.equal(chatOwner.projectOfKey('ppm:'), null);
  assert.equal(chatOwner.projectOfKey('doc-city'), null);
  assert.equal(chatOwner.projectOfKey(null), null);
});

test('pilot off: a ppm key is main with no doc (the PM tab), and a bad ppm name is refused', () => {
  assert.equal(chatOwner.chatAlive('ppm:city-demo', DOCS), false);
  assert.equal(chatOwner.liveKey('ppm:city-demo', DOCS), null);
  assert.deepEqual(chatOwner.deliveryFor('ppm:city-demo', DOCS), { target: 'main', docId: null });
  assert.deepEqual(chatOwner.deliveryFor('ppm:city-demo', DOCS, null), { target: 'main', docId: null }, 'null pilot is the default');
  assert.throws(() => chatOwner.resolveChat('ppm:city-demo', DOCS), (err) => err.status === 400 && err.message === 'project PMs are not built yet');
  assert.throws(() => chatOwner.resolveChat('ppm:other', DOCS, null), (err) => err.status === 400);
  assert.throws(() => chatOwner.resolveChat('city-demo PM', DOCS), (err) => err.status === 400 && /no doc/.test(err.message), 'with the pilot off "<p> PM" is only a doc title');
});

test('pilot on: resolveChat takes "ppm:<p>" and "<p> PM" for a listed project, and gives the ppm key', () => {
  assert.equal(chatOwner.resolveChat('ppm:city-demo', DOCS, PILOT), 'ppm:city-demo');
  assert.equal(chatOwner.resolveChat('city-demo PM', DOCS, PILOT), 'ppm:city-demo');
  assert.equal(chatOwner.resolveChat('  city-demo PM ', DOCS, PILOT), 'ppm:city-demo', 'surrounding spaces do not matter');
  assert.equal(chatOwner.resolveChat('doc-city', DOCS, PILOT), 'doc-city', 'a doc is still a doc');
  assert.equal(chatOwner.resolveChat(null, DOCS, PILOT), null);
});

test('pilot on: a project that is not listed is refused, and "<p> PM" for it is looked up as a doc title', () => {
  assert.throws(() => chatOwner.resolveChat('ppm:other', DOCS, PILOT), (err) => err.status === 400 && err.message === 'no project PM for other');
  assert.throws(() => chatOwner.resolveChat('other PM', DOCS, PILOT), (err) => err.status === 400 && /no doc "other PM"/.test(err.message));
  assert.throws(() => chatOwner.resolveChat('ppm:', DOCS, PILOT), (err) => err.status === 400);
});

test('chatAlive, liveKey: a listed project PM is alive with the pilot on; off, unlisted or no pilot it is not', () => {
  assert.equal(chatOwner.chatAlive('ppm:city-demo', DOCS, PILOT), true);
  assert.equal(chatOwner.liveKey('ppm:city-demo', DOCS, PILOT), 'ppm:city-demo');
  assert.equal(chatOwner.chatAlive('ppm:other', DOCS, PILOT), false);
  assert.equal(chatOwner.chatAlive('ppm:city-demo', DOCS, null), false);
  assert.equal(chatOwner.chatAlive('doc-city', DOCS, PILOT), true, 'a doc key does not depend on the pilot');
  assert.equal(chatOwner.chatAlive('doc-gone', DOCS, PILOT), false);
});

test('chatTitle: "<project> PM" for a live project PM, null for a dead one, "PM tab" and the doc title unchanged', () => {
  assert.equal(chatOwner.chatTitle('ppm:city-demo', DOCS, PILOT), 'city-demo PM');
  assert.equal(chatOwner.chatTitle('ppm:other', DOCS, PILOT), null);
  assert.equal(chatOwner.chatTitle('ppm:city-demo', DOCS), null, 'pilot off: gone');
  assert.equal(chatOwner.chatTitle(null, DOCS, PILOT), 'PM tab');
  assert.equal(chatOwner.chatTitle('doc-city', DOCS, PILOT), 'Demo City: Immersion list');
});

test('deliveryFor: a live project PM goes to its project PM; a dead one goes to main with docId null; docs go to main', () => {
  assert.deepEqual(chatOwner.deliveryFor('ppm:city-demo', DOCS, PILOT), { target: 'project-pm', project: 'city-demo' });
  assert.deepEqual(chatOwner.deliveryFor('ppm:other', DOCS, PILOT), { target: 'main', docId: null });
  assert.deepEqual(chatOwner.deliveryFor('doc-city', DOCS, PILOT), { target: 'main', docId: 'doc-city' });
  assert.deepEqual(chatOwner.deliveryFor(null, DOCS, PILOT), { target: 'main', docId: null });
});

test('presence: a ppm view is kept with its project; chatKeyOfView gives "ppm:<project>"; docId stays null', () => {
  const p = presenceModule.create({});
  assert.equal(p.latestView(), null, 'nothing reported yet');
  p.set({ kind: 'ppm', project: 'city-demo' }, { at: 1000 });
  assert.equal(p.chatKeyOfView(), 'ppm:city-demo');
  assert.equal(p.docId(), null, 'a project PM view is not a doc');
  assert.deepEqual(p.latestView(), { kind: 'ppm', project: 'city-demo', at: 1000 });
  p.set({ kind: 'doc', docId: 'doc-city' }, { at: 2000 });
  assert.equal(p.chatKeyOfView(), 'doc-city', 'a later doc view replaces it');
  assert.deepEqual(p.latestView(), { kind: 'doc', docId: 'doc-city', at: 2000 });
});

test('presence: a ppm view needs a non-empty project, else 400 and the last report is kept', () => {
  const p = presenceModule.create({});
  p.set({ kind: 'doc', docId: 'doc-city' });
  for (const view of [{ kind: 'ppm' }, { kind: 'ppm', project: '' }, { kind: 'ppm', project: '   ' }, { kind: 'ppm', project: 7 }]) {
    assert.throws(() => p.set(view), (err) => err.status === 400 && err.message === 'a project PM view needs a project', JSON.stringify(view));
  }
  assert.equal(p.chatKeyOfView(), 'doc-city', 'no refused view changed the report');
});

test('presence: latestView is a copy, and a stale doc view is still given (only docId() expires it)', () => {
  const p = presenceModule.create({});
  p.set({ kind: 'ppm', project: 'city-demo' });
  p.latestView().project = 'changed';
  assert.equal(p.chatKeyOfView(), 'ppm:city-demo', 'the stored report is not changed through the copy');
  p.set({ kind: 'doc', docId: 'doc-city' }, { at: Date.now() - 31 * 60 * 1000 });
  assert.equal(p.latestView().docId, 'doc-city', 'no age limit in latestView');
  assert.equal(p.docId(), null);
});

// ---- docs: the project of a top-level doc ----

/** A docs module on a temp folder with the seed off, as docs.test.js builds it. home may be given to reopen a folder. */
function makeDocs(home) {
  const dir = home || fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-ppm-docs-'));
  const bus = new EventEmitter();
  const lists = [];
  bus.on('doc.list', (e) => lists.push(e));
  const ctx = {
    config: { home: dir, env: { ANVIL_DOCS_SEED: 'off', ANVIL_TEST: '1' } },
    bus,
    store,
    log: () => {},
    settings: { get: () => ({ pm: { autoEvents: false } }) },
    pm: { injectEvent: () => {} },
    doclinks: { linkedFolder: () => null },
  };
  const mod = docsModule.create(ctx, { now: () => Date.UTC(2026, 10, 25, 9, 0, 0), setTimeout: () => 0, clearTimeout: () => {} });
  return {
    dir, mod, lists,
    cleanup() {
      mod.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A new doc (a top-level one, or a sub-page when parent is given), by its title. Returns its summary. */
function newDoc(d, title, parent) {
  return d.mod.routes.find((r) => r.method === 'POST' && r.re.test('/api/docs')).fn(null, parent ? { title, parent } : { title }, new URLSearchParams());
}

/** The summary in the docs list for a doc id. */
const listed = (d, id) => d.mod.list().find((x) => x.id === id);

test('docs: a new doc has no project (null in the list and from projectOf)', (t) => {
  const d = makeDocs();
  t.after(() => d.cleanup());
  const doc = newDoc(d, 'Jam plan');
  assert.equal(d.mod.projectOf(doc.id), null);
  assert.equal(listed(d, doc.id).project, null);
});

test('docs: setProject sets the project of a top-level doc, by id or title; projectOf and the list show it', (t) => {
  const d = makeDocs();
  t.after(() => d.cleanup());
  const doc = newDoc(d, 'Jam plan');
  const sent = d.lists.length;
  const got = d.mod.setProject(doc.id, '  city-demo ');
  assert.equal(got.project, 'city-demo', 'the name is trimmed');
  assert.equal(d.mod.projectOf(doc.id), 'city-demo');
  assert.equal(listed(d, doc.id).project, 'city-demo');
  assert.equal(d.lists.length, sent + 1, 'the list goes out on the bus once when the project changes');
  assert.equal(d.lists[sent].docs.find((x) => x.id === doc.id).project, 'city-demo', 'and the bus list carries the project');
  assert.equal(d.mod.projectOf('doc-nope0000'), null, 'an unknown doc has no project');
  assert.equal(d.mod.setProject('Jam plan', 'other').project, 'other', 'a title names the doc too');
});

test('docs: setProject with "" or null clears the project', (t) => {
  const d = makeDocs();
  t.after(() => d.cleanup());
  const doc = newDoc(d, 'Jam plan');
  d.mod.setProject(doc.id, 'city-demo');
  assert.equal(d.mod.setProject(doc.id, '   ').project, null, 'blank clears it');
  assert.equal(d.mod.projectOf(doc.id), null);
  d.mod.setProject(doc.id, 'city-demo');
  assert.equal(d.mod.setProject(doc.id, null).project, null, 'null clears it');
  assert.equal(listed(d, doc.id).project, null);
});

test('docs: a sub-page is refused with 400, and a non-text project is refused', (t) => {
  const d = makeDocs();
  t.after(() => d.cleanup());
  const top = newDoc(d, 'Jam plan');
  const sub = newDoc(d, 'Sub page', top.id);
  assert.throws(() => d.mod.setProject(sub.id, 'city-demo'), (err) => err.status === 400 && err.message === 'only a top-level doc has a project');
  assert.throws(() => d.mod.setProject(top.id, 7), (err) => err.status === 400);
  assert.equal(d.mod.projectOf(top.id), null, 'nothing changed');
});

test('docs: a sub-page gets its project from its top-level doc in projectOf and in the list', (t) => {
  const d = makeDocs();
  t.after(() => d.cleanup());
  const top = newDoc(d, 'Jam plan');
  const sub = newDoc(d, 'Sub page', top.id);
  const deep = newDoc(d, 'Deeper', sub.id);
  d.mod.setProject(top.id, 'city-demo');
  assert.equal(d.mod.projectOf(sub.id), 'city-demo');
  assert.equal(d.mod.projectOf(deep.id), 'city-demo');
  assert.equal(listed(d, sub.id).project, 'city-demo', 'the list gives a sub-page its root project');
  assert.equal(listed(d, sub.id).parent, top.id);
});

test('docs: the project is saved with the doc (its record), survives a reopen, and an older doc reads as null', (t) => {
  const d = makeDocs();
  t.after(() => d.cleanup());
  const doc = newDoc(d, 'Jam plan');
  const older = newDoc(d, 'Older doc');
  d.mod.setProject(doc.id, 'city-demo');
  const saved = JSON.parse(fs.readFileSync(path.join(d.dir, 'docs', doc.id, 'doc.json'), 'utf8'));
  assert.equal(saved.project, 'city-demo', 'written into the doc record, as the title and parent are');
  // A doc file from before projects has no project field: it reads as null.
  const olderFile = path.join(d.dir, 'docs', older.id, 'doc.json');
  const olderSaved = JSON.parse(fs.readFileSync(olderFile, 'utf8'));
  delete olderSaved.project;
  fs.writeFileSync(olderFile, JSON.stringify(olderSaved));
  const again = makeDocs(d.dir);
  t.after(() => again.mod.close());
  assert.equal(again.mod.projectOf(doc.id), 'city-demo');
  assert.equal(again.mod.projectOf(older.id), null);
  assert.equal(listed(again, older.id).project, null);
});
