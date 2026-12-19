'use strict';
// Tests for transcriptFrom(id) in server/pm.js: the transcript from one message on, for a message that is not in the loaded view.
// Runs the real module on a temp ANVIL_HOME with a hand-written transcript. Nothing starts and nothing touches the owner's data.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const pmModule = require('../server/pm.js');
const store = require('../server/store.js');

const REPO = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fake', 'pm-only-claude.js');

/** A PM on a temp home whose transcript holds the given entries, one JSON line each. Call cleanup() when done. */
function setup(entries) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-test-'));
  fs.mkdirSync(path.join(home, 'pm'), { recursive: true });
  fs.writeFileSync(path.join(home, 'pm', 'transcript.jsonl'), entries.map((e) => `${JSON.stringify(e)}\n`).join(''));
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

/** The transcript lines, numbered: id e-0 ... e-(n-1). */
function lines(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: `e-${i}`, ts: '2026-10-01T10:00:00.000Z', role: i % 2 ? 'owner' : 'pm', text: `message ${i}`,
  }));
}

test('transcriptFrom: starts 40 entries before the message and runs to the end', (t) => {
  const all = lines(200);
  const s = setup(all);
  t.after(() => s.cleanup());
  const out = s.pm.transcriptFrom('e-100');
  // e-100 is index 100: 40 before it is index 60, and 200 - 60 = 140 entries come back.
  assert.equal(out.length, 140);
  assert.deepEqual(out.map((e) => e.id), all.slice(60).map((e) => e.id));
  assert.equal(out[0].id, 'e-60');
  assert.equal(out[40].id, 'e-100');
  assert.equal(out.at(-1).id, 'e-199');
});

test('transcriptFrom: an id not in the file gives null', (t) => {
  const s = setup(lines(50));
  t.after(() => s.cleanup());
  assert.equal(s.pm.transcriptFrom('e-not-there'), null);
});

test('transcriptFrom: a message near the start keeps everything from the first line', (t) => {
  const s = setup(lines(50));
  t.after(() => s.cleanup());
  const out = s.pm.transcriptFrom('e-5');
  assert.equal(out.length, 50);
  assert.equal(out[0].id, 'e-0');
});

test('transcriptFrom: a message older than the last 5000 lines is still found', (t) => {
  const all = lines(5300);
  const s = setup(all);
  t.after(() => s.cleanup());
  const out = s.pm.transcriptFrom('e-10');
  assert.equal(out[0].id, 'e-0');
  assert.equal(out.length, 5300);
  assert.equal(out.at(-1).id, 'e-5299');
});
