'use strict';
// pm.drivingVoice: which PMs are read aloud while driving. 'main-only' is the default; 'all' or 'main-only' are saved, and
// anything else is refused with status 400.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const settings = require('../server/settings');

// A fresh settings store in its own data folder, so nothing from the real Anvil is read or written.
function fresh() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-driving-voice-'));
  return settings.create({ config: { home }, bus: new EventEmitter() });
}

test('pm.drivingVoice defaults to main-only', () => {
  assert.equal(settings.DEFAULTS.pm.drivingVoice, 'main-only');
  assert.equal(fresh().get().pm.drivingVoice, 'main-only');
});

test('pm.drivingVoice saves all and main-only', () => {
  const s = fresh();
  assert.equal(s.update({ pm: { drivingVoice: 'all' } }).pm.drivingVoice, 'all');
  assert.equal(s.get().pm.drivingVoice, 'all');
  assert.equal(s.update({ pm: { drivingVoice: 'main-only' } }).pm.drivingVoice, 'main-only');
});

test('pm.drivingVoice refuses any other value with status 400', () => {
  const s = fresh();
  for (const bad of ['everyone', '', true, null]) {
    assert.throws(
      () => s.update({ pm: { drivingVoice: bad } }),
      (e) => e.status === 400 && e.message === 'pm.drivingVoice must be main-only or all',
      `refused: ${JSON.stringify(bad)}`,
    );
  }
  assert.equal(s.get().pm.drivingVoice, 'main-only', 'the saved value is kept');
});
