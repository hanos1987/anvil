'use strict';
// Measures how much text the PM receives from agents: how many PM wake-ups a busy hour makes, and the size in
// characters of a typical read_agent result. Uses a mock hour (no real agents, no secrets). Run from the repo:
//   node scripts/measure-pm-tokens.js
// Prints one JSON object. The "before" numbers come from the code as it was; after the change the same script
// measures the new code, so the two runs can be compared.

const events = require('../server/events');
const pm = require('../server/pm');

// ---- Mock busy hour -------------------------------------------------------------------------------------------
// Six headed agents on one project, one headless job. Each headed agent finishes about ten turns in the hour; the
// messages are routine ("looking at X, next Y"), with a few that are real questions, failures or final reports.
const T0 = Date.UTC(2026, 11, 11, 9, 0, 0);
const MIN = 60 * 1000;
const ROUTINE = [
  'Reading server/agents.js to see how the screen is captured for the status line. Next I will check the tests for that path.',
  'Found the helper. Adding the new field to the copy and updating the two call sites. Running the unit file after.',
  'The change is in place in the module. Now updating the prompt text so the manager knows the new parameter exists.',
  'Looked at the digest code. The header is long, so I am shortening it and keeping the same count and time.',
  'Still working through the test list. Three cases done, two to go. Nothing blocking.',
  'Checked the settings default and the validation for the interval. Both are fine. Moving on to the e2e file next.',
  'Wrote a first draft of the compact format. It keeps the status and the last message. Testing it now against the fixture.',
  'Rebased nothing, no conflicts seen. Reading the event kinds to confirm which ones reach the manager.',
  'The unit tests for the held updates are green. Starting on the wording check for the digest line length.',
  'Went through the prompt file. One sentence still says every few minutes, which I will leave as it is for now.',
];
const SPECIAL = [
  { kind: 'attention', text: 'Claude needs your permission to use Bash' },
  { kind: 'finished', text: 'Should I also change the default interval to five minutes, or keep ten?' },
  { kind: 'error', text: 'Test run failed: 2 assertions in the digest suite' },
  { kind: 'finished', text: 'Done: the compact read is in place and the tests pass (412 of 412). Committed as abc1234.' },
  { kind: 'exited', text: 'Session ended after the final report.' },
];
const AGENTS = ['anvil-1', 'anvil-2', 'anvil-3', 'anvil-4', 'anvil-5', 'anvil-6'].map((id, i) => ({
  id, name: `agent-${i + 1}`, projectName: 'anvil', mode: 'headed', status: 'waiting',
}));

function mockHour() {
  const out = [];
  let k = 0;
  for (let turn = 0; turn < 10; turn++) {
    for (const a of AGENTS) {
      const t = T0 + (turn * 6 + AGENTS.indexOf(a)) * (MIN / 2);
      out.push({ at: t, ev: { kind: 'finished', agent: a, text: ROUTINE[k % ROUTINE.length] } });
      k++;
    }
  }
  SPECIAL.forEach((s, i) => {
    out.push({ at: T0 + (10 + i * 2) * MIN, ev: { kind: s.kind, agent: AGENTS[i % AGENTS.length], text: s.text } });
  });
  out.sort((x, y) => x.at - y.at);
  return out;
}

// ---- Run the mock hour through the real digest gate ----------------------------------------------------------
function runHour() {
  const sent = [];
  let clock = T0;
  const timers = [];
  const gate = events.create({
    inject: (text) => sent.push(text),
    format: pm.formatEvent,
    now: () => clock,
    setTimeout: (fn, ms) => { const h = { fn, due: clock + ms, on: true }; timers.push(h); return h; },
    clearTimeout: (h) => { if (h) h.on = false; },
  });
  // Fire a digest timer that is due before time t, in order.
  const runTimersUntil = (t) => {
    for (;;) {
      const due = timers.filter((h) => h.on && h.due <= t).sort((x, y) => x.due - y.due)[0];
      if (!due) return;
      due.on = false;
      clock = due.due;
      due.fn();
    }
  };
  for (const item of mockHour()) {
    runTimersUntil(item.at);
    clock = item.at;
    gate.push(item.ev);
  }
  runTimersUntil(T0 + 60 * MIN);
  gate.flush('end of hour');
  return sent;
}

// ---- Typical read_agent result --------------------------------------------------------------------------------
// The old tool printed the whole 60-line terminal screen. A waiting agent's screen is a pane of ~100-character lines.
const SCREEN = Array.from({ length: 60 }, (_, i) => `  ${i + 1}  ${'where the agent is drawing its current step, with a path like server/agents.js and some words'.slice(0, 90 + (i % 7))}`).join('\n');
const LAST_MESSAGE = ROUTINE.join(' ').slice(0, 1000);
function oldReadText() {
  // Same lines the MCP tool built before the change (bin/anvil-mcp read_agent).
  const a = { name: 'agent-1', status: 'waiting', attention: '', lastMessage: LAST_MESSAGE };
  const lines = [`${a.name} is ${a.status}.`];
  if (a.attention) lines.push(`Waiting for: ${a.attention}`);
  lines.push(`Last message: ${a.lastMessage || 'none yet'}`);
  lines.push('Screen:', SCREEN.trimEnd() || '(empty)');
  return lines.join('\n');
}

function readAgentAfter() {
  try {
    // The compact formatter from the change (server/agent-read.js), when it exists.
    const { formatRead } = require('../server/agent-read');
    return formatRead({
      agent: { name: 'agent-1', id: 'anvil-1', status: 'waiting', model: 'claude-opus-5-5', effort: 'high', attention: '', lastMessage: LAST_MESSAGE, updatedAt: T0 + 9 * MIN },
      screen: SCREEN,
    }, { now: T0 + 12 * MIN });
  } catch (e) {
    return null;
  }
}

function sizes(list) {
  const chars = list.reduce((n, s) => n + s.length, 0);
  return { messages: list.length, chars, largest: list.reduce((m, s) => Math.max(m, s.length), 0) };
}

const hour = runHour();
const digestOnly = hour.filter((t) => t.startsWith('[Anvil digest]'));
const immediate = hour.filter((t) => t.startsWith('[Anvil event]'));
const after = readAgentAfter();
const out = {
  busyHour: {
    events: mockHour().length,
    pmWakeUps: hour.length,
    immediate: immediate.length,
    digests: digestOnly.length,
    chars: sizes(hour),
  },
  // Base API prices in USD per million tokens, keyed by the Claude model ID used on either account.
  claudePricePerMTok: {
    'claude-opus-5-5': { input: 4, output: 20 },
    'claude-sonnet-5-5': { input: 2, output: 10 },
    'claude-opus-5-6': { input: 4, output: 20 },
    'claude-sonnet-5-6': { input: 2, output: 10 },
  },
  readAgent: {
    before: oldReadText().length,
    after: after === null ? null : after.length,
  },
};
process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
