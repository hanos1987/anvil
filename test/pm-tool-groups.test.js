'use strict';
// Tests for the summary of a run of tool chips in the PM chat (app/renderer/pm.js, P.toolSummary and P.toolName). Both are
// pure: they read only their arguments, so this loads the real file in a node:vm context with a stub window and calls them
// with plain values. The drawing of the run is checked in test/e2e/ui.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', 'pm.js'), 'utf8');
const ctx = { window: { A: {} } };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', 'owner-role.js'), 'utf8'), ctx); // the owner's rows (A.isOwnerRole)
vm.runInContext(src, ctx);
const { toolSummary, toolName } = ctx.window.A.pm;

test('the summary functions load without a DOM', () => {
  assert.equal(typeof toolSummary, 'function', 'toolSummary is there');
  assert.equal(typeof toolName, 'function', 'toolName is there');
});

test('a run of fewer than two chips has no summary', () => {
  assert.equal(toolSummary([], false), '', 'no chips');
  assert.equal(toolSummary(['Read'], false), '', 'one chip');
  assert.equal(toolSummary(['Read'], true), '', 'one chip while live');
});

test('the total comes first, then each name with its count; ×N only past one', () => {
  assert.equal(toolSummary(['Read', 'Bash'], false), '2 steps: Read, Bash');
  assert.equal(toolSummary(['Bash', 'Bash', 'Read'], false), '3 steps: Bash ×2, Read');
});

test('names are listed in the order each first came, not sorted', () => {
  const names = ['doc_create', ...Array(15).fill('doc_add_block'), 'Read'];
  assert.equal(toolSummary(names, false), '17 steps: doc_create, doc_add_block ×15, Read');
  assert.equal(toolSummary(['Read', 'doc_create', 'Read'], false), '3 steps: Read ×2, doc_create');
});

test('while live, the summary shows the newest step instead of the counts', () => {
  assert.equal(toolSummary(['doc_create', 'doc_add_block', 'doc_add_block'], true), '3 steps: … doc_add_block');
  assert.equal(toolSummary(['Read', 'Edit'], true), '2 steps: … Edit');
});

test('the name is the first word of the label; the mcp__ prefix is dropped', () => {
  assert.equal(toolName({ text: 'Read /opt/x.md', tool: { name: 'Read' } }), 'Read', 'a path after the name is not part of it');
  assert.equal(toolName({ text: 'mcp__anvil__list_agents', tool: { name: 'mcp__anvil__list_agents' } }), 'list_agents');
  assert.equal(toolName({ text: 'mcp__claude_ai_Wrappit__list_pages' }), 'list_pages', 'a name with single underscores keeps them');
  assert.equal(toolName({ tool: { name: 'Bash' } }), 'Bash', 'no label: the tool name is used');
  assert.equal(toolName({ text: '   ' }), 'tool', 'an empty label is called tool');
  assert.equal(toolName({}), 'tool', 'no label and no tool');
});
