'use strict';
// Unit tests for parseChoice in server/agent-choice.js: reading Claude Code's menus (permission yes or no, the folder
// trust question, a numbered list) from a captured screen. No tmux: the screens are written out here.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseChoice } = require('../server/agent-choice.js');

const RULE = '─'.repeat(56);

// The input box as claude draws it when no menu is up: a rule, the prompt line, a rule, and the status line.
const inputBox = [RULE, '❯ ', RULE, '  ⏵⏵ auto mode on (shift+tab to cycle)'];

test('parseChoice: the permission menu, with the first option highlighted', () => {
  const screen = [
    ' Bash command',
    '   rm -rf build',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. Yes, and don\'t ask again for rm commands in /opt/x',
    '   3. No, and tell Claude what to do differently (esc)',
  ].join('\n');
  assert.deepEqual(parseChoice(screen), {
    question: 'Do you want to proceed?',
    options: [
      { n: 1, label: 'Yes' },
      { n: 2, label: 'Yes, and don\'t ask again for rm commands in /opt/x' },
      { n: 3, label: 'No, and tell Claude what to do differently (esc)' },
    ],
    selected: 1,
  });
});

test('parseChoice: the same menu inside box borders, with the trailing border taken off', () => {
  const screen = [
    '│ Bash command                                     │',
    '│   rm -rf build                                   │',
    '│ Do you want to proceed?                          │',
    '│ ❯ 1. Yes                                         │',
    '│   2. Yes, and don\'t ask again for rm commands     │',
    '│   3. No, and tell Claude what to do differently   │',
  ].join('\n');
  assert.deepEqual(parseChoice(screen), {
    question: 'Do you want to proceed?',
    options: [
      { n: 1, label: 'Yes' },
      { n: 2, label: 'Yes, and don\'t ask again for rm commands' },
      { n: 3, label: 'No, and tell Claude what to do differently' },
    ],
    selected: 1,
  });
});

test('parseChoice: the folder trust screen', () => {
  const screen = [
    ' Quick safety check: Is this a project you created or one you trust?',
    '',
    ' ❯ 1. Yes, I trust this folder',
    '   2. No, exit',
    '',
    ' Enter to confirm · Esc to cancel',
  ].join('\n');
  assert.deepEqual(parseChoice(screen), {
    question: 'Quick safety check: Is this a project you created or one you trust?',
    options: [
      { n: 1, label: 'Yes, I trust this folder' },
      { n: 2, label: 'No, exit' },
    ],
    selected: 1,
  });
});

test('parseChoice: the second option highlighted is the selected one', () => {
  const screen = [
    ' Do you want to make this edit to notes.md?',
    '   1. Yes',
    ' ❯ 2. No',
    '   3. No, and tell Claude what to do differently (esc)',
  ].join('\n');
  const choice = parseChoice(screen);
  assert.equal(choice.selected, 2);
  assert.equal(choice.question, 'Do you want to make this edit to notes.md?');
  assert.deepEqual(choice.options.map((o) => o.label), ['Yes', 'No', 'No, and tell Claude what to do differently (esc)']);
});

test('parseChoice: the input box alone is no menu', () => {
  assert.equal(parseChoice(['fake-claude ready', '', ...inputBox].join('\n')), null);
  assert.equal(parseChoice(['', ...inputBox].join('\n')), null);
});

test('parseChoice: a numbered list in the agent output, followed by the input box, is no menu', () => {
  const screen = [
    'Here is the plan:',
    '1. Install the dependencies',
    '2. Run the tests',
    '3. Open a pull request',
    ...inputBox,
  ].join('\n');
  assert.equal(parseChoice(screen), null);
});

test('parseChoice: numbered options with no highlighted one are no menu', () => {
  const screen = [
    ' Do you want to proceed?',
    '   1. Yes',
    '   2. No',
  ].join('\n');
  assert.equal(parseChoice(screen), null);
});

test('parseChoice: options must count up from 1 and there must be two or more', () => {
  assert.equal(parseChoice(' Pick one\n ❯ 1. Only one'), null);
  assert.equal(parseChoice(' Pick one\n ❯ 2. Two\n   3. Three'), null);
});

test('parseChoice: an empty screen, or none given, is no menu', () => {
  assert.equal(parseChoice(''), null);
  assert.equal(parseChoice(undefined), null);
});

test('parseChoice: the real trust screen, with unnumbered options (No, exit first) and a footer', () => {
  const screen = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-trust-screen.txt'), 'utf8');
  assert.deepEqual(parseChoice(screen), {
    question: 'Quick safety check: Is this a project you created or one you trust?',
    options: [
      { n: 1, label: 'No, exit' },
      { n: 2, label: 'Yes, I trust this folder' },
    ],
    selected: 1,
  });
});

test('parseChoice: unnumbered options are a menu only with a footer under them', () => {
  const options = [' ❯ No, exit', '   Yes, I trust this folder'];
  assert.equal(parseChoice([' Is this a project you trust?', '', ...options].join('\n')), null, 'no footer');
  assert.equal(parseChoice([' Is this a project you trust?', '', ...options, '', ' Enter to confirm · Esc to cancel'].join('\n'))
    .options.length, 2, 'blank lines allowed before the footer');
  assert.equal(parseChoice([' Is this a project you trust?', ...options, ' Some other line'].join('\n')), null, 'a footer must follow');
});

test('parseChoice: unnumbered options with no highlighted one, or at different columns, are no menu', () => {
  assert.equal(parseChoice(['   No, exit', '   Yes, I trust this folder', '', ' Esc to cancel'].join('\n')), null, 'no mark');
  assert.equal(parseChoice([' ❯ No, exit', '    Yes, I trust this folder', '', ' Esc to cancel'].join('\n')), null, 'columns differ');
  assert.equal(parseChoice([' ❯ Only one', '', ' Esc to cancel'].join('\n')), null, 'one option is not a menu');
});

test('parseChoice: an unnumbered question without a "?" is the nearest line above', () => {
  const screen = [' Pick the editor for this folder', '', ' ❯ Vim', '   Emacs', '', ' Enter to confirm · Esc to cancel'].join('\n');
  assert.equal(parseChoice(screen).question, 'Pick the editor for this folder');
});
