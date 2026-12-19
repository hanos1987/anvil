'use strict';
// Link settings tests: ui.linkOpen defaults to 'ask', saves 'tab' or 'browser', and refuses anything else.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const settings = require('../server/settings');

// A fresh settings store in its own data folder, so nothing from the real Anvil is read or written.
function fresh() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-link-settings-'));
  return settings.create({ config: { home }, bus: new EventEmitter() });
}

test('ui.linkOpen defaults to ask', () => {
  assert.equal(fresh().get().ui.linkOpen, 'ask');
  assert.equal(settings.DEFAULTS.ui.linkOpen, 'ask');
});

test('ui.linkOpen saves tab and browser', () => {
  const s = fresh();
  assert.equal(s.update({ ui: { linkOpen: 'tab' } }).ui.linkOpen, 'tab');
  assert.equal(s.get().ui.linkOpen, 'tab');
  assert.equal(s.update({ ui: { linkOpen: 'browser' } }).ui.linkOpen, 'browser');
});

test('ui.linkOpen refuses any other value with status 400', () => {
  const s = fresh();
  for (const bad of ['bogus', '', true, 1]) {
    assert.throws(() => s.update({ ui: { linkOpen: bad } }), (err) => {
      assert.equal(err.status, 400);
      assert.equal(err.message, 'ui.linkOpen must be ask, tab or browser');
      return true;
    });
  }
  assert.equal(s.get().ui.linkOpen, 'ask');
});

test('ui.linkOpen leaves the usage providers list alone', () => {
  const s = fresh();
  s.update({ ui: { linkOpen: 'browser' } });
  assert.deepEqual(s.get().ui.usageProviders, settings.DEFAULTS.ui.usageProviders);
});
