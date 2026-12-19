'use strict';
// Tests for the snapshot's transcript window (transcriptTail and transcriptBefore in server/pm.js) and for the cut copy of an
// agent the snapshot carries (snapshotCopy in server/agents.js). The PM module runs on a temp ANVIL_HOME with a hand-written
// transcript, and nothing starts. The routes that use these are checked in test/unread.test.js on the real server.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const pmModule = require('../server/pm.js');
const store = require('../server/store.js');
const agentsModule = require('../server/agents.js');

const REPO = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fake', 'pm-only-claude.js');

/** A PM on a temp home whose transcript file holds the given lines as they are (strings). Call cleanup() when done. */
function setup(lines) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-test-'));
  fs.mkdirSync(path.join(home, 'pm'), { recursive: true });
  if (lines) fs.writeFileSync(path.join(home, 'pm', 'transcript.jsonl'), lines.map((l) => `${l}\n`).join(''));
  const bus = new EventEmitter();
  const settings = { pm: { model: 'claude-sonnet-5-5', autoEvents: true, driving: false, digestMinutes: 0 } };
  const ctx = {
    config: { home, port: 11999, token: 'testtoken', claudeBin: FAKE, repoDir: REPO },
    bus,
    store,
    settings: { get: () => settings, update: () => settings },
    log: () => {},
  };
  const pm = pmModule.create(ctx);
  return {
    pm,
    cleanup() {
      pm.shutdown();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Transcript lines, numbered: id e-0 ... e-(n-1), as JSON strings. */
function jsonLines(n) {
  return Array.from({ length: n }, (_, i) => JSON.stringify({ id: `e-${i}`, ts: '2026-10-01T10:00:00.000Z', role: i % 2 ? 'owner' : 'pm', text: `message ${i}` }));
}

// ---- transcriptTail: the snapshot's window ----

test('transcriptTail: the newest 300 of 1844 rows, and more says there are older ones', (t) => {
  const s = setup(jsonLines(1844));
  t.after(() => s.cleanup());
  const out = s.pm.transcriptTail(300);
  assert.equal(out.entries.length, 300);
  assert.equal(out.entries[0].id, 'e-1544');
  assert.equal(out.entries.at(-1).id, 'e-1843');
  assert.equal(out.more, true);
});

test('transcriptTail: exactly the window, or fewer rows, has nothing older', (t) => {
  const s = setup(jsonLines(300));
  t.after(() => s.cleanup());
  assert.deepEqual(s.pm.transcriptTail(300), { entries: JSON.parse(`[${jsonLines(300).join(',')}]`), more: false });
  assert.equal(s.pm.transcriptTail(500).entries.length, 300);
  assert.equal(s.pm.transcriptTail(500).more, false);
});

test('transcriptTail: a torn line is skipped and not parsed as a row', (t) => {
  const lines = jsonLines(10);
  lines.splice(5, 0, '{"id":"torn"');
  const s = setup(lines);
  t.after(() => s.cleanup());
  const out = s.pm.transcriptTail(4);
  assert.deepEqual(out.entries.map((e) => e.id), ['e-6', 'e-7', 'e-8', 'e-9']);
  assert.equal(out.more, true);
});

test('transcriptTail: no transcript file yet gives no rows and no more', (t) => {
  const s = setup(null);
  t.after(() => s.cleanup());
  assert.deepEqual(s.pm.transcriptTail(300), { entries: [], more: false });
});

// ---- transcriptBefore: "Show earlier messages" ----

test('transcriptBefore: the entries before one message, oldest first, with more when older ones exist', (t) => {
  const s = setup(jsonLines(500));
  t.after(() => s.cleanup());
  const out = s.pm.transcriptBefore('e-300', 200);
  assert.equal(out.entries.length, 200);
  assert.equal(out.entries[0].id, 'e-100');
  assert.equal(out.entries.at(-1).id, 'e-299');
  assert.equal(out.more, true);
});

test('transcriptBefore: near the start there are fewer entries and more is false', (t) => {
  const s = setup(jsonLines(500));
  t.after(() => s.cleanup());
  const out = s.pm.transcriptBefore('e-30', 200);
  assert.equal(out.entries.length, 30);
  assert.equal(out.entries[0].id, 'e-0');
  assert.equal(out.more, false);
  assert.deepEqual(s.pm.transcriptBefore('e-0', 200), { entries: [], more: false });
});

test('transcriptBefore: an id that is not in the transcript gives null', (t) => {
  const s = setup(jsonLines(20));
  t.after(() => s.cleanup());
  assert.equal(s.pm.transcriptBefore('e-missing', 200), null);
});

// ---- snapshotCopy: the cut agent in the snapshot ----

const agent = (fields) => ({ id: 'anvil-1', name: 'anvil-1', status: 'done', mode: 'headless', task: 'short task', lastMessage: 'short reply', ...fields });

test('snapshotCopy: an agent with short texts is returned as it is, with no clipped flag', () => {
  const a = agent({});
  assert.equal(agentsModule.snapshotCopy(a), a);
  assert.equal('clipped' in agentsModule.snapshotCopy(a), false);
});

test('snapshotCopy: texts of exactly 600 characters are not cut', () => {
  const a = agent({ task: 't'.repeat(600), lastMessage: 'm'.repeat(600) });
  assert.equal(agentsModule.snapshotCopy(a), a);
});

test('snapshotCopy: a long task or last message is cut to 600 characters and marked clipped', () => {
  const long = agent({ task: 'x'.repeat(2000), lastMessage: 'short reply' });
  const cut = agentsModule.snapshotCopy(long);
  assert.equal(cut.task.length, agentsModule.SNAPSHOT_TEXT_MAX);
  assert.equal(cut.task, 'x'.repeat(600));
  assert.equal(cut.lastMessage, 'short reply', 'the short one is kept as it is');
  assert.equal(cut.clipped, true);
  assert.equal(long.task.length, 2000, 'the agent itself is not changed');

  const both = agentsModule.snapshotCopy(agent({ task: 'a'.repeat(900), lastMessage: 'b'.repeat(4000) }));
  assert.equal(both.task.length, 600);
  assert.equal(both.lastMessage.length, 600);
  assert.equal(both.clipped, true);
});

test('snapshotCopy: the other fields of the agent come through unchanged', () => {
  const cut = agentsModule.snapshotCopy(agent({ id: 'anvil-9', costUsd: 0.4, chatTitle: 'PM tab', task: 'y'.repeat(700) }));
  assert.equal(cut.id, 'anvil-9');
  assert.equal(cut.costUsd, 0.4);
  assert.equal(cut.chatTitle, 'PM tab');
});
