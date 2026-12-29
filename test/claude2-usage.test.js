'use strict';
// The second Claude account's config folder (scripts/setup-claude2.js): the links, the private folder and --check.
// Temp dirs only. Nothing here reads the real Claude folders in the home folder.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const SETUP = path.join(REPO, 'scripts', 'setup-claude2.js');

const S = { dir: '' };

before(() => {
  S.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude2-test-'));
});

after(() => {
  if (S.dir) fs.rmSync(S.dir, { recursive: true, force: true });
});

test('setup-claude2: links, a private folder, onboarding file, and no credentials', () => {
  const root = fs.mkdtempSync(path.join(S.dir, 'setup-'));
  const a1 = path.join(root, 'acct1');
  const a2 = path.join(root, 'acct2');
  fs.mkdirSync(path.join(a1, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(a1, 'projects'));
  fs.writeFileSync(path.join(a1, 'CLAUDE.md'), 'memory');
  fs.writeFileSync(path.join(a1, 'settings.json'), '{}');
  fs.writeFileSync(path.join(a1, '.credentials.json'), 'secret-one');
  const env = { ...process.env, ANVIL_CLAUDE1_DIR: a1, ANVIL_CLAUDE2_DIR: a2 };
  for (const k of Object.keys(env)) if (k.startsWith('ANVIL_') && k !== 'ANVIL_CLAUDE1_DIR' && k !== 'ANVIL_CLAUDE2_DIR') delete env[k];

  const run = (args = []) => spawnSync(process.execPath, [SETUP, ...args], { env, encoding: 'utf8' });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.ok(fs.lstatSync(path.join(a2, 'CLAUDE.md')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(a2, 'skills')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(a2, 'settings.json')).isSymbolicLink());
  assert.equal(fs.existsSync(path.join(a2, 'projects')), true);
  assert.equal(fs.existsSync(path.join(a2, 'agents')), false, 'not in account 1, not linked');
  assert.equal(fs.existsSync(path.join(a2, '.credentials.json')), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(a2).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(a2, '.claude.json'), 'utf8')), { hasCompletedOnboarding: true });
  assert.equal(fs.readFileSync(path.join(a1, '.credentials.json'), 'utf8'), 'secret-one');
  assert.ok(first.stdout.split('\n').filter(Boolean).length >= 5, 'one line per item');

  // Running again changes nothing and keeps the onboarding file as it is now.
  fs.writeFileSync(path.join(a2, '.claude.json'), '{"mine":true}');
  const second = run();
  assert.equal(second.status, 0);
  assert.match(second.stdout, /ok CLAUDE\.md: already linked/);
  assert.equal(fs.readFileSync(path.join(a2, '.claude.json'), 'utf8'), '{"mine":true}');
  assert.equal(run(['--check']).status, 0);
});

test('setup-claude2: a real file or folder in the way is moved aside, an empty folder is removed', () => {
  const root = fs.mkdtempSync(path.join(S.dir, 'setup-'));
  const a1 = path.join(root, 'acct1');
  const a2 = path.join(root, 'acct2');
  fs.mkdirSync(path.join(a1, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(a1, 'CLAUDE.md'), 'account one');
  fs.mkdirSync(path.join(a2, 'skills'), { recursive: true }); // empty: removed
  fs.writeFileSync(path.join(a2, 'CLAUDE.md'), 'my old notes'); // real file: moved aside
  const env = { ...process.env, ANVIL_CLAUDE1_DIR: a1, ANVIL_CLAUDE2_DIR: a2 };
  const r = spawnSync(process.execPath, [SETUP], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.lstatSync(path.join(a2, 'CLAUDE.md')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(a2, 'skills')).isSymbolicLink());
  const moved = fs.readdirSync(a2).filter((n) => n.startsWith('CLAUDE.md.before-link-'));
  assert.equal(moved.length, 1);
  assert.equal(fs.readFileSync(path.join(a2, moved[0]), 'utf8'), 'my old notes');
});

test('setup-claude2: a folder with files in the way is moved aside, not deleted', () => {
  const root = fs.mkdtempSync(path.join(S.dir, 'setup-'));
  const a1 = path.join(root, 'acct1');
  const a2 = path.join(root, 'acct2');
  fs.mkdirSync(path.join(a1, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(a2, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(a2, 'agents', 'mine.md'), 'keep me');
  const env = { ...process.env, ANVIL_CLAUDE1_DIR: a1, ANVIL_CLAUDE2_DIR: a2 };
  assert.equal(spawnSync(process.execPath, [SETUP], { env, encoding: 'utf8' }).status, 0);
  assert.ok(fs.lstatSync(path.join(a2, 'agents')).isSymbolicLink());
  const moved = fs.readdirSync(a2).find((n) => n.startsWith('agents.before-link-'));
  assert.equal(fs.readFileSync(path.join(a2, moved, 'mine.md'), 'utf8'), 'keep me');
});

test('setup-claude2 --check: exit 1 when a link is gone or points elsewhere', () => {
  const root = fs.mkdtempSync(path.join(S.dir, 'setup-'));
  const a1 = path.join(root, 'acct1');
  const a2 = path.join(root, 'acct2');
  fs.mkdirSync(a1);
  fs.writeFileSync(path.join(a1, 'settings.json'), '{}');
  const env = { ...process.env, ANVIL_CLAUDE1_DIR: a1, ANVIL_CLAUDE2_DIR: a2 };
  const check = () => spawnSync(process.execPath, [SETUP, '--check'], { env, encoding: 'utf8' });
  assert.equal(spawnSync(process.execPath, [SETUP], { env, encoding: 'utf8' }).status, 0);
  assert.equal(check().status, 0);
  fs.unlinkSync(path.join(a2, 'settings.json'));
  fs.writeFileSync(path.join(a2, 'settings.json'), '{"copy":true}');
  const bad = check();
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /BAD settings\.json/);
});
