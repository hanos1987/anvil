'use strict';
// Tests for server/events.js: which agent events go out at once, and the digest that holds the routine ones.
// Uses a fake clock with fake timers, so nothing waits in real time.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const events = require('../server/events.js');

const { create, classify, classifyLegacy, digestText, DEFAULT_INTERVAL_MIN } = events;
const MIN = 60 * 1000;
// 2026-10-28 09:14 local time. Built from local parts so the HH:MM in the digest is the same on every machine.
const T0 = new Date(2026, 9, 28, 9, 14, 0).getTime();

const CODER = { id: 'a1', name: 'Coder', projectName: 'anvil', mode: 'headed', status: 'waiting' };
const TESTER = { id: 'b2', name: 'Tester', projectName: 'anvil', mode: 'headed', status: 'waiting' };

/** A finished, headed event for an agent. */
function fin(agent, text) {
  return { kind: 'finished', agent, text };
}

/** The same wording as pm.js formatEvent, so the urgent text in these tests matches what the PM gets. */
function format(ev) {
  const a = ev.agent || {};
  return `[Anvil event] Agent "${a.name}" (${a.id}, project ${a.projectName}, ${a.mode}) finished.\n${ev.text || ''}`;
}

/**
 * A fake clock with fake timers. advance(ms) moves time on, and runs each timer that comes due on the way, in order.
 */
function fakeClock() {
  let t = T0;
  let seq = 0;
  const timers = new Map(); // id -> { at, fn }
  return {
    now: () => t,
    setTimeout(fn, ms) {
      seq += 1;
      timers.set(seq, { at: t + ms, fn });
      return seq;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    pending: () => timers.size,
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const [id, tm] of timers) {
          if (tm.at <= end && (!next || tm.at < next.tm.at)) next = { id, tm };
        }
        if (!next) break;
        timers.delete(next.id);
        t = next.tm.at;
        next.tm.fn();
      }
      t = end;
    },
  };
}

/** A module wired to a fake clock, with its injected messages collected in a list. */
function setup(intervalMs = DEFAULT_INTERVAL_MIN * MIN) {
  const clock = fakeClock();
  const injected = [];
  let ms = intervalMs;
  const mod = create({
    inject: (text) => injected.push(text),
    format,
    interval: () => ms,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  return { clock, injected, mod, setDigestInterval: (v) => { ms = v; } };
}

test('classify: routine updates are held', () => {
  const cases = [
    ['still waiting', fin(CODER, 'Still waiting on the coder.')],
    ['notes stale', fin(CODER, 'Notes are stale, leaving them for now.')],
    ['nothing new', fin(CODER, 'Checked the build; nothing new.')],
    ['not done yet', fin(CODER, 'Not done yet, the coder is still running.')],
    ['nothing committed', fin(CODER, 'Nothing committed yet, still working.')],
    ['isn\'t done', fin(CODER, 'The coder isn\'t done with the parser.')],
    ['not complete', fin(CODER, 'Not complete, still on the renderer.')],
    ['bold waiting', fin(CODER, '**Still waiting.**')],
    ['not yet done and not finished', fin(CODER, 'Not yet done with the migration, and not finished either.')],
    ['kicked off', fin(TESTER, 'Kicked off the build.')],
    ['a question mark that is not a sentence end', fin(CODER, 'Checked a?.b path, still waiting on the coder.')],
    ['empty text', fin(CODER, '')],
    ['missing text', { kind: 'finished', agent: CODER }],
    ['ready to restart', fin(CODER, 'Ready to restart when you are')],
    ['tests pass and PR', fin(CODER, 'Tests pass, PR #12 is up')],
    ['nothing committed but tests pass', fin(CODER, 'Nothing committed, but the tests pass.')],
    ['ready for review after a routine line', fin(CODER, 'Still waiting on the coder.\n\nReady for review.')],
    ['long message', fin(CODER, 'Still waiting on the coder. '.repeat(53))],
  ];
  for (const [label, ev] of cases) {
    assert.equal(classify(ev), 'hold', label);
  }
});

test('classify: anything that needs the owner, failed, or ended goes now', () => {
  const cases = [
    ['permission (attention)', { kind: 'attention', agent: CODER, text: 'Still waiting on the coder.' }],
    ['exited', { kind: 'exited', agent: CODER, text: 'Still waiting on the coder.' }],
    ['error', { kind: 'error', agent: CODER, text: 'Still waiting on the coder.' }],
    ['headless finished', fin({ ...CODER, mode: 'headless' }, 'Still waiting on the coder.')],
    ['agent status done', fin({ ...CODER, status: 'done' }, 'Still waiting on the coder.')],
    ['ends with a question', fin(CODER, 'Still waiting on the coder, want me to keep going?')],
    ['question in brackets', fin(CODER, 'Still waiting on the coder (want me to keep going?)')],
    ['should I mid-text', fin(CODER, 'Should I restart anvil? I can wait for the coder.')],
    ['question mark mid-text', fin(CODER, 'Is the build green? I\'ll keep watching the coder.')],
    ['all done and committed', fin(CODER, 'All three items are done and committed.')],
    ['blocked', fin(CODER, 'Blocked on the API key')],
    ['needs your call', fin(CODER, 'This needs your call:')],
    ['bold done', fin(CODER, '**Done.**')],
    ['question then bracket and bold', fin(CODER, 'Which one first? (say **yes**?)')],
    ['question ends in ?)', fin(CODER, 'Ready when you are (go ahead?)')],
    ['not done but stuck', fin(CODER, 'Isn\'t done, but it\'s now stuck.')],
    ['not done but unable', fin(CODER, 'Not done yet, but I\'m unable to read the log.')],
    ['which one', fin(CODER, 'Which one should go first?')],
    ['waiting on you', fin(CODER, 'Waiting on you for the go-ahead')],
    ['cannot', fin(CODER, 'I can\'t tell yet.')],
    ['curly apostrophe still counts', fin(CODER, 'I can’t tell yet.')],
    ['no ev at all', undefined],
  ];
  for (const [label, ev] of cases) {
    assert.equal(classify(ev), 'now', label);
  }
});

test('classify: the owner\'s name is a question phrase once a name is set, and is matched as plain text', () => {
  const before = process.env.ANVIL_OWNER_NAME;
  try {
    process.env.ANVIL_OWNER_NAME = 'Sam';
    assert.equal(classify(fin(CODER, 'Waiting on Sam for the go-ahead')), 'now');
    assert.equal(classify(fin(CODER, 'Waiting for Sam to pick the color')), 'now');
    // The name is escaped: a dot in it matches only a dot.
    process.env.ANVIL_OWNER_NAME = 'A.B';
    assert.equal(classify(fin(CODER, 'Waiting on AxB for the go-ahead')), 'hold');
    assert.equal(classify(fin(CODER, 'Waiting on A.B for the go-ahead')), 'now');
    // With no name set, the name is "the owner" and only the generic phrases count.
    delete process.env.ANVIL_OWNER_NAME;
    assert.equal(classify(fin(CODER, 'Waiting on Sam for the go-ahead')), 'hold');
    assert.equal(classify(fin(CODER, 'Waiting on the owner for the go-ahead')), 'now');
  } finally {
    if (before === undefined) delete process.env.ANVIL_OWNER_NAME;
    else process.env.ANVIL_OWNER_NAME = before;
  }
});

test('classify: length alone does not send a routine message now; the legacy rule still cuts at 1200', () => {
  assert.equal(classify(fin(CODER, 'x'.repeat(1201))), 'hold');
  assert.equal(classifyLegacy(fin(CODER, 'x'.repeat(1200))), 'hold');
  assert.equal(classifyLegacy(fin(CODER, 'x'.repeat(1201))), 'now');
});

test('push: routine updates are held, urgent ones go out at once', () => {
  const { clock, injected, mod } = setup();
  assert.equal(mod.push(fin(CODER, 'Still waiting on the coder.')), 'hold');
  assert.equal(mod.push(fin(TESTER, 'Blocked on the API key')), 'now');
  // The urgent text goes first, and Coder's held update rides along in the same message.
  assert.deepEqual(injected, [[
    format(fin(TESTER, 'Blocked on the API key')),
    '',
    '[Anvil digest] 1 routine update since 09:14 (read_agent for detail):',
    '- Coder (a1, anvil): Still waiting on the coder.',
  ].join('\n')]);
  assert.equal(mod.held().length, 0);
  assert.equal(clock.pending(), 0);
});

test('hold: three events from one agent and one from another collapse into one digest at the interval', () => {
  const { clock, injected, mod } = setup();
  mod.push(fin(CODER, 'Still waiting on the coder.'));
  clock.advance(1 * MIN);
  mod.push(fin(CODER, 'Notes are stale, leaving them for now.'));
  clock.advance(1 * MIN);
  mod.push(fin(CODER, 'Checked the build; nothing new.'));
  clock.advance(1 * MIN);
  mod.push(fin(TESTER, 'Kicked off the build.'));
  assert.equal(injected.length, 0);
  assert.equal(clock.pending(), 1, 'one timer for the held updates');

  // The timer belongs to the first held event (09:14), so it fires at 09:24 and not later. It is 09:17 now.
  clock.advance(6 * MIN + 59 * 1000);
  assert.equal(injected.length, 0, 'a later event from Coder did not push the timer back');
  clock.advance(1000);
  assert.equal(injected.length, 1);
  assert.equal(injected[0], [
    '[Anvil digest] 2 routine updates since 09:14 (read_agent for detail):',
    '- Coder (a1, anvil): Checked the build; nothing new.',
    '- Tester (b2, anvil): Kicked off the build.',
  ].join('\n'));
  assert.equal(mod.held().length, 0);
  assert.equal(clock.pending(), 0);
});

test('urgent event for one agent while two are held: one message with the urgent text, then the digest of the other agent only', () => {
  const { clock, injected, mod } = setup();
  mod.push(fin(CODER, 'Still waiting on the coder.'));
  clock.advance(1 * MIN);
  mod.push(fin(TESTER, 'Kicked off the build.'));
  clock.advance(1 * MIN);
  assert.equal(mod.push(fin(CODER, 'Blocked on the API key')), 'now');

  assert.equal(injected.length, 1);
  assert.equal(injected[0], [
    format(fin(CODER, 'Blocked on the API key')),
    '',
    '[Anvil digest] 1 routine update since 09:15 (read_agent for detail):',
    '- Tester (b2, anvil): Kicked off the build.',
  ].join('\n'));
  assert.deepEqual(mod.held(), []);
  assert.equal(clock.pending(), 0, 'the timer is cleared');

  clock.advance(60 * MIN);
  assert.equal(injected.length, 1, 'no later timer inject');
});

test('urgent event with nothing held goes out alone', () => {
  const { injected, mod } = setup();
  mod.push(fin(CODER, 'Still waiting on the coder, want me to restart it?'));
  assert.deepEqual(injected, [format(fin(CODER, 'Still waiting on the coder, want me to restart it?'))]);
});

test('urgent event drops the same agent held update instead of repeating it', () => {
  const { injected, mod } = setup();
  mod.push(fin(CODER, 'Still waiting on the coder.'));
  mod.push(fin(CODER, 'Should I restart anvil?'));
  assert.deepEqual(injected, [format(fin(CODER, 'Should I restart anvil?'))]);
  assert.deepEqual(mod.held(), []);
});

test('the first held time is kept, so a chatty agent cannot keep postponing the digest', () => {
  const { clock, injected, mod } = setup(10 * MIN);
  mod.push(fin(CODER, 'Still waiting on the coder.'));
  for (let i = 0; i < 9; i += 1) {
    clock.advance(1 * MIN);
    mod.push(fin(CODER, `Still waiting on the coder, round ${i}.`));
  }
  assert.equal(injected.length, 0);
  assert.equal(mod.held()[0].since, T0);
  clock.advance(1 * MIN);
  assert.equal(injected.length, 1);
  assert.equal(clock.now(), T0 + 10 * MIN);
});

test('held() gives copies, oldest first, and does not expose the internal list', () => {
  const { clock, mod } = setup();
  mod.push(fin(CODER, 'Still waiting on the coder.'));
  clock.advance(1 * MIN);
  mod.push(fin(TESTER, 'Kicked off the build.'));
  const list = mod.held();
  assert.deepEqual(list.map((e) => e.id), ['a1', 'b2']);
  assert.deepEqual(list.map((e) => e.since), [T0, T0 + 1 * MIN]);
  list.length = 0;
  assert.equal(mod.held().length, 2);
});

test('interval 0 or less: every event goes out at once and nothing is held', () => {
  const { clock, injected, mod } = setup(0);
  const e1 = fin(CODER, 'Still waiting on the coder.');
  const e2 = fin(TESTER, 'Kicked off the build.');
  const e3 = fin(CODER, 'Checked the build; nothing new.');
  assert.equal(mod.push(e1), 'now');
  assert.equal(mod.push(e2), 'now');
  assert.equal(mod.push(e3), 'now');
  assert.deepEqual(injected, [format(e1), format(e2), format(e3)]);
  assert.deepEqual(mod.held(), []);
  assert.equal(clock.pending(), 0);
});

test('interval is read on every push: setting it to 0 sends what is held with the next event', () => {
  const { clock, injected, mod, setDigestInterval } = setup();
  mod.push(fin(CODER, 'Still waiting on the coder.'));
  clock.advance(1 * MIN);
  setDigestInterval(0);
  const next = fin(TESTER, 'Kicked off the build.');
  mod.push(next);
  assert.equal(injected.length, 1);
  assert.equal(injected[0], [
    format(next),
    '',
    '[Anvil digest] 1 routine update since 09:14 (read_agent for detail):',
    '- Coder (a1, anvil): Still waiting on the coder.',
  ].join('\n'));
  assert.equal(clock.pending(), 0);
});

test('flush() sends held updates now as one digest and cancels the timer', () => {
  const { clock, injected, mod } = setup();
  mod.push(fin(CODER, 'Still waiting on the coder.'));
  mod.push(fin(TESTER, 'Kicked off the build.'));
  assert.equal(clock.pending(), 1);
  mod.flush('shutdown');
  assert.equal(injected.length, 1);
  assert.equal(injected[0], digestText([
    { id: 'a1', ev: fin(CODER, 'Still waiting on the coder.'), since: T0 },
    { id: 'b2', ev: fin(TESTER, 'Kicked off the build.'), since: T0 },
  ]));
  assert.equal(clock.pending(), 0);
  assert.deepEqual(mod.held(), []);
  clock.advance(60 * MIN);
  assert.equal(injected.length, 1, 'no timer inject after a flush');
});

test('flush() does nothing when nothing is held', () => {
  const { injected, mod } = setup();
  mod.flush('stop');
  assert.deepEqual(injected, []);
});

test('close() cancels the timer and drops the holds without sending them', () => {
  const { clock, injected, mod } = setup();
  mod.push(fin(CODER, 'Still waiting on the coder.'));
  assert.equal(clock.pending(), 1);
  mod.close();
  assert.equal(clock.pending(), 0);
  assert.deepEqual(mod.held(), []);
  clock.advance(60 * MIN);
  assert.deepEqual(injected, []);
});

test('digestText: format, oldest first whatever the input order', () => {
  const text = digestText([
    { id: 'b2', ev: fin(TESTER, 'Kicked off the build.'), since: T0 + 2 * MIN },
    { id: 'a1', ev: fin(CODER, 'Checked the build.'), since: T0 },
  ]);
  assert.equal(text, [
    '[Anvil digest] 2 routine updates since 09:14 (read_agent for detail):',
    '- Coder (a1, anvil): Checked the build.',
    '- Tester (b2, anvil): Kicked off the build.',
  ].join('\n'));
});

test('digestText: a single held update says "update", and the time is the oldest one', () => {
  const text = digestText([{ id: 'b2', ev: fin(TESTER, 'Kicked off the build.'), since: T0 + 5 * MIN }]);
  assert.ok(text.startsWith('[Anvil digest] 1 routine update since 09:19 '), text);
});

test('digestText: newlines and runs of spaces collapse to single spaces', () => {
  const text = digestText([{ id: 'a1', ev: fin(CODER, 'First line\n\n  second\tline\nthird'), since: T0 }]);
  const line = text.split('\n')[1];
  assert.equal(line, '- Coder (a1, anvil): First line second line third');
});

test('digestText: a line is clipped to 300 characters with an ellipsis', () => {
  const text = digestText([{ id: 'a1', ev: fin(CODER, 'x'.repeat(500)), since: T0 }]);
  const line = text.split('\n')[1];
  const prefix = '- Coder (a1, anvil): ';
  assert.equal(line, `${prefix}${'x'.repeat(297)}...`);
  assert.equal(line.slice(prefix.length).length, 300);
});

test('digestText: a line of exactly 300 characters is not clipped', () => {
  const text = digestText([{ id: 'a1', ev: fin(CODER, 'y'.repeat(300)), since: T0 }]);
  const line = text.split('\n')[1];
  assert.ok(line.endsWith(` ${'y'.repeat(300)}`), 'kept whole');
});

test('legacy: with the routine setting on immediate, a message the old rule sent at once goes at once', () => {
  const injected = [];
  const mod = create({ inject: (t) => injected.push(t), format, interval: () => 10 * MIN, legacy: () => true, now: () => T0,
    setTimeout: () => 1, clearTimeout: () => {} });
  // "Ready for review." has an urgent word, so the old rule sent it at once; the new rule holds it.
  assert.equal(mod.push(fin(CODER, 'Ready for review.')), 'now');
  assert.equal(injected.length, 1);
  assert.equal(classify(fin(CODER, 'Ready for review.')), 'hold');
});

test('legacy: classifyLegacy keeps the old answers; the default holds a routine turn', () => {
  assert.equal(classifyLegacy(fin(CODER, 'Ready for review.')), 'now');
  assert.equal(classifyLegacy(fin(CODER, 'Still waiting on the coder.')), 'hold');
  assert.equal(classify(fin(CODER, 'Still waiting on the coder.')), 'hold');
});

test('create: inject and format are required', () => {
  assert.throws(() => create({ format }), TypeError);
  assert.throws(() => create({ inject: () => {} }), TypeError);
});

test('the default interval is 10 minutes', () => {
  assert.equal(DEFAULT_INTERVAL_MIN, 10);
});

// Owner chats: held updates are grouped by the chat their agent belongs to (chat-owner.js). These use an agent's chat key.
const DOC_A = { id: 'a1', name: 'Coder', projectName: 'anvil', mode: 'headed', status: 'waiting', chat: 'doc-a' };
const DOC_A_2 = { id: 'c3', name: 'Analyst', projectName: 'anvil', mode: 'headed', status: 'waiting', chat: 'doc-a' };
const PM_TAB_AGENT = { id: 'b2', name: 'Tester', projectName: 'anvil', mode: 'headed', status: 'waiting', chat: null };

/** A module that gives the chat to inject and a name to the text, with a fake clock. The format names the chat when it has one. */
function chatSetup() {
  const clock = fakeClock();
  const injected = [];
  const mod = create({
    inject: (text, chat) => injected.push({ text, chat }),
    format: (ev, title) => `[${title || 'PM tab'}] ${ev.agent.name}: ${ev.text}`,
    chatOf: (ev) => ev.agent.chat,
    titleOf: (chat) => (chat ? `T-${chat}` : null),
    interval: () => 10 * MIN,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  return { clock, injected, mod };
}

test('chats: a now event takes only the held updates of its own chat; the other chat stays held', () => {
  const { clock, injected, mod } = chatSetup();
  mod.push(fin(DOC_A_2, 'Checked the data.'));
  clock.advance(1 * MIN);
  mod.push(fin(PM_TAB_AGENT, 'Kicked off the build.'));
  clock.advance(1 * MIN);
  mod.push(fin(DOC_A, 'Should I keep going?'));
  assert.equal(injected.length, 1);
  assert.equal(injected[0].chat, 'doc-a');
  assert.equal(injected[0].text, [
    '[T-doc-a] Coder: Should I keep going?',
    '',
    '[Anvil digest] 1 routine update since 09:14 for chat "T-doc-a" (read_agent for detail):',
    '- Analyst (c3, anvil): Checked the data.',
  ].join('\n'));
  assert.deepEqual(mod.held().map((e) => e.id), ['b2'], 'the PM tab update is still held');

  // Its own timer: the PM tab update was held at 09:15, so it goes at 09:25 (the timer was set again for it).
  clock.advance(10 * MIN);
  assert.equal(injected.length, 2);
  assert.equal(injected[1].chat, null);
  assert.equal(injected[1].text, [
    '[Anvil digest] 1 routine update since 09:15 (read_agent for detail):',
    '- Tester (b2, anvil): Kicked off the build.',
  ].join('\n'));
  assert.equal(mod.held().length, 0);
});

test('chats: the timer sends one digest per chat, the chat whose update is oldest first, each with its chat', () => {
  const { clock, injected, mod } = chatSetup();
  mod.push(fin(PM_TAB_AGENT, 'Kicked off the build.'));
  clock.advance(1 * MIN);
  mod.push(fin(DOC_A_2, 'Checked the data.'));
  mod.push(fin(DOC_A, 'Still going.'));
  clock.advance(9 * MIN);
  assert.equal(injected.length, 2);
  assert.deepEqual(injected.map((i) => i.chat), [null, 'doc-a']);
  assert.equal(injected[0].text, [
    '[Anvil digest] 1 routine update since 09:14 (read_agent for detail):',
    '- Tester (b2, anvil): Kicked off the build.',
  ].join('\n'));
  assert.equal(injected[1].text.split('\n')[0], '[Anvil digest] 2 routine updates since 09:15 for chat "T-doc-a" (read_agent for detail):');
  assert.equal(mod.held().length, 0);
});

test('chats: no chat and an empty chat key are one group', () => {
  const { injected, mod } = chatSetup();
  mod.push(fin(PM_TAB_AGENT, 'Kicked off the build.'));
  mod.push(fin({ ...DOC_A, chat: '' }, 'Should I keep going?'));
  assert.equal(injected.length, 1, 'the urgent event went now, with the held PM tab update of the same group');
  assert.equal(injected[0].chat, null, 'an empty key is the PM tab');
  assert.match(injected[0].text, /Kicked off the build\.$/);
});

test('digestText: a title names the chat in the header; no title leaves the header as it was', () => {
  const entries = [{ id: 'a1', ev: fin(DOC_A, 'Checked the build.'), since: T0 }];
  assert.equal(digestText(entries, 'Demo City').split('\n')[0], '[Anvil digest] 1 routine update since 09:14 for chat "Demo City" (read_agent for detail):');
  assert.equal(digestText(entries, null).split('\n')[0], '[Anvil digest] 1 routine update since 09:14 (read_agent for detail):');
});
