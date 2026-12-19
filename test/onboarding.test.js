'use strict';
// Tests for the first-run note of the PM (server/prompts/onboarding.md) and the owner's name: the order the name comes from
// (ANVIL_OWNER_NAME, the local file, settings.owner.name, then "the owner"), settings.owner.name, and the set_owner_name route.
// The PM's argv comes from the test-only fake claude (test/fixtures/pm-argv.js); nothing touches /var/lib/anvil or the real claude.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const local = require('../server/local.js');
const memory = require('../server/pm-memory.js');
const settingsModule = require('../server/settings.js');
const promptTemplate = require('../server/prompt-template.js');
const { pmArgv, REPO } = require('./fixtures/pm-argv.js');
const { bootServer } = require('./fixtures/server-boot.js');

const ONBOARDING = path.join(REPO, 'server', 'prompts', 'onboarding.md');
const promptOf = (argv) => argv[argv.indexOf('--append-system-prompt') + 1];

/** Runs fn with ANVIL_PM_MEMORY_DIR set to a fresh folder, and returns what fn returns plus the folder. */
async function withMemoryDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-onboard-mem-'));
  const before = process.env.ANVIL_PM_MEMORY_DIR;
  process.env.ANVIL_PM_MEMORY_DIR = dir;
  try {
    return await fn(dir);
  } finally {
    if (before === undefined) delete process.env.ANVIL_PM_MEMORY_DIR;
    else process.env.ANVIL_PM_MEMORY_DIR = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the onboarding note is in the PM prompt once setup is done and the memory is empty', async () => {
  await withMemoryDir(async () => {
    const argv = await pmArgv({ settings: { setup: { done: true } } });
    assert.match(promptOf(argv), /First run: getting to know/);
  });
});

test('no onboarding note before setup is done, even with an empty memory', async () => {
  await withMemoryDir(async () => {
    const argv = await pmArgv({ settings: { setup: { done: false } } });
    assert.equal(promptOf(argv).includes('First run: getting to know'), false);
    const none = await pmArgv({ settings: {} });
    assert.equal(promptOf(none).includes('First run: getting to know'), false);
  });
});

test('the onboarding note is gone once the memory has a note', async () => {
  await withMemoryDir(async (dir) => {
    memory.save(dir, {
      name: 'owner-prefers-short-replies', title: 'Short replies', description: 'Replies are short', type: 'user', body: 'Short replies.',
    });
    const argv = await pmArgv({ settings: { setup: { done: true } } });
    assert.equal(promptOf(argv).includes('First run: getting to know'), false);
  });
});

test('the onboarding note is a short generic note that names the memory and name tools and the five questions', () => {
  const text = promptTemplate.renderFile(ONBOARDING, { ANVIL_OWNER_NAME: 'Sam' });
  assert.equal(text.includes('{{'), false, 'every placeholder is filled in');
  for (const word of ['set_owner_name', 'memory_save', 'name', 'what they work on', 'replies', 'folders']) assert.ok(text.includes(word), word);
  assert.ok(text.split('\n').filter((l) => /^\d\. /.test(l)).length === 5);
  assert.ok(text.length < 2000, 'short');
});

test('ownerName order: ANVIL_OWNER_NAME, then the local file, then settings.owner.name, then "the owner"', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-onboard-name-'));
  try {
    const file = path.join(dir, 'local.json');
    fs.writeFileSync(file, JSON.stringify({ ownerName: 'FromFile' }));
    const none = { ANVIL_LOCAL_FILE: path.join(dir, 'missing.json') };
    local.rememberOwnerName('FromSettings');
    assert.equal(local.ownerName(none), 'FromSettings');
    assert.equal(local.ownerName({ ANVIL_LOCAL_FILE: file }), 'FromFile');
    assert.equal(local.ownerName({ ANVIL_LOCAL_FILE: file, ANVIL_OWNER_NAME: 'FromEnv' }), 'FromEnv');
    assert.equal(local.ownerLabel(none), 'FromSettings');
    local.rememberOwnerName('');
    assert.equal(local.ownerName(none), 'the owner');
    assert.equal(local.ownerLabel(none), 'Owner');
  } finally {
    local.rememberOwnerName(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('settings.owner.name: trimmed and saved, read back by ownerName, cleared with an empty name; bad names are refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-onboard-settings-'));
  const env = { ANVIL_LOCAL_FILE: path.join(dir, 'missing.json') };
  const oldFile = process.env.ANVIL_LOCAL_FILE;
  process.env.ANVIL_LOCAL_FILE = env.ANVIL_LOCAL_FILE;
  try {
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    const s = settingsModule.create({ config: { home }, bus: { emit() {} } });
    assert.equal(s.get().owner.name, '');
    s.update({ owner: { name: '  Ada  ' } });
    assert.equal(s.get().owner.name, 'Ada');
    assert.equal(local.ownerName(env), 'Ada');
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
    assert.equal(saved.owner.name, 'Ada');
    assert.throws(() => s.update({ owner: { name: 'bad [name]' } }), (e) => e.status === 400);
    assert.throws(() => s.update({ owner: { name: 'x'.repeat(61) } }), (e) => e.status === 400);
    s.update({ owner: { name: '' } });
    assert.equal(local.ownerName(env), 'the owner');
  } finally {
    if (oldFile === undefined) delete process.env.ANVIL_LOCAL_FILE;
    else process.env.ANVIL_LOCAL_FILE = oldFile;
    local.rememberOwnerName(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/owner/name saves the name and answers with the name Anvil uses; a bad body is 400', async (t) => {
  const srv = await bootServer({});
  t.after(() => srv.close());
  const ok = await srv.api('POST', '/api/owner/name', { name: 'Ada' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.name, 'Ada');
  const saved = JSON.parse(fs.readFileSync(path.join(srv.home, 'settings.json'), 'utf8'));
  assert.equal(saved.owner.name, 'Ada');
  assert.equal((await srv.api('POST', '/api/owner/name', { name: 42 })).status, 400);
  assert.equal((await srv.api('POST', '/api/owner/name', {})).status, 400);
  local.rememberOwnerName(null);
});
