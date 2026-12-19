'use strict';
// Usage pace dots tests: the seven dots after the 7d percent in the AI usage strip, worked out from the used percent,
// the reset time and the time now. The pure function is read out of app/renderer/usage.js and run in a bare context
// with stub globals: no DOM, no timers, no network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HOUR = 60 * 60 * 1000;
const WEEK = 7 * 24 * HOUR;
const SHARE = 100 / 7;

// Loads usage.js with stub globals and returns the usage object it sets up (A.usage).
function loadUsage() {
  const A = { on() {} };
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', 'usage.js'), 'utf8');
  vm.runInNewContext(src, { window: { A }, document: { addEventListener() {} } }, { filename: 'usage.js' });
  return A.usage;
}
const { paceDots, formatTokens, countdownText, agyStripText, agyLines } = loadUsage();

// The states of the seven dots in one line, e.g. "green green red empty empty empty empty".
const states = (r) => r.dots.map((d) => d.state).join(' ');

// The Oct 14 20:00 local time used by the tests (local components, not a UTC string), and the reset time of a window that
// is at 37% of its week then: 63% of the week is still to come.
const DAY_ONE = new Date(2026, 9, 14, 20, 0).getTime();
const RESET = DAY_ONE + Math.round(0.63 * WEEK);
const RESET_ISO = new Date(RESET).toISOString();

// When the pace reaches dot i of a window that resets at `reset`: the start of that dot's share of the week.
const reachOf = (reset, i) => reset - WEEK + ((i * SHARE) / 100) * WEEK;

test('on pace: the filled dots are green and nothing is red or yellow', () => {
  // Elapsed is 0.30 of the week, so the pace is 30.
  const now = new Date(2026, 9, 14, 12, 0).getTime();
  const resetsAt = new Date(now + Math.round(0.70 * WEEK)).toISOString();
  const r = paceDots(30, resetsAt, now);
  assert.equal(r.mode, 'pace');
  assert.ok(Math.abs(r.pace - 30) < 1e-6);
  assert.equal(r.dots.length, 7);
  assert.equal(r.dots[0].fill, 100);
  assert.equal(r.dots[1].fill, 100);
  assert.equal(Math.round(r.dots[2].fill), 10);
  assert.equal(states(r), 'green green green empty empty empty empty');
  assert.equal(r.text, '30% used, pace 30%, on pace');
});

test('ahead, and the pace does not reach the next dot before today ends: that dot is red', () => {
  const r = paceDots(44, RESET_ISO, DAY_ONE);
  assert.equal(r.text, '44% used, pace 37%, about half a day ahead');
  assert.equal(states(r), 'green green green red empty empty empty');
  assert.equal(Math.round(r.dots[3].fill), 8);
  // The pace reaches dot 3 at 05:50 on the 15th, after midnight.
  assert.ok(reachOf(RESET, 3) > new Date(2026, 9, 15).getTime());
});

test('ahead, and the pace reaches the next dot before today ends: that dot is yellow', () => {
  // 01:00 on the 15th: the pace reaches dot 3 at 05:50 that day, before midnight.
  const now = new Date(2026, 9, 15, 1, 0).getTime();
  const r = paceDots(44, RESET_ISO, now);
  assert.ok(reachOf(RESET, 3) <= new Date(2026, 9, 16).getTime());
  assert.equal(r.dots[3].state, 'yellow');
  assert.equal(states(r), 'green green green yellow empty empty empty');
});

test('catching up: the dot turns green when the pace reaches it, and red turns yellow as the day passes', () => {
  const reach = reachOf(RESET, 3);
  // Just before the pace reaches dot 3 it is not green (the reach is before today ends, so yellow); just after, it is green.
  assert.equal(paceDots(44, RESET_ISO, Math.round(reach) - 1).dots[3].state, 'yellow');
  assert.equal(paceDots(44, RESET_ISO, Math.round(reach) + 1).dots[3].state, 'green');
  // At 20:00 the reach falls after midnight, so the dot is red; at 00:30 the reach falls before the next midnight, so yellow.
  assert.equal(paceDots(44, RESET_ISO, DAY_ONE).dots[3].state, 'red');
  assert.equal(paceDots(44, RESET_ISO, new Date(2026, 9, 15, 0, 30).getTime()).dots[3].state, 'yellow');
});

test('window reset: the data is old, so the dots are plain with no pace', () => {
  const resetsAt = new Date(DAY_ONE - 1000).toISOString();
  const r = paceDots(44, resetsAt, DAY_ONE);
  assert.equal(r.mode, 'plain');
  assert.equal(r.text, '44% used, window reset');
  assert.equal(states(r), 'plain plain plain plain empty empty empty');
});

test('a new window after a reset: a fresh start is green or empty, never red or yellow', () => {
  // Just started: 10% of the week gone, so the pace is 10 and 3% used fills only dot 0.
  const resetsAt = new Date(DAY_ONE + Math.round(0.9 * WEEK)).toISOString();
  const r = paceDots(3, resetsAt, DAY_ONE);
  assert.equal(r.mode, 'pace');
  assert.equal(states(r), 'green empty empty empty empty empty empty');
});

test('no usable reset time: the dots are plain, with no pace', () => {
  for (const resetsAt of [null, undefined, 'garbage']) {
    const r = paceDots(44, resetsAt, DAY_ONE);
    assert.equal(r.mode, 'plain', String(resetsAt));
    assert.equal(r.text, '44% used, no reset time', String(resetsAt));
    assert.equal(states(r), 'plain plain plain plain empty empty empty', String(resetsAt));
    assert.equal(Math.round(r.dots[3].fill), 8);
  }
});

test('no percent yet: no mode, every dot is empty', () => {
  for (const percent of [null, NaN]) {
    const r = paceDots(percent, RESET_ISO, DAY_ONE);
    assert.equal(r.mode, 'none');
    assert.equal(r.text, 'no usage number yet');
    assert.equal(states(r), 'empty empty empty empty empty empty empty');
    assert.ok(r.dots.every((d) => d.fill === 0));
  }
});

test('the words for the lead: half a day, a day, a day and a half, days, hours, and on pace', () => {
  // With the reset above the pace is 37, so the used percent sets the lead: 1% of the week is 1.68 h.
  const text = (used) => paceDots(used, RESET_ISO, DAY_ONE).text;
  assert.equal(text(30), '30% used, pace 37%, about half a day behind'); // 7 points behind
  assert.equal(text(40), '40% used, pace 37%, about 5 h ahead'); // 3 points ahead, 5 h
  assert.equal(text(44), '44% used, pace 37%, about half a day ahead'); // 7 points ahead
  assert.equal(text(51), '51% used, pace 37%, about a day ahead'); // 14 points ahead
  assert.equal(text(58), '58% used, pace 37%, about a day and a half ahead'); // 21 points ahead
  assert.equal(text(65), '65% used, pace 37%, about 2 days ahead'); // 28 points ahead
  assert.equal(text(37), '37% used, pace 37%, on pace');
});

test('gemini formatting: compact tokens, reset countdown, strip text and tooltip lines', () => {
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(420), '420');
  assert.equal(formatTokens(1500), '1.5k');
  assert.equal(formatTokens(12450), '12k');
  assert.equal(formatTokens(1250000), '1.3M');

  const now = Date.parse('2026-12-01T15:00:00.000Z');
  assert.equal(countdownText(new Date(now - 1000).toISOString(), now), null);
  assert.equal(countdownText(new Date(now + 45000).toISOString(), now), '45s');
  assert.equal(countdownText(new Date(now + 23 * 60000).toISOString(), now), '23m');
  assert.equal(countdownText(new Date(now + (3 * 60 + 42) * 60000).toISOString(), now), '3h42m');
  assert.equal(countdownText(new Date(now + 26 * 3600000).toISOString(), now), '1d2h');

  const base = {
    w5h: { tokens: 12450, turns: 8 },
    w7d: { tokens: 184200, turns: 64 },
    families: [
      { id: 'neon', label: 'Neon', w5h: { tokens: 8000, turns: 4 }, w7d: { tokens: 120000, turns: 32 }, resetsAt: null },
      { id: 'carbon', label: 'Carbon', w5h: { tokens: 4450, turns: 4 }, w7d: { tokens: 64200, turns: 32 }, resetsAt: null },
    ],
    resetsAt: null,
    quotaFamily: null,
  };
  assert.deepEqual({ ...agyStripText(base, now) }, { text: '12k/5h', limited: false });
  assert.deepEqual({ ...agyStripText({ ...base, w5h: { tokens: 0, turns: 0 } }, now) }, { text: '184k/7d', limited: false });
  assert.deepEqual({ ...agyStripText({ ...base, w5h: { tokens: 0, turns: 0 }, w7d: { tokens: 0, turns: 0 } }, now) }, { text: '0', limited: false });

  const resetIso = new Date(now + (2 * 60 + 15) * 60000).toISOString();
  const limited = {
    ...base,
    families: [
      { ...base.families[0], resetsAt: resetIso },
      base.families[1],
    ],
    resetsAt: resetIso,
    quotaFamily: 'Neon',
  };
  assert.deepEqual({ ...agyStripText(limited, now) }, { text: '429 2h15m', limited: true });
  const lines = agyLines(limited, now);
  assert.ok(lines.some((l) => l === '5h: 12k tokens · 8 turns'), '5h line: ' + lines.join('\n'));
  assert.ok(lines.some((l) => l === '7d: 184k tokens · 64 turns'), '7d line: ' + lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith('Neon: 5h 8k (4t) · 7d 120k (32t) · resets in 2h15m')), 'Neon line: ' + lines.join('\n'));
  assert.ok(lines.some((l) => l === 'Carbon: 5h 4.5k (4t) · 7d 64k (32t)'), 'Carbon line: ' + lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith('Quota reset (Neon): in 2h15m')), 'quota reset line: ' + lines.join('\n'));
});
