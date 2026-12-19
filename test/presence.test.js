'use strict';
process.env.ANVIL_OWNER_NAME = 'Sam'; // the owner's name in the text the server shows
// Tests for server/presence.js: the view each device reports, and the doc id the PM reads from it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const presenceModule = require('../server/presence.js');

const MIN = 60 * 1000;

test('a doc view gives its doc id; the latest report wins', () => {
  const p = presenceModule.create({});
  assert.equal(p.docId(), null, 'nothing reported yet');
  p.set({ kind: 'doc', docId: 'doc-aaaaaaaaaaaa' });
  assert.equal(p.docId(), 'doc-aaaaaaaaaaaa');
  p.set({ kind: 'doc', docId: 'doc-bbbbbbbbbbbb' });
  assert.equal(p.docId(), 'doc-bbbbbbbbbbbb', 'a newer doc view replaces the old one');
});

test('a non-doc view clears the doc id: the PM tab, an agent and a website', () => {
  const p = presenceModule.create({});
  for (const kind of ['pm', 'agent', 'web']) {
    p.set({ kind: 'doc', docId: 'doc-aaaaaaaaaaaa' });
    p.set({ kind });
    assert.equal(p.docId(), null, `${kind} has no doc`);
  }
});

test('a doc view older than 30 minutes gives null; one just under gives its id', () => {
  const p = presenceModule.create({});
  assert.equal(presenceModule.DOC_VIEW_MS, 30 * MIN);
  p.set({ kind: 'doc', docId: 'doc-aaaaaaaaaaaa' }, { at: Date.now() - 31 * MIN });
  assert.equal(p.docId(), null, 'stale: Sam has most likely moved on');
  p.set({ kind: 'doc', docId: 'doc-aaaaaaaaaaaa' }, { at: Date.now() - 29 * MIN });
  assert.equal(p.docId(), 'doc-aaaaaaaaaaaa', 'still fresh');
});

test('a stale report is replaced by any newer one, and a fresh doc view counts again', () => {
  const p = presenceModule.create({});
  p.set({ kind: 'doc', docId: 'doc-aaaaaaaaaaaa' }, { at: Date.now() - 40 * MIN });
  assert.equal(p.docId(), null);
  p.set({ kind: 'doc', docId: 'doc-cccccccccccc' });
  assert.equal(p.docId(), 'doc-cccccccccccc');
});

test('docId is kept only for a doc view; a docId on another kind is dropped', () => {
  const p = presenceModule.create({});
  p.set({ kind: 'pm', docId: 'doc-aaaaaaaaaaaa' });
  assert.equal(p.docId(), null);
});

test('a bad view is refused with status 400, and the last good report is kept', () => {
  const p = presenceModule.create({});
  p.set({ kind: 'doc', docId: 'doc-aaaaaaaaaaaa' });
  const refused = [
    undefined, null, 'doc', 7, [], {}, { kind: 'phone' }, { kind: 'Doc', docId: 'doc-aaaaaaaaaaaa' },
    { kind: 'doc' }, { kind: 'doc', docId: '' }, { kind: 'doc', docId: 12 }, { kind: 'doc', docId: ['doc-aaaaaaaaaaaa'] },
  ];
  for (const view of refused) {
    assert.throws(() => p.set(view), { status: 400 }, `refused: ${JSON.stringify(view)}`);
  }
  assert.equal(p.docId(), 'doc-aaaaaaaaaaaa', 'no refused view changed the report');
});

test('a doc view names a doc that exists: docs.hasDoc says no, and the view is refused', () => {
  const docs = { hasDoc: (id) => id === 'doc-aaaaaaaaaaaa' };
  const p = presenceModule.create({ docs });
  assert.throws(() => p.set({ kind: 'doc', docId: 'doc-gone0000000' }), { status: 400, message: 'no such doc' });
  assert.equal(p.docId(), null);
  p.set({ kind: 'doc', docId: 'doc-aaaaaaaaaaaa' });
  assert.equal(p.docId(), 'doc-aaaaaaaaaaaa');
});

test('without ctx.docs, a doc view is kept as given (the docs module is checked only when there)', () => {
  const p = presenceModule.create({});
  p.set({ kind: 'doc', docId: 'doc-anything' });
  assert.equal(p.docId(), 'doc-anything');
});

test('meta.at sets when the view was reported; a bad at is ignored and the time is now', () => {
  const p = presenceModule.create({});
  p.set({ kind: 'doc', docId: 'doc-aaaaaaaaaaaa' }, { at: 'soon' });
  assert.equal(p.docId(), 'doc-aaaaaaaaaaaa', 'a string at is not a time: the report is fresh');
  p.set({ kind: 'doc', docId: 'doc-bbbbbbbbbbbb' }, { at: Date.now() - 31 * MIN });
  assert.equal(p.docId(), null);
});

test('chatKeyOfView: the doc id for the latest doc view, however old; null for any other view or before any report', () => {
  const p = presenceModule.create({});
  assert.equal(p.chatKeyOfView(), null, 'nothing reported yet: the PM tab');
  p.set({ kind: 'doc', docId: 'doc-aaaaaaaaaaaa' });
  assert.equal(p.chatKeyOfView(), 'doc-aaaaaaaaaaaa');
  p.set({ kind: 'agent' });
  assert.equal(p.chatKeyOfView(), null, 'an agent tab is not a doc chat');
  p.set({ kind: 'doc', docId: 'doc-bbbbbbbbbbbb' }, { at: Date.now() - 31 * MIN });
  assert.equal(p.chatKeyOfView(), 'doc-bbbbbbbbbbbb', 'a stale doc view keeps its chat key');
  assert.equal(p.docId(), null, 'docId() still expires it');
});

test('chatKeyOfView keeps the doc id of a doc view older than 30 minutes, and docId() does not', () => {
  const p = presenceModule.create({});
  p.set({ kind: 'doc', docId: 'doc-aaaaaaaaaaaa' }, { at: Date.now() - 31 * MIN });
  assert.equal(p.chatKeyOfView(), 'doc-aaaaaaaaaaaa', 'voice still reads a doc chat left open for long');
  assert.equal(p.docId(), null, 'the view header and the PM tag still expire it');
  p.set({ kind: 'pm' });
  assert.equal(p.chatKeyOfView(), null, 'a PM tab is not a doc chat');
});
