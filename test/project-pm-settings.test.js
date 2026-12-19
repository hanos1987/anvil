'use strict';
// The project PM pilot settings (pm.projectPms, pm.projectPmProjects, pm.projectPmDocTrees, pm.projectPmModel and
// pm.projectPmIdleMinutes): their defaults, the good values that are saved, and the bad values that are refused with status 400.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const settings = require('../server/settings');

// A fresh settings store in its own data folder, so nothing from the real Anvil is read or written.
function fresh() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-project-pm-settings-'));
  return settings.create({ config: { home }, bus: new EventEmitter() });
}

// Asserts that update refuses a patch with status 400 and the exact message.
function refuses(s, patch, message) {
  assert.throws(
    () => s.update(patch),
    (e) => e.status === 400 && e.message === message,
    `refused: ${JSON.stringify(patch)}`,
  );
}

test('the project PM pilot is off by default, with the other defaults set', () => {
  const pm = settings.DEFAULTS.pm;
  assert.equal(pm.projectPms, false);
  assert.deepEqual(pm.projectPmProjects, []);
  assert.equal(pm.projectPmDocTrees, true);
  assert.equal(pm.projectPmModel, 'claude-sonnet-5-5');
  assert.equal(pm.projectPmIdleMinutes, 15);
  const saved = fresh().get().pm;
  assert.equal(saved.projectPms, false);
  assert.deepEqual(saved.projectPmProjects, []);
  assert.equal(saved.projectPmDocTrees, true);
  assert.equal(saved.projectPmModel, 'claude-sonnet-5-5');
  assert.equal(saved.projectPmIdleMinutes, 15);
  assert.equal(saved.drivingVoice, 'main-only', 'the existing defaults are unchanged');
});

test('pm.projectPms saves true and false', () => {
  const s = fresh();
  assert.equal(s.update({ pm: { projectPms: true } }).pm.projectPms, true);
  assert.equal(s.get().pm.projectPms, true);
  assert.equal(s.update({ pm: { projectPms: false } }).pm.projectPms, false);
});

test('pm.projectPms refuses anything but true or false with status 400', () => {
  const s = fresh();
  for (const bad of ['on', 1, 0, null, []]) {
    refuses(s, { pm: { projectPms: bad } }, 'pm.projectPms must be true or false');
  }
  assert.equal(s.get().pm.projectPms, false, 'the saved value is kept');
});

test('pm.projectPmProjects saves a list of names, trimmed', () => {
  const s = fresh();
  assert.deepEqual(s.update({ pm: { projectPmProjects: [' demo-city ', 'city-demo'] } }).pm.projectPmProjects, ['demo-city', 'city-demo']);
  assert.deepEqual(s.get().pm.projectPmProjects, ['demo-city', 'city-demo']);
  assert.deepEqual(s.update({ pm: { projectPmProjects: [] } }).pm.projectPmProjects, [], 'an empty list is fine');
});

test('pm.projectPmProjects refuses duplicates, empty names, and the wrong shape with status 400', () => {
  const s = fresh();
  s.update({ pm: { projectPmProjects: ['demo-city'] } });
  const message = 'pm.projectPmProjects must be a list of unique, non-empty project names';
  for (const bad of [['a', 'a'], ['a', ' a '], [''], ['  '], ['ok', ''], 'demo-city', 5, null, [5], [null]]) {
    refuses(s, { pm: { projectPmProjects: bad } }, message);
  }
  assert.deepEqual(s.get().pm.projectPmProjects, ['demo-city'], 'the saved list is kept');
});

test('pm.projectPmDocTrees saves true and false', () => {
  const s = fresh();
  assert.equal(s.update({ pm: { projectPmDocTrees: false } }).pm.projectPmDocTrees, false);
  assert.equal(s.get().pm.projectPmDocTrees, false);
  assert.equal(s.update({ pm: { projectPmDocTrees: true } }).pm.projectPmDocTrees, true);
});

test('pm.projectPmDocTrees refuses anything but true or false with status 400', () => {
  const s = fresh();
  for (const bad of ['yes', 1, null]) {
    refuses(s, { pm: { projectPmDocTrees: bad } }, 'pm.projectPmDocTrees must be true or false');
  }
  assert.equal(s.get().pm.projectPmDocTrees, true, 'the saved value is kept');
});

test('pm.projectPmModel saves a model name, trimmed', () => {
  const s = fresh();
  assert.equal(s.update({ pm: { projectPmModel: 'claude-opus-5-5' } }).pm.projectPmModel, 'claude-opus-5-5');
  assert.equal(s.update({ pm: { projectPmModel: ' claude-haiku-5-5 ' } }).pm.projectPmModel, 'claude-haiku-5-5');
  assert.equal(s.get().pm.projectPmModel, 'claude-haiku-5-5');
});

test('pm.projectPmModel refuses empty names, opencode and agy models and non-strings with status 400', () => {
  const s = fresh();
  const message = 'pm.projectPmModel must be a model name that does not start with opencode/, agy/, codex/, muse/, claude2/ or local/';
  for (const bad of ['', '   ', 'opencode/glm-5.3-flash-free', ' opencode/glm-5.3-flash-free', 'agy/gemini-4-carbon-medium', null, 5]) {
    refuses(s, { pm: { projectPmModel: bad } }, message);
  }
  assert.equal(s.get().pm.projectPmModel, 'claude-sonnet-5-5', 'the saved value is kept');
});

test('pm.projectPmIdleMinutes saves numbers from 1 to 1440', () => {
  const s = fresh();
  for (const good of [1, 15, 2.5, 1440]) {
    assert.equal(s.update({ pm: { projectPmIdleMinutes: good } }).pm.projectPmIdleMinutes, good, `saved: ${good}`);
  }
});

test('pm.projectPmIdleMinutes refuses numbers outside 1 to 1440, and non-numbers, with status 400', () => {
  const s = fresh();
  const message = 'pm.projectPmIdleMinutes must be a number from 1 to 1440';
  for (const bad of [0, -5, 0.5, 1441, NaN, Infinity, '15', null, true]) {
    refuses(s, { pm: { projectPmIdleMinutes: bad } }, message);
  }
  assert.equal(s.get().pm.projectPmIdleMinutes, 15, 'the saved value is kept');
});

test('the project PM settings save together in one patch, and a refused patch saves nothing', () => {
  const s = fresh();
  const saved = s.update({
    pm: { projectPms: true, projectPmProjects: [' demo '], projectPmDocTrees: false, projectPmModel: 'claude-opus-5-5', projectPmIdleMinutes: 30 },
  }).pm;
  assert.equal(saved.projectPms, true);
  assert.deepEqual(saved.projectPmProjects, ['demo']);
  assert.equal(saved.projectPmDocTrees, false);
  assert.equal(saved.projectPmModel, 'claude-opus-5-5');
  assert.equal(saved.projectPmIdleMinutes, 30);
  refuses(s, { pm: { projectPms: false, projectPmIdleMinutes: 0 } }, 'pm.projectPmIdleMinutes must be a number from 1 to 1440');
  assert.equal(s.get().pm.projectPms, true, 'the refused patch changed nothing');
});

test('the local model is a PM model, and project PMs and carrier models refuse it', () => {
  const { PM_MODELS } = settings;
  assert.ok(PM_MODELS.includes('local/qwen4-35b-a3b'), 'the id is in PM_MODELS');
  const s = fresh();
  refuses(s, { pm: { projectPmModel: 'local/qwen4-35b-a3b' } }, 'pm.projectPmModel must be a model name that does not start with opencode/, agy/, codex/, muse/, claude2/ or local/');
  assert.equal(s.get().pm.projectPmModel, 'claude-sonnet-5-5', 'the saved project model is kept');
  assert.throws(() => s.update({ agents: { carrierModels: { local: 'local/qwen4-35b-a3b' } } }), (e) => e.status === 400);
});

test('pm.local.idleMinutes defaults to 20 and saves numbers from 1 to 240', () => {
  assert.deepEqual(settings.DEFAULTS.pm.local, { idleMinutes: 20 });
  const s = fresh();
  assert.equal(s.get().pm.local.idleMinutes, 20);
  for (const good of [1, 20, 2.5, 240]) {
    assert.equal(s.update({ pm: { local: { idleMinutes: good } } }).pm.local.idleMinutes, good, `saved: ${good}`);
  }
  // A patch with no idle minutes keeps the saved value.
  assert.equal(s.update({ pm: { local: {} } }).pm.local.idleMinutes, 240);
  for (const bad of [0, 241, -1, '20', null, Number.NaN]) {
    refuses(s, { pm: { local: { idleMinutes: bad } } }, 'pm.local.idleMinutes must be a number from 1 to 240');
  }
  refuses(s, { pm: { local: 'soon' } }, 'pm.local must be an object');
  assert.equal(s.get().pm.local.idleMinutes, 240, 'the saved value is kept after a refusal');
});
