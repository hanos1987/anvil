'use strict';
// Tests for server/roles.js: the owner's role id is 'owner' now. Stored data from older installs still has the older id,
// and it loads as 'owner'. The desktop password check takes owner_said, and the older field name still works.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const roles = require('../server/roles.js');
const store = require('../server/store.js');
const desktop = require('../server/desktop/index.js');

// The older id and the older field name, built here so this file never holds them as literals.
const OLD_ID = ['b', 'e', 'n'].join('');
const OLD_SAID = ['b', 'e', 'n', '_said'].join('');
const T0 = Date.parse('2026-10-28T12:00:00Z');

test('roles: the owner is "owner", and the older id maps to it', () => {
  assert.equal(roles.OWNER, 'owner');
  assert.equal(roles.normalizeRole(OLD_ID), 'owner');
  assert.equal(roles.normalizeRole('owner'), 'owner');
  assert.equal(roles.normalizeRole('pm'), 'pm');
  assert.equal(roles.normalizeRole(undefined), undefined);
});

test('roles: normalizeEntries maps role, by and author fields at any depth, and copies', () => {
  const input = [
    { id: 'e-1', role: OLD_ID, text: `${OLD_ID} wrote this` },
    { id: 'e-2', role: 'pm', text: 'reply', replies: [{ by: OLD_ID, text: 'a reply' }] },
    { id: 'c-1', by: OLD_ID, author: OLD_ID, resolved: false },
  ];
  const before = JSON.stringify(input);
  const out = roles.normalizeEntries(input);
  assert.equal(out[0].role, 'owner');
  assert.equal(out[0].text, `${OLD_ID} wrote this`, 'the text is not touched');
  assert.equal(out[1].role, 'pm');
  assert.equal(out[1].replies[0].by, 'owner');
  assert.equal(out[2].by, 'owner');
  assert.equal(out[2].author, 'owner');
  assert.equal(JSON.stringify(input), before, 'the input is not changed');
  assert.equal(roles.normalizeEntries(null), null);
  assert.equal(roles.normalizeEntries('plain'), 'plain');
});

test('roles: stored JSON and JSON-lines written with the older id load as "owner"', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-roles-'));
  try {
    const jsonFile = path.join(dir, 'pins.json');
    fs.writeFileSync(jsonFile, JSON.stringify({ items: [{ id: 'p-1', role: OLD_ID, by: OLD_ID }] }));
    assert.deepEqual(store.readJson(jsonFile, null).items[0], { id: 'p-1', role: 'owner', by: 'owner' });

    const logFile = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(logFile, [
      JSON.stringify({ id: 'e-1', role: OLD_ID, text: 'hi' }),
      JSON.stringify({ id: 'e-2', role: 'pm', text: 'hello' }),
      '{ torn line',
    ].join('\n') + '\n');
    const tail = store.readJsonlTail(logFile, 10);
    assert.deepEqual(tail.map((e) => e.role), ['owner', 'pm']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('roles: new writes keep "owner" through a save and a load', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-roles-'));
  try {
    const file = path.join(dir, 'chat.json');
    store.writeJson(file, { role: roles.OWNER, by: roles.OWNER });
    assert.deepEqual(store.readJson(file, null), { role: 'owner', by: 'owner' });
    assert.equal(fs.readFileSync(file, 'utf8').includes(OLD_ID), false, 'nothing new is written with the older id');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('roles: the legacy field name is exported under its key, and the desktop password check takes both names', { skip: process.platform === 'win32' && 'Requires Linux desktop control' }, async () => {
  assert.equal(roles.LEGACY_SAID_KEY, OLD_SAID);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-roles-desk-'));
  const transcript = [];
  const ctx = {
    config: { home, env: { ANVIL_DESKTOP: 'on', ANVIL_DESKTOP_USER: 'deskuser' } },
    bus: { emit() {} },
    pm: { transcript: (n) => transcript.slice(-n), showImage: async () => {}, desktopNote: () => {} },
    log: () => {},
  };
  const mod = desktop.create(ctx, { run: async () => ({ stdout: Buffer.alloc(0), stderr: '', code: 0 }), now: () => T0 });
  const route = mod.routes.find((r) => r.method === 'POST' && r.re.test('/api/desktop/type'));
  const type = (body) => route.fn(route.re.exec('/api/desktop/type'), body, new URLSearchParams());
  const secret = ['hunter2', 'SECRET'].join('-');
  try {
    // A transcript entry as store.readJsonlTail returns it: the owner's line stored with the older id
    transcript.push(...roles.normalizeEntries([{ id: 'e-1', role: OLD_ID, text: 'Please log in: my password is hunter2', ts: new Date(T0 - 60000).toISOString() }]));
    await assert.rejects(type({ text: secret, password: true, owner_said: 'short' }), (e) => e.status === 403);
    await type({ text: secret, password: true, owner_said: 'log in: my password' });
    await assert.rejects(type({ text: secret, password: true, [OLD_SAID]: 'nothing like it' }), (e) => e.status === 403);
    await type({ text: secret, password: true, [OLD_SAID]: 'log in: my password' });
  } finally {
    mod.shutdown();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
