'use strict';
const { ALL_ON } = require('./fixtures/all-on-permissions');
// Tests for server/effort.js (the effort rules) and for the PM effort rules in server/settings.js.
// Never touches the real data folder: settings live in a temp home.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const effort = require('../server/effort.js');
const settingsModule = require('../server/settings.js');

/** Throws a 400 error with the given message when fn does not throw one. */
function assertRefused(fn, message) {
  let caught = null;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(caught, 'expected a refusal');
  assert.equal(caught.status, 400);
  assert.equal(caught.message, message);
}

test('isFable: any Fable model, in any case; no other model', () => {
  assert.equal(effort.isFable('claude-fable-5-2'), true);
  assert.equal(effort.isFable('claude-fable-5-1'), true);
  assert.equal(effort.isFable('CLAUDE-FABLE-9-0'), true);
  assert.equal(effort.isFable('claude-sonnet-5-5'), false);
  assert.equal(effort.isFable('opencode/glm-5.3-flash-free'), false);
  assert.equal(effort.isFable(undefined), false);
  assert.equal(effort.isFable(null), false);
});

test('EFFORTS: low, medium, high, xhigh and max, for every claude model', () => {
  assert.deepEqual(effort.EFFORTS, ['low', 'medium', 'high', 'xhigh', 'max']);
});

test('cleanEffort: no choice is null; all five efforts pass through', () => {
  assert.equal(effort.cleanEffort(undefined), null);
  assert.equal(effort.cleanEffort(null), null);
  assert.equal(effort.cleanEffort(''), null);
  for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) {
    assert.equal(effort.cleanEffort(level, 'claude-fable-5-2'), level, `Fable ${level}`);
    assert.equal(effort.cleanEffort(level, 'claude-opus-5-5'), level, `opus ${level}`);
    assert.equal(effort.cleanEffort(level), level, `no model ${level}`);
  }
});

test('cleanEffort: xhigh and max are accepted for Fable 5.1 and 5.2', () => {
  assert.equal(effort.cleanEffort('xhigh', 'claude-fable-5-2'), 'xhigh');
  assert.equal(effort.cleanEffort('max', 'claude-fable-5-2'), 'max');
  assert.equal(effort.cleanEffort('max', 'claude-fable-5-1'), 'max');
});

test('cleanEffort: anything else is refused with 400 and the list of five', () => {
  for (const bad of ['turbo', 'LOW', 'MAX', 5, true, {}]) {
    assertRefused(() => effort.cleanEffort(bad, 'claude-fable-5-2'), 'effort must be low, medium, high, xhigh or max');
    assertRefused(() => effort.cleanEffort(bad, 'claude-sonnet-5-5'), 'effort must be low, medium, high, xhigh or max');
  }
});

test('effortFor: Fable runs at low unless an effort is asked for', () => {
  assert.equal(effort.effortFor('claude-fable-5-2', undefined), 'low');
  assert.equal(effort.effortFor('claude-fable-5-2', null), 'low');
  assert.equal(effort.effortFor('claude-fable-5-2', 'medium'), 'medium');
  assert.equal(effort.effortFor('claude-fable-5-1', 'high'), 'high');
});

test('effortFor: Fable takes max and xhigh when asked, and an invalid value never throws here', () => {
  assert.equal(effort.effortFor('claude-fable-5-2', 'max'), 'max');
  assert.equal(effort.effortFor('claude-fable-5-2', 'xhigh'), 'xhigh');
  assert.equal(effort.effortFor('claude-fable-5-2', 'turbo'), 'low');
});

test('effortFor: Opus and Sonnet 5.6 default to medium on either account and honor explicit effort', () => {
  for (const prefix of ['', 'claude2/']) {
    for (const id of ['claude-opus-5-6', 'claude-sonnet-5-6']) {
      const model = prefix + id;
      for (const value of [null, undefined, '', 'invalid']) assert.equal(effort.effortFor(model, value), 'medium');
      for (const level of effort.EFFORTS) assert.equal(effort.effortFor(model, level), level);
    }
  }
});

test('effortFor: other claude models get no flag unless an effort is asked for', () => {
  assert.equal(effort.effortFor('claude-sonnet-5-5', undefined), null);
  assert.equal(effort.effortFor('claude-opus-5-5', null), null);
  assert.equal(effort.effortFor('claude-haiku-5-5', ''), null);
  assert.equal(effort.effortFor('claude-sonnet-5-5', 'high'), 'high');
  assert.equal(effort.effortFor('claude-opus-5-5', 'max'), 'max');
  assert.equal(effort.effortFor('claude-opus-5-5', 'xhigh'), 'xhigh');
});

test('isOpencode: only opencode/ models', () => {
  assert.equal(effort.isOpencode('opencode/glm-5.3-flash-free'), true);
  assert.equal(effort.isOpencode('claude-fable-5-2'), false);
  assert.equal(effort.isOpencode(undefined), false);
});

test('effortFor: opencode models take no effort at all', () => {
  assert.equal(effort.effortFor('opencode/glm-5.3-flash-free', undefined), null);
  assert.equal(effort.effortFor('opencode/glm-5.3-flash-free', 'high'), null);
});

// ---- settings: the PM effort rules, on the real settings module with a temp home ----

/** A settings module on a temp home. Returns { settings, cleanup }. */
function makeSettings(pm = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-effort-'));
  if (Object.keys(pm).length) fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ permissions: ALL_ON, pm }));
  const ctx = { config: { home }, bus: new EventEmitter() };
  const settings = settingsModule.create(ctx);
  return { settings, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

test('settings: the PM effort defaults to null', (t) => {
  const { settings, cleanup } = makeSettings();
  t.after(cleanup);
  assert.equal(settingsModule.DEFAULTS.pm.effort, null);
  assert.equal(settings.get().pm.effort, null);
});

test('settings: a valid effort is saved; null and empty clear it', (t) => {
  const { settings, cleanup } = makeSettings();
  t.after(cleanup);
  assert.equal(settings.update({ pm: { effort: 'medium' } }).pm.effort, 'medium');
  assert.equal(settings.update({ pm: { effort: null } }).pm.effort, null);
  assert.equal(settings.update({ pm: { effort: 'high' } }).pm.effort, 'high');
  assert.equal(settings.update({ pm: { effort: '' } }).pm.effort, null);
});

test('settings: max is saved for Fable, and an invalid word leaves the saved effort as it was', (t) => {
  const { settings, cleanup } = makeSettings({ model: 'claude-fable-5-2', effort: 'medium' });
  t.after(cleanup);
  assert.equal(settings.update({ pm: { effort: 'max' } }).pm.effort, 'max');
  assertRefused(() => settings.update({ pm: { effort: 'turbo' } }), 'effort must be low, medium, high, xhigh or max');
  assert.equal(settings.get().pm.effort, 'max');
});

test('settings: xhigh is saved when the same patch switches to Fable', (t) => {
  const { settings, cleanup } = makeSettings();
  t.after(cleanup);
  const next = settings.update({ pm: { model: 'claude-fable-5-2', effort: 'xhigh' } });
  assert.equal(next.pm.model, 'claude-fable-5-2');
  assert.equal(next.pm.effort, 'xhigh');
});

test('settings: xhigh and max are saved for other models too; an invalid word is refused with the list of five', (t) => {
  const { settings, cleanup } = makeSettings();
  t.after(cleanup);
  assert.equal(settings.update({ pm: { effort: 'xhigh' } }).pm.effort, 'xhigh');
  assert.equal(settings.update({ pm: { effort: 'max' } }).pm.effort, 'max');
  assertRefused(() => settings.update({ pm: { effort: 'turbo' } }), 'effort must be low, medium, high, xhigh or max');
  assert.equal(settings.get().pm.effort, 'max');
});

test('settings: a model change without an effort clears the saved one, so Fable lands on low', (t) => {
  const { settings, cleanup } = makeSettings({ model: 'claude-sonnet-5-5', effort: 'high' });
  t.after(cleanup);
  const next = settings.update({ pm: { model: 'claude-fable-5-2' } });
  assert.equal(next.pm.model, 'claude-fable-5-2');
  assert.equal(next.pm.effort, null);
  assert.equal(effort.effortFor(next.pm.model, next.pm.effort), 'low');
});

test('settings: a model change with its own effort keeps that effort', (t) => {
  const { settings, cleanup } = makeSettings({ model: 'claude-sonnet-5-5', effort: 'high' });
  t.after(cleanup);
  const next = settings.update({ pm: { model: 'claude-fable-5-2', effort: 'medium' } });
  assert.equal(next.pm.effort, 'medium');
});

test('settings: the same model in a patch keeps its effort', (t) => {
  const { settings, cleanup } = makeSettings({ model: 'claude-fable-5-2', effort: 'high' });
  t.after(cleanup);
  assert.equal(settings.update({ pm: { model: 'claude-fable-5-2' } }).pm.effort, 'high');
  assert.equal(settings.update({ ui: { fontSize: 16 } }).pm.effort, 'high');
});
