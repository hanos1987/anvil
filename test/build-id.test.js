'use strict';
// Tests for server/build-id.js: the build id the page checks (GET /api/health, the control websocket's snapshot). It is a
// hash of the renderer's files and the version, so it changes when a file changes and stays the same when nothing does.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildId } = require('../server/build-id.js');

const RENDERER = path.join(__dirname, '..', 'app', 'renderer');

/** A temp folder with these files (name -> text). Removed when the test ends. */
function tree(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-build-id-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  return dir;
}

test('the id is 12 hex characters and the same for the same files', () => {
  const id = buildId(RENDERER, '1.0.0');
  assert.match(id, /^[0-9a-f]{12}$/);
  assert.equal(buildId(RENDERER, '1.0.0'), id);
});

test('a changed file, a new file or a new version gives another id', (t) => {
  const dir = tree(t, { 'a.js': 'one', 'fonts/f.ttf': 'font' });
  const first = buildId(dir, '1.0.0');
  fs.writeFileSync(path.join(dir, 'a.js'), 'two!');
  const edited = buildId(dir, '1.0.0');
  assert.notEqual(edited, first, 'a file that changed');
  fs.writeFileSync(path.join(dir, 'b.js'), '');
  assert.notEqual(buildId(dir, '1.0.0'), edited, 'a new file');
  assert.notEqual(buildId(dir, '1.0.1'), buildId(dir, '1.0.0'), 'a new version');
});

test('a file moved into another folder changes the id; an empty folder still gives one', (t) => {
  const dir = tree(t, { 'x/a.js': 'same' });
  const before = buildId(dir, '1');
  fs.renameSync(path.join(dir, 'x', 'a.js'), path.join(dir, 'a.js'));
  assert.notEqual(buildId(dir, '1'), before);
  const empty = tree(t, {});
  assert.match(buildId(empty, '1'), /^[0-9a-f]{12}$/);
});
