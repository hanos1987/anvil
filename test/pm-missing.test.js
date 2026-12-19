'use strict';
// Tests for a PM whose program is not installed or not on the service's PATH (server/pm.js, missingProgram and stayStopped):
// one transcript note and no crash loop, Restart PM checks again and starts it, and a missing runner (agy) is named too.
// Each test drives the real module in a temp home with the test-only fake claude. Never touches the real claude.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const pmModule = require('../server/pm.js');
const unreadModule = require('../server/unread.js');
const pinsModule = require('../server/pins.js');

const REPO = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fake', 'pm-only-claude.js');
const NOT_INSTALLED = 'anvil-test-no-such-cli';
const NOTE = `${NOT_INSTALLED} is not installed or not on the service's PATH. Install it, then press Restart PM.`;

/** A test home, settings with the given pm model, and the PM entries the test can read. */
function makeEnv(model, claudeBin) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-pm-missing-'));
  const bus = new EventEmitter();
  let settings = { pm: { model, autoEvents: true, driving: false, digestMinutes: 0 } };
  const ctx = {
    config: { home, port: 11999, token: 'testtoken', claudeBin, agyBin: 'anvil-test-no-such-agy', repoDir: REPO, imagesMaxBytes: 50 * 1024 * 1024, filesMaxBytes: 50 * 1024 * 1024 },
    bus,
    store: require('../server/store.js'),
    settings: {
      get: () => settings,
      update(patch) {
        settings = { ...settings, pm: { ...settings.pm, ...(patch.pm || {}) } };
        bus.emit('settings', settings);
        return settings;
      },
    },
    log: () => {},
  };
  const entries = [];
  bus.on('pm.entry', (e) => entries.push(e));
  ctx.unread = unreadModule.create(ctx);
  ctx.pins = pinsModule.create(ctx);
  const pm = pmModule.create(ctx, {});
  return {
    pm, entries, home,
    notes: () => entries.filter((e) => e.role === 'system').map((e) => e.text),
    cleanup() {
      pm.shutdown();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Waits for a number of milliseconds. */
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a missing claude: one note, the PM stays down, and no crash loop (no "stopped unexpectedly" and no restart)', async (t) => {
  const s = makeEnv('claude-sonnet-5-5', NOT_INSTALLED);
  t.after(() => s.cleanup());
  s.pm.start();
  await wait(2600); // longer than the restart delay: a crash loop would have restarted by now
  assert.deepEqual(s.notes(), [NOTE]);
  assert.equal(s.pm.status().status, 'down');
  assert.ok(!s.notes().some((n) => /stopped unexpectedly|stays down/.test(n)));
});

test('Restart PM while claude is still missing: the note is not posted again, and the PM stays down', async (t) => {
  const s = makeEnv('claude-sonnet-5-5', NOT_INSTALLED);
  t.after(() => s.cleanup());
  s.pm.start();
  await wait(100);
  s.pm.restart();
  s.pm.restart();
  await wait(100);
  assert.deepEqual(s.notes(), [NOTE]);
  assert.equal(s.pm.status().status, 'down');
});

test('Restart PM after claude is installed on PATH: it checks again and starts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-pm-missing-bin-'));
  const savedPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = savedPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const s = makeEnv('claude-sonnet-5-5', NOT_INSTALLED);
  t.after(() => s.cleanup());
  s.pm.start();
  await wait(100);
  assert.equal(s.pm.status().status, 'down');

  // The program appears on the service's PATH (a shell wrapper that runs the test-only fake claude).
  const bin = path.join(dir, NOT_INSTALLED);
  fs.writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
  s.pm.restart();
  await wait(1500);
  assert.notEqual(s.pm.status().status, 'down', 'the PM is running after Restart PM');
  assert.equal(s.notes().length, 1, 'the one note from before, and no crash notes');
});

test('a missing agent CLI for an agy model is named in the note; the local model needs no program', async (t) => {
  const s = makeEnv('agy/test-model', NOT_INSTALLED);
  t.after(() => s.cleanup());
  s.pm.start();
  await wait(200);
  assert.deepEqual(s.notes(), ['anvil-test-no-such-agy is not installed or not on the service\'s PATH. Install it, then press Restart PM.']);
  assert.equal(s.pm.status().status, 'down');
});

test('ensure(): starts the PM when it is not running, and leaves a running PM alone', async (t) => {
  const s = makeEnv('claude-sonnet-5-5', FAKE);
  t.after(() => s.cleanup());
  assert.equal(s.pm.status().status, 'down', 'not started yet');
  s.pm.ensure();
  await wait(1500);
  const status = s.pm.status().status;
  assert.notEqual(status, 'down', 'ensure() starts it');
  s.pm.ensure();
  await wait(200);
  assert.equal(s.pm.status().status === 'down', false, 'a second ensure() does not stop it');
  assert.deepEqual(s.notes(), [], 'no notes for a working claude');
});
