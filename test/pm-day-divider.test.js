'use strict';
// Tests for the day dividers in the PM chat (app/renderer/pm.js). P.dayKey and P.dayLabel are checked directly. The dividers
// that P.renderAll, P.entry and P.setScope draw are checked on a small stub of the DOM (chat-dom.js): the order of the dividers,
// the rule for groups of routine rows, the doc scope and the midnight relabel are all tested on the real code. How the line and the name look is checked in test/e2e/ui.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildChat, setClock, daysAgo, row, tool } = require('./chat-dom');

/** The drawn rows in order: "D:<label>" for a divider, "G" for a group of routine rows, "R" for any other row. The typing row is "T". */
function shape(list) {
  return list.children.map((c) => {
    if (c.classList.contains('day-divider')) return 'D:' + c.querySelector('.day-label').textContent;
    if (c.classList.contains('fold')) return 'G';
    if (c.classList.contains('typing-row')) return 'T';
    if (c.classList.contains('scope-hint')) return '';
    return 'R';
  }).filter(Boolean);
}
const dividerEls = (list) => list.children.filter((c) => c.classList.contains('day-divider'));
const labels = (list) => dividerEls(list).map((d) => d.querySelector('.day-label').textContent);
const hiddenFlags = (list) => dividerEls(list).map((d) => d.classList.contains('scope-hidden'));

// ---- the pure helpers ---------------------------------------------------------------------------

test('dayKey is the local calendar day as YYYY-MM-DD, and null for no valid time', () => {
  const { P } = buildChat();
  assert.equal(P.dayKey(new Date(2026, 0, 5, 23, 59).getTime()), '2026-01-05', 'a local time just before midnight');
  assert.equal(P.dayKey(new Date(2026, 10, 7, 0, 0).getTime()), '2026-11-07', 'midnight belongs to its own day');
  assert.equal(P.dayKey(new Date(2026, 10, 7, 9).toISOString()), '2026-11-07', 'an ISO time gives the same local day');
  assert.equal(P.dayKey(undefined), null, 'no time');
  assert.equal(P.dayKey(null), null, 'a null time is not the epoch');
  assert.equal(P.dayKey(''), null, 'an empty time');
  assert.equal(P.dayKey('not a time'), null, 'a time that does not parse');
});

test('dayLabel: Today, Yesterday, then the weekday and date; the year only when it is another year', () => {
  const { P } = buildChat();
  const now = new Date(2026, 10, 7, 15, 30);
  assert.equal(P.dayLabel(new Date(2026, 10, 7, 0, 0), now), 'Today', 'midnight this morning is today');
  assert.equal(P.dayLabel(new Date(2026, 10, 7, 15, 29), now), 'Today', 'a minute before now is today');
  assert.equal(P.dayLabel(new Date(2026, 10, 6, 23, 59, 59), now), 'Yesterday', 'the last second of yesterday');
  assert.equal(P.dayLabel(new Date(2026, 10, 6, 0, 0), now), 'Yesterday', 'the start of yesterday');
  assert.equal(P.dayLabel(new Date(2026, 10, 5, 23, 59), now), 'Thu, Nov 5', 'two days back is named by its date');
  assert.equal(P.dayLabel(new Date(2025, 10, 7, 12), now), 'Fri, Nov 7, 2025', 'another year adds the year');
  assert.equal(P.dayLabel(new Date(2026, 0, 2, 12), now), 'Fri, Jan 2', 'an earlier day this year has no year');
});

test('dayLabel: midnight, the year end and a clock change count by the calendar day', () => {
  const { P } = buildChat();
  const newYear = new Date(2027, 0, 1, 0, 30);
  assert.equal(P.dayLabel(new Date(2026, 11, 31, 23, 0), newYear), 'Yesterday', 'the last hour of the old year is yesterday');
  assert.equal(P.dayLabel(new Date(2026, 11, 30, 12), newYear), 'Wed, Dec 30, 2026', 'two days back shows its year');
  assert.equal(P.dayLabel(new Date(2026, 2, 7, 12), new Date(2026, 2, 8, 12)), 'Yesterday', 'the day before a clock change');
});

test('dayLabel: no valid time is an empty label; an ISO string and ms both work', () => {
  const { P } = buildChat();
  const now = new Date(2026, 10, 7, 15, 30);
  assert.equal(P.dayLabel(undefined, now), '', 'no time');
  assert.equal(P.dayLabel(null, now), '', 'a null time');
  assert.equal(P.dayLabel('nope', now), '', 'a time that does not parse');
  assert.equal(P.dayLabel(new Date(2026, 10, 6, 9).toISOString(), now), 'Yesterday', 'an ISO string');
  assert.equal(P.dayLabel(new Date(2026, 10, 7, 9).getTime(), now.getTime()), 'Today', 'ms for both arguments');
});

// ---- the drawn dividers ---------------------------------------------------------------------------

test('a divider goes above the first row and above each row that starts a new day; none inside a day', () => {
  setClock(new Date(2026, 10, 7, 15, 30));
  const { P, list, A } = buildChat();
  A.state.transcript = [row(daysAgo(2)), row(daysAgo(2, 20)), row(daysAgo(1)), row(daysAgo(0, 8)), row(daysAgo(0, 9))];
  P.renderAll();
  assert.deepEqual(shape(list), ['D:Thu, Nov 5', 'R', 'R', 'D:Yesterday', 'R', 'D:Today', 'R', 'R']);
  assert.deepEqual(labels(list), ['Thu, Nov 5', 'Yesterday', 'Today']);
});

test('the first timed row gets a divider; rows with no valid time get none and do not start a day', () => {
  setClock(new Date(2026, 10, 7, 15, 30));
  const { P, list, A } = buildChat();
  A.state.transcript = [row(undefined), row('garbage'), row(daysAgo(0, 9)), row(daysAgo(0, 10))];
  P.renderAll();
  assert.deepEqual(shape(list), ['R', 'R', 'D:Today', 'R', 'R'], 'the untimed rows come first and get nothing');
  A.state.transcript = [row(daysAgo(0, 9)), row(undefined), row(daysAgo(0, 10))];
  P.renderAll();
  assert.deepEqual(shape(list), ['D:Today', 'R', 'R', 'R'], 'an untimed row inside a day does not split it');
  A.state.transcript = [row(daysAgo(1)), row(undefined), row(daysAgo(0, 9))];
  P.renderAll();
  assert.deepEqual(shape(list), ['D:Yesterday', 'R', 'R', 'D:Today', 'R']);
});

test('a live reply on a new day gets its divider above it, and a reply on the same day gets none', () => {
  setClock(new Date(2026, 10, 7, 15, 30));
  const { P, list, A, timers } = buildChat();
  A.state.transcript = [row(daysAgo(1))];
  P.renderAll();
  assert.deepEqual(shape(list), ['D:Yesterday', 'R']);
  // The clock moves past midnight: the chat is told, and the new day's first reply comes in.
  setClock(new Date(2026, 10, 8, 0, 5));
  timers[0]();
  assert.deepEqual(labels(list), ['Fri, Nov 6'], 'the old day is worded again once the day has changed');
  const first = row(new Date(2026, 10, 8, 0, 4).toISOString());
  A.state.transcript.push(first);
  P.entry(first);
  assert.deepEqual(shape(list), ['D:Fri, Nov 6', 'R', 'D:Today', 'R']);
  const same = row(new Date(2026, 10, 8, 0, 4).toISOString());
  A.state.transcript.push(same);
  P.entry(same);
  assert.deepEqual(shape(list), ['D:Fri, Nov 6', 'R', 'D:Today', 'R', 'R'], 'the same day: no second divider');
});

test('a group that starts a new day gets its divider above the group; a step on a later day does not split the group', () => {
  setClock(new Date(2026, 10, 7, 15, 30));
  const { P, list, A } = buildChat();
  A.state.transcript = [row(daysAgo(2)), tool(daysAgo(1, 8), 'list_projects'), tool(daysAgo(1, 8), 'list_agents')];
  P.renderAll();
  assert.deepEqual(shape(list), ['D:Thu, Nov 5', 'R', 'D:Yesterday', 'G'], 'the divider is above the group, not inside it');
  // A step that comes a day later joins the last group: still one group, with no divider inside it.
  const joined = tool(daysAgo(0, 9), 'Read');
  A.state.transcript.push(joined);
  P.entry(joined);
  assert.deepEqual(shape(list), ['D:Thu, Nov 5', 'R', 'D:Yesterday', 'G'], 'the group is not split');
  assert.equal(list.children.at(-1).querySelector('.fold-body').children.length, 3, 'all three steps are in the one group');
  // A reply after the group starts the next day: its divider comes above that reply, not above the group.
  const reply = row(daysAgo(0, 9));
  A.state.transcript.push(reply);
  P.entry(reply);
  assert.deepEqual(shape(list), ['D:Thu, Nov 5', 'R', 'D:Yesterday', 'G', 'D:Today', 'R']);
});

test('a doc scope hides a divider only when every row under it, down to the next divider, is hidden', () => {
  setClock(new Date(2026, 10, 7, 15, 30));
  const { P, list, A } = buildChat();
  A.state.transcript = [
    row(daysAgo(2), { docId: 'doc1' }),
    row(daysAgo(1), { docId: 'doc2' }), row(daysAgo(1), { docId: '' }),
    tool(daysAgo(0, 8), 'Read', { docId: 'doc2' }), tool(daysAgo(0, 8), 'Edit', { docId: 'doc2' }),
    row(daysAgo(0, 9), { docId: 'doc1' }),
  ];
  P.renderAll();
  assert.deepEqual(hiddenFlags(list), [false, false, false], 'no scope: every divider shows');
  P.setScope('doc1', false);
  assert.deepEqual(hiddenFlags(list), [false, true, false], 'Yesterday holds only other rows, so it hides; the other two show');
  P.setScope('doc2', false);
  assert.deepEqual(hiddenFlags(list), [true, false, false], 'doc2: the first day hides; the yesterday and today ones show');
  P.setScope(null, false);
  assert.deepEqual(hiddenFlags(list), [false, false, false], 'the PM tab shows every divider again');
});

test('the typing bubble is not a row: a day whose rows are all hidden stays hidden with the dots under it', () => {
  setClock(new Date(2026, 10, 7, 15, 30));
  const { P, list, A } = buildChat();
  A.state.transcript = [row(daysAgo(0, 9), { docId: 'doc2' })];
  P.renderAll();
  A.state.pm = { status: 'thinking' };
  P.status();
  assert.equal(list.children.at(-1).classList.contains('typing-row'), true, 'the typing row is drawn under the rows');
  P.setScope('doc1', false);
  assert.deepEqual(hiddenFlags(list), [true]);
  assert.deepEqual(shape(list), ['D:Today', 'R', 'T'], 'the hidden row stays in the list, hidden by its class; the typing row is still last');
  P.setScope(null, false);
});

test('midnight passing rewords the dividers: Today becomes Yesterday, and older days show their date', () => {
  setClock(new Date(2026, 10, 7, 15, 30));
  const { P, list, A, timers } = buildChat();
  A.state.transcript = [row(daysAgo(2)), row(daysAgo(1)), row(daysAgo(0, 9))];
  P.renderAll();
  assert.deepEqual(labels(list), ['Thu, Nov 5', 'Yesterday', 'Today']);
  assert.deepEqual(dividerEls(list).map((d) => d.classList.contains('today')), [false, false, true], 'only Today has the stronger line');
  assert.equal(timers.length, 1, 'one timer checks the day');
  setClock(new Date(2026, 10, 8, 0, 10));
  timers[0]();
  assert.deepEqual(labels(list), ['Thu, Nov 5', 'Fri, Nov 6', 'Yesterday'], 'each divider is worded again for the new day');
  assert.deepEqual(dividerEls(list).map((d) => d.classList.contains('today')), [false, false, false]);
  timers[0]();
  assert.deepEqual(labels(list), ['Thu, Nov 5', 'Fri, Nov 6', 'Yesterday'], 'a second check on the same day changes nothing');
});
