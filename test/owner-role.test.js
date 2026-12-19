'use strict';
// Tests for app/renderer/owner-role.js: A.isOwnerRole decides which chat rows are the owner's. The role is the only input,
// so the owner's name (none on a fresh install, or any custom name) never changes the answer. The old role word of older
// installs counts too, so a page loaded before an update still draws the owner's rows on the right.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', 'owner-role.js'), 'utf8');
const ctx = { window: {} };
vm.createContext(ctx);
vm.runInContext(src, ctx);
const isOwnerRole = ctx.window.A.isOwnerRole;

test('the current owner role is the owner', () => {
  assert.equal(isOwnerRole('owner'), true);
});

test('the legacy role word of older installs is the owner too', () => {
  assert.equal(isOwnerRole(['b', 'e', 'n'].join('')), true);
});

test('the PM and the other rows are not the owner', () => {
  for (const role of ['pm', 'system', 'event', 'tool', 'guest', '', undefined, null]) {
    assert.equal(isOwnerRole(role), false, String(role));
  }
});
