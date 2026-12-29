'use strict';
// Tests for the local settings file (server/local.js): the read and its checks, the env block (the real environment wins),
// the settings defaults, the owner's name for sentences and labels, and the prompts folder. Each test writes its own file under
// a temp folder, and passes its own env, so nothing reads the real /etc/anvil/local.json.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const local = require('../server/local.js');

const FIXTURE = path.join(__dirname, 'fixtures', 'local.json');

/** A temp folder with a local file holding the given text (or no file when text is null). Returns { dir, file, env }. */
function withFile(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-local-'));
  const file = path.join(dir, 'local.json');
  if (text !== null) fs.writeFileSync(file, text);
  return { dir, file, env: { ANVIL_LOCAL_FILE: file } };
}

/** The env of a run with no local file at all. */
const NONE = { ANVIL_LOCAL_FILE: '/nonexistent-anvil-local' };

test('file: ANVIL_LOCAL_FILE, else /etc/anvil/local.json', () => {
  assert.equal(local.file({ ANVIL_LOCAL_FILE: '/x/y.json' }), '/x/y.json');
  assert.equal(local.file({}), require('../server/paths').PATHS.localFile);
});

test('read: a missing file gives {}', () => {
  assert.deepEqual(local.read(NONE), {});
});

test('read: the fixture is read as written', () => {
  assert.deepEqual(local.read({ ANVIL_LOCAL_FILE: FIXTURE }), { _comment: 'Test fixture for the local settings file: generic values only.', ownerName: 'Sam' });
});

test('read: bad JSON throws, and the message names the file', () => {
  const t = withFile('{ "ownerName": ');
  try {
    assert.throws(() => local.read(t.env), (err) => err.message.includes(t.file) && /not valid JSON/.test(err.message));
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('read: the top level must be an object, and unknown keys are refused by name', () => {
  for (const [text, why] of [['[]', 'top level'], ['"Sam"', 'top level'], ['{"ownerNam": "Sam"}', 'ownerNam']]) {
    const t = withFile(text);
    try {
      assert.throws(() => local.read(t.env), (err) => err.message.includes(t.file) && err.message.includes(why), text);
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  }
});

test('read: keys starting with "_" are comments and pass', () => {
  const t = withFile('{"_note": "anything", "ownerName": "Sam"}');
  try {
    assert.equal(local.ownerName(t.env), 'Sam');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('read: env keys must start with ANVIL_, and values must be a string, number or boolean', () => {
  const bad = [
    ['{"env": {"HOME": "/x"}}', 'HOME'],
    ['{"env": {"ANVIL_X": ["a"]}}', 'ANVIL_X'],
    ['{"env": {"ANVIL_X": null}}', 'ANVIL_X'],
    ['{"env": []}', 'env'],
  ];
  for (const [text, named] of bad) {
    const t = withFile(text);
    try {
      assert.throws(() => local.read(t.env), (err) => err.message.includes(t.file) && err.message.includes(named), text);
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  }
});

test('applyEnv: the file fills keys the real environment does not set, and the real environment wins', () => {
  const t = withFile('{"env": {"ANVIL_DESKTOP": "on", "ANVIL_LOCAL_PORT": 8816, "ANVIL_PM_ANTHROPIC_BASE_URL": "http://127.0.0.1:1", "ANVIL_FLAG": true}}');
  try {
    const env = { ...t.env, ANVIL_DESKTOP: 'off' };
    const out = local.applyEnv(env);
    assert.equal(out, env, 'returns the env it was given');
    assert.equal(env.ANVIL_DESKTOP, 'off', 'the real environment wins');
    assert.equal(env.ANVIL_LOCAL_PORT, '8816', 'a number is stored as a string');
    assert.equal(env.ANVIL_PM_ANTHROPIC_BASE_URL, 'http://127.0.0.1:1');
    assert.equal(env.ANVIL_FLAG, 'true', 'a boolean is stored as a string');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('applyEnv: with no file, the env is unchanged', () => {
  const env = { ...NONE, ANVIL_DESKTOP: 'off' };
  local.applyEnv(env);
  assert.deepEqual(env, { ...NONE, ANVIL_DESKTOP: 'off' });
});

test('settingsDefaults: the file object is returned as given, or {} without one', () => {
  const t = withFile('{"settingsDefaults": {"pm": {"model": "claude-sonnet-5-5"}, "voice": {"on": true}}}');
  try {
    assert.deepEqual(local.settingsDefaults(t.env), { pm: { model: 'claude-sonnet-5-5' }, voice: { on: true } });
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
  assert.deepEqual(local.settingsDefaults(NONE), {});
});

test('settingsDefaults must be an object', () => {
  const t = withFile('{"settingsDefaults": "pm"}');
  try {
    assert.throws(() => local.settingsDefaults(t.env), (err) => err.message.includes(t.file) && err.message.includes('settingsDefaults'));
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('ownerName: ANVIL_OWNER_NAME first, then the file, then "the owner"', () => {
  const t = withFile('{"ownerName": "Sam"}');
  try {
    assert.equal(local.ownerName({ ...t.env, ANVIL_OWNER_NAME: '  Kim ' }), 'Kim', 'the env wins, trimmed');
    assert.equal(local.ownerName(t.env), 'Sam', 'the file is next');
    assert.equal(local.ownerName({ ...t.env, ANVIL_OWNER_NAME: '   ' }), 'Sam', 'a blank env name counts as unset');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
  assert.equal(local.ownerName(NONE), 'the owner');
});

test('ownerLabel: the same name, or "Owner" when no name is set', () => {
  const t = withFile('{"ownerName": "Sam"}');
  try {
    assert.equal(local.ownerLabel(t.env), 'Sam');
    assert.equal(local.ownerLabel({ ...t.env, ANVIL_OWNER_NAME: 'Kim' }), 'Kim');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
  assert.equal(local.ownerLabel(NONE), 'Owner');
});

test('ownerVocative: ", <name>" when a name is set, "" when none is set', () => {
  const t = withFile('{"ownerName": "Sam"}');
  try {
    assert.equal(local.ownerVocative(t.env), ', Sam');
    assert.equal(local.ownerVocative({ ...t.env, ANVIL_OWNER_NAME: 'Kim' }), ', Kim');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
  assert.equal(local.ownerVocative(NONE), '', 'no name: no vocative, so the default "the owner" never reads as a name');
  assert.equal(local.ownerVocative({ ...NONE, ANVIL_OWNER_NAME: '   ' }), '', 'a blank name counts as unset');
});

test('ownerName: a name must be trimmed, non-empty and at most 60 characters', () => {
  for (const text of ['{"ownerName": " Sam"}', '{"ownerName": ""}', `{"ownerName": "${'x'.repeat(61)}"}`, '{"ownerName": 7}']) {
    const t = withFile(text);
    try {
      assert.throws(() => local.ownerName(t.env), (err) => err.message.includes(t.file) && err.message.includes('ownerName'), text);
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  }
  const t = withFile(`{"ownerName": "${'x'.repeat(60)}"}`);
  try {
    assert.equal(local.ownerName(t.env).length, 60, 'exactly 60 is fine');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('promptsDir: ANVIL_PROMPTS_DIR, then the file, then /etc/anvil/prompts', () => {
  const t = withFile('{"promptsDir": "/srv/anvil-notes"}');
  try {
    assert.equal(local.promptsDir({ ...t.env, ANVIL_PROMPTS_DIR: '/tmp/x' }), '/tmp/x', 'the env wins');
    assert.equal(local.promptsDir(t.env), '/srv/anvil-notes', 'the file is next');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
  assert.equal(local.promptsDir(NONE), require('../server/paths').PATHS.promptsDir);
});

test('promptsDir must be an absolute path', () => {
  const t = withFile('{"promptsDir": "notes/prompts"}');
  try {
    assert.throws(() => local.promptsDir(t.env), (err) => err.message.includes('promptsDir'));
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('there is no setting for the Claude usage: "claudeUsage" is refused like any key Anvil does not know', () => {
  const t = withFile('{"claudeUsage": true}');
  try {
    assert.throws(() => local.read(t.env), /claudeUsage/);
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});
