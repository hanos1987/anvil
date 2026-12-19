'use strict';
process.env.ANVIL_OWNER_NAME = 'Sam'; // the owner's name in the text the server shows
// Tests for the guest rows in the owner's PM chat, under the rule that a guest's turn is a side chat: the typing caption skips
// the guest's rows (app/renderer/pm.js, P.typingCaption), and a guest's reply is never read aloud (app/renderer/voice.js,
// V.enqueueChunk). Both files are loaded for real in node:vm contexts with stub browser globals. The drawing of a guest row
// (the dim, the "guest: <Name>" label) needs a browser, so it is checked in the app, not here.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RENDERER = path.join(__dirname, '..', 'app', 'renderer');

/** A renderer file run in a node:vm context on a stub window. Returns the context, so the file's globals can be read. */
function load(file, A, extra = {}) {
  const ctx = { window: { A }, ...extra };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(RENDERER, file), 'utf8'), ctx);
  return ctx;
}

const DOCS = [{ id: 'd1', title: 'Story notes' }];

test('a guest row does not decide the typing caption', () => {
  const A = {};
  load('owner-role.js', A); // the owner's rows (A.isOwnerRole) come first, as index.html loads them
  const { pm } = load('pm.js', A).window.A;
  const caption = pm.typingCaption;
  // The owner wrote in doc d1; a guest's reply came after it. The caption still names the owner's doc.
  const rows = [{ id: 'b1', role: 'owner', docId: 'd1' }, { id: 'g1', role: 'pm', text: 'Hi there', guest: 'Ann' }];
  assert.equal(caption(rows, null, DOCS), 'Thinking in Story notes…', 'the guest row is skipped');
  assert.equal(caption([{ id: 'b1', role: 'owner', docId: 'd1' }], null, DOCS), 'Thinking in Story notes…', 'same without a guest row');
  assert.equal(caption([{ id: 'g1', role: 'pm', text: 'x', guest: 'Ann' }], null, DOCS), '', 'only guest rows: no caption');
});

test('a guest reply is never handed to the speaker', async () => {
  // The fake audio context counts each chunk it is asked to decode. Its decode never resolves, so nothing else runs.
  const decoded = [];
  class FakeAudioContext {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
    decodeAudioData() { decoded.push(1); return new Promise(() => {}); }
    createBufferSource() { return { connect() {}, start() {} }; }
  }
  const A = {
    state: {
      settings: { voice: { speak: true } },
      transcript: [{ id: 'pm1', role: 'pm', text: 'Hello' }, { id: 'g1', role: 'pm', text: 'Hi from Ann', guest: 'Ann' }],
    },
    emit() {}, on() {}, toast() {},
  };
  const ctx = load('voice.js', A, { AudioContext: FakeAudioContext, atob: globalThis.atob, console });
  const V = ctx.window.A.voice;

  V.enqueueChunk({ entryId: 'g1', seq: 0, last: true, wav: 'AAAA' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(decoded.length, 0, 'a chunk for a guest row is dropped');

  V.enqueueChunk({ entryId: 'pm1', seq: 0, last: true, wav: 'AAAA' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(decoded.length, 1, 'a chunk for Sam\'s own PM row still plays');
});
