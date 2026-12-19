'use strict';
// Tests for server/agent-read.js: the compact read_agent text the PM gets (bin/anvil-mcp).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { formatRead } = require('../server/agent-read');

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const agent = (over = {}) => ({
  name: 'agent-1', status: 'working', model: 'claude-opus-5-5', effort: 'high',
  attention: '', lastMessage: 'Reading the files', updatedAt: NOW - 3 * 60000, ...over,
});
// A screen of n numbered lines: "line 1" ... "line n".
const screenOf = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');
const shownLines = (text) => text.split('\n').filter((l) => /^line \d+$/.test(l));

test('a working agent: status, model, effort, last activity and message, no screen', () => {
  const text = formatRead({ agent: agent(), screen: screenOf(100) }, { now: NOW });
  assert.equal(text,
    'agent-1 is working. claude-opus-5-5, effort high. Last activity 3 min ago.\n'
    + 'Last message: Reading the files');
});

test('a waiting-for-permission agent: what it waits for, and the last 15 screen lines', () => {
  const a = agent({ status: 'attention', attention: 'Claude needs your permission to use Bash' });
  const text = formatRead({ agent: a, screen: screenOf(30) }, { now: NOW });
  assert.equal(text.split('\n')[1], 'Waiting for: Claude needs your permission to use Bash');
  assert.equal(text.split('\n')[3], 'Screen (last 15 lines):');
  assert.deepEqual(shownLines(text), Array.from({ length: 15 }, (_, i) => `line ${i + 16}`));
});

test('a failed agent (status error): the last 15 screen lines', () => {
  const text = formatRead({ agent: agent({ status: 'error' }), screen: screenOf(40) }, { now: NOW });
  assert.match(text, /^agent-1 is error\./);
  assert.deepEqual(shownLines(text), Array.from({ length: 15 }, (_, i) => `line ${i + 26}`));
});

test('a stopped agent shows the last 15 screen lines too', () => {
  const text = formatRead({ agent: agent({ status: 'stopped' }), screen: screenOf(20) }, { now: NOW });
  assert.equal(shownLines(text).length, 15);
});

test('screen true: the last 60 lines', () => {
  const text = formatRead({ agent: agent(), screen: screenOf(100) }, { screen: true, now: NOW });
  assert.deepEqual(shownLines(text), Array.from({ length: 60 }, (_, i) => `line ${i + 41}`));
  assert.match(text, /Screen \(last 60 lines\):/);
});

test('lines 3: the last 3 screen lines', () => {
  const text = formatRead({ agent: agent(), screen: screenOf(10) }, { lines: 3, now: NOW });
  assert.equal(text.split('\n').slice(-4).join('\n'), 'Screen (last 3 lines):\nline 8\nline 9\nline 10');
});

test('lines 200: up to 200 screen lines, and a larger number is clamped to 200', () => {
  const screen = screenOf(250);
  const text = formatRead({ agent: agent(), screen }, { lines: 200, now: NOW });
  assert.equal(shownLines(text).length, 200);
  assert.equal(shownLines(text)[0], 'line 51');
  const clamped = formatRead({ agent: agent(), screen }, { lines: 500, now: NOW });
  assert.equal(shownLines(clamped).length, 200);
});

test('lines wins over screen true and over the wait default', () => {
  const a = agent({ status: 'attention', attention: 'Claude needs your permission' });
  const text = formatRead({ agent: a, screen: screenOf(100) }, { lines: 5, screen: true, now: NOW });
  assert.equal(shownLines(text).length, 5);
});

test('a last message longer than 1200 characters is cut to 1200, ending in "..."', () => {
  const long = 'a'.repeat(1500);
  const text = formatRead({ agent: agent({ lastMessage: long }), screen: '' }, { now: NOW });
  const message = text.split('\n').find((l) => l.startsWith('Last message: ')).slice('Last message: '.length);
  assert.equal(message.length, 1200);
  assert.equal(message.slice(-3), '...');
  assert.equal(message.slice(0, 1197), 'a'.repeat(1197));
});

test('a last message of exactly 1200 characters is not cut', () => {
  const exact = 'b'.repeat(1200);
  const text = formatRead({ agent: agent({ lastMessage: exact }), screen: '' }, { now: NOW });
  assert.equal(text.split('\n')[1], `Last message: ${exact}`);
});

test('the last message is trimmed; an empty one says none yet', () => {
  const trimmed = formatRead({ agent: agent({ lastMessage: '  Did: fix  ' }), screen: '' }, { now: NOW });
  assert.equal(trimmed.split('\n')[1], 'Last message: Did: fix');
  const none = formatRead({ agent: agent({ lastMessage: '' }), screen: '' }, { now: NOW });
  assert.equal(none.split('\n')[1], 'Last message: none yet');
});

test('the time since the last activity: under a minute, minutes, hours and days', () => {
  const at = (ms) => formatRead({ agent: agent({ updatedAt: NOW - ms }), screen: '' }, { now: NOW }).split('\n')[0];
  assert.match(at(45 * 1000), / Last activity <1 min ago\.$/);
  assert.match(at(3 * 60000), / Last activity 3 min ago\.$/);
  assert.match(at(59 * 60000), / Last activity 59 min ago\.$/);
  assert.match(at(5 * 3600000), / Last activity 5 h ago\.$/);
  assert.match(at(47 * 3600000), / Last activity 47 h ago\.$/);
  assert.match(at(3 * 86400000), / Last activity 3 d ago\.$/);
});

test('no model, effort or activity time: the first line has only the status', () => {
  const bare = { name: 'agent-1', status: 'working', lastMessage: 'Hi' };
  assert.equal(formatRead({ agent: bare, screen: '' }, { now: NOW }), 'agent-1 is working.\nLast message: Hi');
  const noEffort = agent({ effort: undefined, updatedAt: undefined });
  assert.equal(formatRead({ agent: noEffort, screen: '' }, { now: NOW }).split('\n')[0],
    'agent-1 is working. claude-opus-5-5, effort default.');
});

test('a missing lastMessage and attention are left out or say none yet', () => {
  const text = formatRead({ agent: { name: 'agent-1', status: 'done' }, screen: '' }, { now: NOW });
  assert.equal(text, 'agent-1 is done.\nLast message: none yet');
});

test('an empty screen when one is wanted says Screen: (empty)', () => {
  const blank = formatRead({ agent: agent({ status: 'error' }), screen: '\n  \n\n' }, { now: NOW });
  assert.equal(blank.split('\n').pop(), 'Screen: (empty)');
  const asked = formatRead({ agent: agent(), screen: '' }, { screen: true, now: NOW });
  assert.equal(asked.split('\n').pop(), 'Screen: (empty)');
});

test('trailing blank lines are dropped before the last lines are taken', () => {
  const text = formatRead({ agent: agent(), screen: 'one\ntwo\nthree\n\n\n' }, { lines: 2, now: NOW });
  assert.equal(text.split('\n').slice(-3).join('\n'), 'Screen (last 2 lines):\ntwo\nthree');
});

test('a single screen line uses the singular word', () => {
  const text = formatRead({ agent: agent(), screen: '$' }, { lines: 5, now: NOW });
  assert.equal(text.split('\n').slice(-2).join('\n'), 'Screen (last 1 line):\n$');
});
