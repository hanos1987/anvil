'use strict';
// Tests for the caption beside the PM's typing dots (app/renderer/pm.js, P.typingCaption): the words that say the PM is
// working on a message from another doc, or from another tab. The function has no DOM in it, so this loads the real file
// in a node:vm context with a stub window and calls it with plain arrays.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', 'pm.js'), 'utf8');
const ctx = { window: { A: {} } };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', 'owner-role.js'), 'utf8'), ctx); // the owner's rows (A.isOwnerRole)
vm.runInContext(src, ctx);
const caption = ctx.window.A.pm.typingCaption;

const DOCS = [{ id: 'd1', title: 'Story notes' }, { id: 'd2', title: 'Plot notes' }];
// The owner's message: tagged with a doc when it was sent from a doc view, untagged from the PM tab or another tab.
const owner = (docId) => (docId ? { role: 'owner', docId } : { role: 'owner' });

test('the caption function loads without a DOM', () => {
  assert.equal(typeof caption, 'function', 'typingCaption is there');
});

test('no caption when the owner wrote in the same doc the chat is for', () => {
  assert.equal(caption([owner('d1')], 'd1', DOCS), '', 'doc chat, same doc');
  assert.equal(caption([owner()], null, DOCS), '', 'PM tab, no doc on the message');
});

test('the PM tab names the doc a message from the owner came from', () => {
  assert.equal(caption([owner('d1')], null, DOCS), 'Thinking in Story notes…');
});

test('a doc chat names the other doc a message from the owner came from', () => {
  assert.equal(caption([owner('d1')], 'd2', DOCS), 'Thinking in Story notes…');
});

test('a doc chat says a message from the owner, sent from another tab, is from another tab', () => {
  assert.equal(caption([owner()], 'd1', DOCS), 'Thinking from another tab…');
});

test('no caption when the last message is from the PM or an event', () => {
  assert.equal(caption([owner('d1'), { role: 'pm' }], null, DOCS), '', 'PM answered last');
  assert.equal(caption([owner('d1'), { role: 'event' }], null, DOCS), '', 'event came last');
});

test('tool and system rows after the owner\'s message are skipped', () => {
  const rows = [owner('d1'), { role: 'tool' }, { role: 'system' }];
  assert.equal(caption(rows, null, DOCS), 'Thinking in Story notes…');
});

test('the last the owner message decides, not an earlier one', () => {
  assert.equal(caption([owner('d1'), owner()], 'd1', DOCS), 'Thinking from another tab…');
});

test('a doc that is not in the list gets a plain caption', () => {
  assert.equal(caption([owner('zz')], null, DOCS), 'Thinking in another doc…');
});

test('a doc with no title is called Untitled', () => {
  assert.equal(caption([owner('d3')], null, [{ id: 'd3', title: '' }]), 'Thinking in Untitled…');
});

test('no caption for an empty transcript or one with only tool and system rows', () => {
  assert.equal(caption([], null, DOCS), '', 'empty transcript');
  assert.equal(caption(undefined, null, DOCS), '', 'no transcript');
  assert.equal(caption([{ role: 'tool' }, { role: 'system' }], null, DOCS), '', 'only tool and system rows');
});

// The words for a reply that is working in another chat, and whether a streamed reply shows its text in this chat.
test('the working caption names the chat a held reply is in, or the PM tab', () => {
  assert.equal(ctx.window.A.pm.workingCaption('d1', DOCS), 'Working in Story notes…');
  assert.equal(ctx.window.A.pm.workingCaption(null, DOCS), 'Working in the PM tab…');
  assert.equal(ctx.window.A.pm.workingCaption('zz', DOCS), 'Working in another doc…');
  assert.equal(ctx.window.A.pm.workingCaption('d3', [{ id: 'd3', title: '' }]), 'Working in Untitled…');
});

test('a streamed reply shows its text only in the chat it belongs to, or with no doc scope, or with show all', () => {
  const inView = ctx.window.A.pm.partialInView;
  assert.equal(inView('d1', 'd1', false), true, 'same doc');
  assert.equal(inView('d2', 'd1', false), false, 'another doc: held back');
  assert.equal(inView(null, 'd1', false), false, 'the PM tab reply in a doc chat: held back');
  assert.equal(inView(undefined, 'd1', false), false, 'no docId counts as the PM tab');
  assert.equal(inView(null, null, false), true, 'the PM tab: every reply shows');
  assert.equal(inView('d2', 'd1', true), true, 'show all: every reply shows');
  assert.equal(inView('d2', undefined, false), true, 'no scope at all shows every reply');
});
