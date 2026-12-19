'use strict';
// Unit tests for promptBoxText in server/tmux.js: reading the text in Claude Code's input box from a captured screen.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { promptBoxText } = require('../server/tmux.js');

const RULE = '─'.repeat(56);

// A captured screen like claude's: a spinner line above, the input box between two rules, the status line below.
const screen = (...boxLines) => [
  '✶ Percolating… (36s · ↓ 2.2k tokens · thought for 4s)',
  '',
  RULE,
  ...boxLines,
  RULE,
  '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← 8 agents',
].join('\n');

test('promptBoxText: an empty box gives an empty string', () => {
  assert.equal(promptBoxText(screen('❯ ')), '');
  assert.equal(promptBoxText(screen('❯')), '');
});

test('promptBoxText: typed text, without the prompt sign and spaces', () => {
  assert.equal(promptBoxText(screen('❯ fix the login bug')), 'fix the login bug');
});

test('promptBoxText: a long paste shows its placeholder', () => {
  assert.equal(promptBoxText(screen('❯ [Pasted text #1 +40 lines]')), '[Pasted text #1 +40 lines]');
});

test('promptBoxText: a box with several lines is joined with newlines', () => {
  assert.equal(
    promptBoxText(screen('❯ first line of the note', '  and the second line wraps here')),
    'first line of the note\nand the second line wraps here',
  );
});

test('promptBoxText: no box on screen gives null', () => {
  assert.equal(promptBoxText('fake-claude ready\n> '), null);
  assert.equal(promptBoxText(''), null);
  assert.equal(promptBoxText(undefined), null);
  // One rule is not a box, and a rule with words in it is not a rule.
  assert.equal(promptBoxText(`text\n${RULE}\n❯ x`), null);
  assert.equal(promptBoxText(`── Title ${'─'.repeat(30)}\n❯ x\n${'─'.repeat(30)} Title ──`), null);
  // Fewer than 20 dashes is not a rule.
  assert.equal(promptBoxText(`${'─'.repeat(19)}\n❯ x\n${'─'.repeat(19)}`), null);
});

test('promptBoxText: a permission menu drawn between the rules is not an input box', () => {
  // The question is the first line, so there is no input prompt in the box.
  assert.equal(
    promptBoxText(screen('Do you want to proceed?', '❯ 1. Yes', "  2. Yes, and don't ask again", '  3. No')),
    null,
  );
  // Even with the highlighted option first, two numbered options make it a menu.
  assert.equal(promptBoxText(screen('❯ 1. Yes', "  2. Yes, and don't ask again", '  3. No')), null);
  assert.equal(promptBoxText(screen('❯ 1. Yes', '  2. No')), null);
});

test('promptBoxText: a box whose first line has no prompt sign is not an input box', () => {
  assert.equal(promptBoxText(screen('some text', '  more text')), null);
  assert.equal(promptBoxText(screen('Enter to confirm · Esc to cancel')), null);
});

test('promptBoxText: a single numbered line after the prompt is still typed text', () => {
  assert.equal(promptBoxText(screen('❯ 1. do the thing')), '1. do the thing');
});

test('promptBoxText: the last box on the screen is the one read', () => {
  const earlier = screen('❯ an old message');
  assert.equal(promptBoxText(`${earlier}\nclaude says something\n${screen('❯ the live one')}`), 'the live one');
});

test('promptBoxText: agy input box uses ">" and treats mode hints as empty', () => {
  assert.equal(promptBoxText(screen('> ')), '');
  assert.equal(promptBoxText(screen('>')), '');
  assert.equal(promptBoxText(screen('> Accept-edits mode: file edits auto-approved (shift+tab to cycle)')), '');
  assert.equal(promptBoxText(screen('> Plan mode: research & plan only (shift+tab to cycle)')), '');
  assert.equal(promptBoxText(screen('> Auto mode: commands run in sandbox (shift+tab to cycle)')), '');
  assert.equal(promptBoxText(screen('> fix the worker')), 'fix the worker');
  assert.equal(promptBoxText(screen('> line one', '  line two')), 'line one\nline two');
  // A numbered menu with '>' is still a menu, never typed text.
  assert.equal(promptBoxText(screen('> 1. Yes', '  2. No')), null);
});
