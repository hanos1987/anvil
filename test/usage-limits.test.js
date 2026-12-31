'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test';
// Tests for Step 3:
// 1. Carrier usage-limit detection and reset time parsing (pm-failover.js + usage-limits.js).
// 2. Limit menu safety: Escape first, safe dismiss option fallback, NEVER choosing upgrade/credits/billing, and choose() 403 guard.
// 3. Pausing active jobs on a limited carrier, automatic resume at reset time, and resume on an owner-approved fallback model.
// 4. Per-carrier concurrency cap (agents.maxPerCarrier) + settings validation.
// 5. Headed Antigravity (agy) idle prompt detection and finished-turn reporting.
// 6. Queued message on a busy agent is NOT reported as "needs permission" (tmux.js + agents.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { tempDir } = require('./fake/temp-dir');
const { parseResetAt } = require('../server/pm-failover.js');
const usageLimits = require('../server/usage-limits.js');
const { parseChoice } = require('../server/agent-choice.js');
const { isQueuedScreen, isBusyScreen } = require('../server/tmux.js');
const settingsModule = require('../server/settings.js');
const agentsModule = require('../server/agents.js');

const REPO = path.resolve(__dirname, '..');
const RULE = '─'.repeat(60);

const agyScreen = (bodyLines, boxLine = '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)', foot = '? for shortcuts   accept-edits · gemini-4-neon-high') => [
  ...bodyLines,
  '',
  RULE,
  boxLine,
  RULE,
  foot,
].join('\n');

test('parseResetAt & detectLimit parse compact durations, clock times, ISO, and agy 429 payloads', () => {
  const base = new Date(2026, 11, 29, 14, 0, 0, 0).getTime(); // 2:00 PM local

  const d1 = usageLimits.detectLimit('HTTP 429 RESOURCE_EXHAUSTED: Your quota will reset after 2h15m', base);
  assert.ok(d1 && d1.limited);
  assert.equal(d1.resetEstimated, false);
  assert.equal(d1.resetAt, base + (2 * 60 + 15) * 60000);

  const d2 = usageLimits.detectLimit("You've hit your limit · resets 4pm (America/Chicago)", base);
  assert.ok(d2 && d2.limited);
  assert.equal(d2.resetEstimated, false);
  assert.equal(new Date(d2.resetAt).getHours(), 16);
  assert.equal(new Date(d2.resetAt).getMinutes(), 0);

  // A clock time earlier than now rolls forward to tomorrow.
  const d3 = parseResetAt('Usage limit reached, try again at 1:30 PM', base);
  assert.ok(d3 > base);
  assert.equal(new Date(d3).getDate(), 30);
  assert.equal(new Date(d3).getHours(), 13);
  assert.equal(new Date(d3).getMinutes(), 30);

  // Non-limit error returns null.
  assert.equal(usageLimits.detectLimit('SyntaxError: unexpected token', base), null);
});

test('limit menu classifier & safety: never selects upgrade, credits, extra usage, or billing options', () => {
  const menuText = [
    "You've hit your limit · resets 4pm",
    '❯ 1. Switch to extra usage',
    '  2. Upgrade your plan',
    '  3. Buy credits',
    '  4. Stop and wait for limit to reset',
  ].join('\n');
  const menu = parseChoice(menuText);
  assert.ok(menu);
  assert.equal(usageLimits.isLimitMenu(menu, menuText), true);
  assert.equal(usageLimits.isForbiddenLimitOption('Switch to extra usage'), true);
  assert.equal(usageLimits.isForbiddenLimitOption('Upgrade your plan'), true);
  assert.equal(usageLimits.isForbiddenLimitOption('Buy credits'), true);
  assert.equal(usageLimits.isForbiddenLimitOption('Stop and wait for limit to reset'), false);
  assert.deepEqual(usageLimits.safeDismissOption(menu), { n: 4, label: 'Stop and wait for limit to reset' });

  // A menu with ONLY paid options has NO safe dismiss option (null -> Escape only).
  const onlyPaidText = [
    "You've hit your usage limit",
    '❯ 1. Upgrade to Max plan',
    '  2. Buy extra credits',
  ].join('\n');
  const onlyPaid = parseChoice(onlyPaidText);
  assert.equal(usageLimits.isLimitMenu(onlyPaid, onlyPaidText), true);
  assert.equal(usageLimits.safeDismissOption(onlyPaid), null);
});

test('headed limit menu: closes via Escape without choosing upgrade/credits, pauses jobs, and choose() refuses forbidden options with 403', async (t) => {
  const home = tempDir('anvil-lim-menu-');
  const proj = path.join(home, 'demo');
  fs.mkdirSync(proj);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const paidOnlyMenu = [
    "You've hit your limit · resets in 2 hours",
    '❯ 1. Upgrade to Max plan',
    '  2. Switch to extra usage',
    '  3. Buy credits',
  ].join('\n');
  const cleanIdle = `${RULE}\n❯ \n${RULE}`;

  let currentScreen = paidOnlyMenu;
  const sentKeys = [];
  const sentTexts = [];
  let fakeNow = Date.UTC(2026, 11, 29, 18, 0, 0);
  const bus = new EventEmitter();
  const events = [];
  bus.on('agent.event', (ev) => events.push(ev));

  const ctx = {
    config: { home, claudeBin: 'claude', repoDir: REPO, url: 'http://127.0.0.1:1', token: 't' },
    bus,
    log: () => {},
    now: () => fakeNow,
    settings: { get: () => ({ pm: { model: 'claude-sonnet-5-6' }, agents: { defaultMode: 'headed', model: 'claude-sonnet-5-6', maxPerCarrier: { claude: 4 }, approvedFallbackModels: [] } }) },
    projects: { resolve: () => ({ name: 'demo', path: proj }), chatOf: () => null, setChat: () => {} },
    tmux: {
      newSession: async () => {},
      hasSession: async () => true,
      capture: async () => currentScreen,
      sendKeys: async (sess, ...keys) => {
        sentKeys.push(keys);
        if (keys.includes('Escape')) currentScreen = cleanIdle;
      },
      sendText: async (sess, text) => { sentTexts.push({ sess, text }); },
      kill: async () => {},
    },
    docs: { hasDoc: () => false, findDoc: () => { throw new Error('no docs'); } },
    pm: { inTurn: () => false, currentChat: () => null },
  };
  const agents = agentsModule.create(ctx);
  t.after(() => agents.close());

  const a1 = await agents.start({ project: 'demo', mode: 'headed', task: 'task one', name: 'c-1' });
  const a2 = await agents.start({ project: 'demo', mode: 'headed', task: 'task two', name: 'c-2' });

  // Defense-in-depth: direct choose() on a forbidden upgrade/credits option is refused with 403.
  await assert.rejects(() => agents.choose(a1.id, 1), (err) => err.status === 403 && /upgrade or credits/i.test(err.message));
  await assert.rejects(() => agents.choose(a1.id, 3), (err) => err.status === 403);

  // Wait for screen poll tick (~1s) to detect the limit menu, close it with Escape (never Enter!), and pause BOTH claude jobs.
  const end = Date.now() + 5000;
  while (Date.now() < end && agents.get(a1.id).status !== 'paused') {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(agents.get(a1.id).status, 'paused');
  assert.equal(agents.get(a2.id).status, 'paused', 'other running job on the same carrier is paused too');
  assert.ok(sentKeys.some((k) => k.includes('Escape')), 'sent Escape to dismiss menu');
  assert.equal(sentKeys.some((k) => k.includes('Enter')), false, 'NEVER pressed Enter on paid-only limit menu');
  assert.ok(events.some((e) => e.kind === 'paused' && e.agent.id === a1.id));

  // Carrier limits status reports the active limit and both paused jobs.
  const status = agents.carrierLimits();
  assert.ok(status.limits.claude);
  assert.equal(status.paused.length, 2);

  // Advance clock past the 2-hour reset -> tickLimits() automatically resumes both jobs!
  fakeNow += 2 * 3600 * 1000 + 5000;
  await agents.tickLimits();
  assert.equal(agents.get(a1.id).status, 'working');
  assert.equal(agents.get(a2.id).status, 'working');
  assert.equal(Object.keys(agents.carrierLimits().limits).length, 0);
  assert.equal(sentTexts.length, 2);
});

test('approved fallback model resumes paused job on the model Robin okayed, and per-carrier cap blocks excess concurrent runs', async (t) => {
  const home = tempDir('anvil-cap-fb-');
  const proj = path.join(home, 'demo');
  fs.mkdirSync(proj);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  let approved = [];
  let maxPer = { claude: 2, codex: 2, agy: 2 };
  const launches = [];
  let screenNow = `${RULE}\n❯ \n${RULE}`;
  const bus = new EventEmitter();

  const ctx = {
    config: { home, claudeBin: 'claude', repoDir: REPO, url: 'http://127.0.0.1:1', token: 't' },
    bus,
    log: () => {},
    settings: {
      get: () => ({
        pm: { model: 'claude-sonnet-5-6' },
        agents: { defaultMode: 'headed', model: 'claude-sonnet-5-6', maxPerCarrier: maxPer, approvedFallbackModels: approved },
      }),
    },
    projects: { resolve: () => ({ name: 'demo', path: proj }), chatOf: () => null, setChat: () => {} },
    tmux: {
      newSession: async (name, cwd, argv) => { launches.push({ name, argv }); },
      hasSession: async () => true,
      capture: async () => screenNow,
      sendKeys: async () => { screenNow = `${RULE}\n❯ \n${RULE}`; },
      sendText: async () => {},
      kill: async () => {},
    },
    docs: { hasDoc: () => false, findDoc: () => { throw new Error('no docs'); } },
    pm: { inTurn: () => false, currentChat: () => null },
  };
  const agents = agentsModule.create(ctx);
  t.after(() => agents.close());

  // Cap of 2 on claude: first two start immediately; third is queued (never lost), and starts automatically when one stops!
  const a1 = await agents.start({ project: 'demo', mode: 'headed', task: 'job 1', name: 'cap-1' });
  const a2 = await agents.start({ project: 'demo', mode: 'headed', task: 'job 2', name: 'cap-2' });
  const q3 = await agents.start({ project: 'demo', mode: 'headed', task: 'job 3', name: 'cap-3' });
  assert.equal(q3.queued, true);
  assert.equal(q3.ahead, 0);
  assert.equal(agents.carrierLimits().queue.length, 1);

  // Stop one -> slot frees -> queued cap-3 starts automatically with its whole task!
  await agents.stop(a2.id);
  const waitStart = Date.now() + 3000;
  while (Date.now() < waitStart && !agents.list().find((x) => x.name === 'cap-3')) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const a3 = agents.list().find((x) => x.name === 'cap-3');
  assert.ok(a3, 'queued start_agent launched automatically once a slot freed');
  assert.equal(a3.status, 'working');
  assert.equal(a3.task, 'job 3');
  assert.equal(agents.carrierLimits().queue.length, 0);

  // Now Robin okays codex/gpt-6.3-astra as a fallback model and claude hits a limit menu -> auto-resumes on codex!
  approved = ['codex/gpt-6.3-astra'];
  screenNow = "You've hit your usage limit · resets in 3 hours\n❯ 1. Upgrade plan\n  2. Stop and wait for limit to reset";
  const end = Date.now() + 5000;
  while (Date.now() < end && agents.get(a1.id).model !== 'codex/gpt-6.3-astra') {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(agents.get(a1.id).model, 'codex/gpt-6.3-astra');
  assert.equal(agents.get(a1.id).status, 'working');
  assert.equal(agents.get(a1.id).resumedFromModel, 'claude-sonnet-5-6');
});

test('settings validation for agents.maxPerCarrier and agents.approvedFallbackModels', (t) => {
  const home = tempDir('anvil-set-lim-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const s = settingsModule.create({ config: { home }, bus: new EventEmitter() });

  const ok = s.update({ agents: { maxPerCarrier: { agy: 2, claude: null }, approvedFallbackModels: ['codex/gpt-6.3-astra', 'agy/gemini-4-neon-high'] } });
  assert.equal(ok.agents.maxPerCarrier.agy, 2);
  assert.equal(ok.agents.maxPerCarrier.claude, null);
  assert.deepEqual(ok.agents.approvedFallbackModels, ['codex/gpt-6.3-astra', 'agy/gemini-4-neon-high']);

  assert.throws(() => s.update({ agents: { maxPerCarrier: { bogus: 2 } } }), (e) => e.status === 400);
  assert.throws(() => s.update({ agents: { maxPerCarrier: { claude: 0 } } }), (e) => e.status === 400);
  assert.throws(() => s.update({ agents: { maxPerCarrier: { claude: 99 } } }), (e) => e.status === 400);
  assert.throws(() => s.update({ agents: { approvedFallbackModels: ['local/qwen4-35b-a3b'] } }), (e) => e.status === 400);
  assert.throws(() => s.update({ agents: { approvedFallbackModels: ['not-a-model'] } }), (e) => e.status === 400);
});

test('headed agy idle detection: stays working while busy, then transitions to waiting + emits finished when idle prompt returns', async (t) => {
  const home = tempDir('anvil-agy-idle-');
  const proj = path.join(home, 'demo');
  fs.mkdirSync(proj);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const busyCapture = agyScreen(
    ['Antigravity CLI (gemini-4-neon-high)', '> fix the shader', '⠋ Working... (esc to cancel)'],
    '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
  );
  const idleCapture = agyScreen([
    'Antigravity CLI (gemini-4-neon-high)',
    '> fix the shader',
    'Fixed the fragment shader specular term and ran all 12 tests.',
    'All tests pass.',
  ]);
  assert.equal(usageLimits.isAgyBusyScreen(busyCapture), true);
  assert.equal(usageLimits.isAgyIdleScreen(busyCapture), false);
  assert.equal(usageLimits.isAgyIdleScreen(idleCapture), true);
  assert.equal(
    usageLimits.extractAgyLastReply(idleCapture),
    'Fixed the fragment shader specular term and ran all 12 tests.\nAll tests pass.',
  );

  let screenNow = busyCapture;
  const bus = new EventEmitter();
  const events = [];
  bus.on('agent.event', (ev) => events.push(ev));

  const ctx = {
    config: { home, claudeBin: 'claude', agyBin: 'agy', repoDir: REPO, url: 'http://127.0.0.1:1', token: 't' },
    bus,
    log: () => {},
    settings: { get: () => ({ pm: { model: 'claude-sonnet-5-6' }, agents: { defaultMode: 'headed', model: 'agy/gemini-4-neon-high' } }) },
    projects: { resolve: () => ({ name: 'demo', path: proj }), chatOf: () => null, setChat: () => {} },
    tmux: {
      newSession: async () => {},
      hasSession: async () => true,
      capture: async () => screenNow,
      sendKeys: async () => {},
      sendText: async () => {},
      kill: async () => {},
    },
    docs: { hasDoc: () => false, findDoc: () => { throw new Error('no docs'); } },
    pm: { inTurn: () => false, currentChat: () => null },
  };
  const agents = agentsModule.create(ctx);
  t.after(() => agents.close());

  const a = await agents.start({ project: 'demo', mode: 'headed', model: 'agy/gemini-4-neon-high', task: 'fix the shader' });
  assert.equal(a.status, 'working');

  // While busy, stays working and sends no finished event.
  await new Promise((r) => setTimeout(r, 1400));
  assert.equal(agents.get(a.id).status, 'working');
  assert.equal(events.filter((e) => e.kind === 'finished').length, 0);

  // Switch screen to idle prompt -> transitions to waiting and emits finished with extracted reply.
  screenNow = idleCapture;
  const end = Date.now() + 5000;
  while (Date.now() < end && agents.get(a.id).status !== 'waiting') {
    await new Promise((r) => setTimeout(r, 100));
  }
  const done = agents.get(a.id);
  assert.equal(done.status, 'waiting');
  assert.match(done.lastMessage, /Fixed the fragment shader specular term/);
  const fin = events.find((e) => e.kind === 'finished' && e.agent.id === a.id);
  assert.ok(fin, 'PM receives finished event when headed agy returns to idle prompt');
  assert.match(fin.text, /All tests pass/);
});

test('queued message on a busy agent is never reported as needs permission (attention)', async (t) => {
  // Unit checks on screen detectors.
  const queuedScreen = [
    '✶ Percolating… (18s · esc to interrupt)',
    '  Press up to edit queued messages',
    RULE,
    '❯ follow up after this',
    RULE,
    '  esc to interrupt · 1 queued',
  ].join('\n');
  assert.equal(isQueuedScreen(queuedScreen), true);
  assert.equal(isBusyScreen(queuedScreen), true);
  assert.equal(isQueuedScreen(`${RULE}\n❯ stuck on idle\n${RULE}`), false);
  assert.equal(isBusyScreen(`${RULE}\n❯ stuck on idle\n${RULE}`), false);

  const home = tempDir('anvil-queued-');
  const proj = path.join(home, 'demo');
  fs.mkdirSync(proj);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const bus = new EventEmitter();
  const attentionEvents = [];
  bus.on('agent.event', (ev) => { if (ev.kind === 'attention') attentionEvents.push(ev); });

  const ctx = {
    config: { home, claudeBin: 'claude', repoDir: REPO, url: 'http://127.0.0.1:1', token: 't' },
    bus,
    log: () => {},
    settings: { get: () => ({ pm: { model: 'claude-sonnet-5-6' }, agents: { defaultMode: 'headed', model: 'claude-sonnet-5-6' } }) },
    projects: { resolve: () => ({ name: 'demo', path: proj }), chatOf: () => null, setChat: () => {} },
    tmux: {
      newSession: async () => {},
      hasSession: async () => true,
      capture: async () => queuedScreen,
      sendKeys: async () => {},
      sendText: async () => {
        const err = new Error('message left unsent in the prompt box after 3 tries');
        err.unsent = true;
        err.busy = true;
        throw err;
      },
      kill: async () => {},
    },
    docs: { hasDoc: () => false, findDoc: () => { throw new Error('no docs'); } },
    pm: { inTurn: () => false, currentChat: () => null },
  };
  const agents = agentsModule.create(ctx);
  t.after(() => agents.close());

  const a = await agents.start({ project: 'demo', mode: 'headed', task: 'long build' });
  assert.equal(a.status, 'working');

  // Sending a follow-up while busy does NOT error and does NOT emit attention ("needs permission").
  const res = await agents.send(a.id, 'also check logs when done');
  assert.equal(res.status, 'working');
  assert.equal(res.queued, true);
  assert.equal(agents.get(a.id).status, 'working');
  assert.equal(agents.get(a.id).attention, '');
  assert.equal(attentionEvents.length, 0);

  // A Notification hook about a queued message is also never treated as permission.
  agents.handleHook('Notification', { anvilAgentId: a.id, message: 'Message queued (permission check not needed)' });
  assert.equal(agents.get(a.id).status, 'working');
  assert.equal(attentionEvents.length, 0);
});

test('headed agy busy check: compacted conversation with braille spinner thinking line and queued message stays busy (not idle)', () => {
  // Exact failure shape reported after Conversation compacted: 8-dot braille spinner ('⣻') + long thinking text + elapsed seconds + queued message below.
  const compactedBusyScreen = [
    '  Conversation compacted',
    '',
    '  ⣻ Bus events drive the recording prompt workflow ... 18s',
    '  Queued: Robin added more about the recorder...',
    RULE,
    '> ',
    RULE,
    '  Gemini Neon (Medium) · accept edits',
  ].join('\n');
  assert.equal(usageLimits.isAgyBusyScreen(compactedBusyScreen), true);
  assert.equal(usageLimits.isAgyIdleScreen(compactedBusyScreen), false);

  // A long thinking line with ellipsis + elapsed seconds even without a spinner char must also count as busy.
  const longThinkingNoSpinner = [
    '  Conversation compacted',
    '  Bus events drive the recording prompt workflow ... 18s',
    RULE,
    '> ',
    RULE,
  ].join('\n');
  assert.equal(usageLimits.isAgyBusyScreen(longThinkingNoSpinner), true);
  assert.equal(usageLimits.isAgyIdleScreen(longThinkingNoSpinner), false);

  // A queued message shown under the box (or above it) must count as busy even without spinner text.
  const queuedOnlyScreen = [
    '  Conversation compacted',
    '  Press up to edit queued messages',
    RULE,
    '> ',
    RULE,
    '  1 queued',
  ].join('\n');
  assert.equal(usageLimits.isAgyBusyScreen(queuedOnlyScreen), true);
  assert.equal(usageLimits.isAgyIdleScreen(queuedOnlyScreen), false);

  // Plain idle prompt after Conversation compacted (no spinner, no elapsed thinking line, no queued message) still counts as idle.
  const idleAfterCompact = [
    '  Conversation compacted',
    '',
    '  Finished Part A and committed a09455c.',
    RULE,
    '> ',
    RULE,
    '  Gemini Neon (Medium) · accept edits',
  ].join('\n');
  assert.equal(usageLimits.isAgyBusyScreen(idleAfterCompact), false);
  assert.equal(usageLimits.isAgyIdleScreen(idleAfterCompact), true);
});

test('carrier cap queue: (1) send_to_agent & (2) start_agent queue FIFO at cap and auto-drain, (3) survive restart + cancel, (4) short answers bypass cap, (5) turn-over & background-only agents do not count as running', async (t) => {
  const home = tempDir('anvil-cap-queue-');
  const proj = path.join(home, 'demo');
  fs.mkdirSync(proj);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const sent = [];
  const launches = [];
  const screens = new Map();
  const bus = new EventEmitter();
  const queueEvents = [];
  bus.on('agents.queue', (q) => queueEvents.push(q));

  const mkCtx = () => ({
    config: { home, claudeBin: 'claude', repoDir: REPO, url: 'http://127.0.0.1:1', token: 't' },
    bus,
    log: () => {},
    settings: {
      get: () => ({
        pm: { model: 'claude-sonnet-5-6' },
        agents: { defaultMode: 'headed', model: 'claude-sonnet-5-6', maxPerCarrier: { claude: 2 } },
      }),
    },
    projects: { resolve: () => ({ name: 'demo', path: proj }), chatOf: () => null, setChat: () => {} },
    tmux: {
      newSession: async (name, cwd, argv) => { launches.push({ name, argv }); },
      hasSession: async () => true,
      capture: async (name) => screens.get(name) || `${RULE}\n❯ \n${RULE}`,
      sendKeys: async () => {},
      sendText: async (name, text) => { sent.push({ name, text }); },
      kill: async () => {},
    },
    docs: { hasDoc: () => false, findDoc: () => { throw new Error('no docs'); } },
    pm: { inTurn: () => false, currentChat: () => null },
  });

  const agents = agentsModule.create(mkCtx());
  t.after(() => agents.close());

  // Start 2 running agents (fills cap of 2) plus 1 idle agent (waiting, turn over -> must NOT count as running!).
  const a1 = await agents.start({ project: 'demo', mode: 'headed', task: 'run 1', name: 'w-1' });
  const a2 = await agents.start({ project: 'demo', mode: 'headed', task: 'run 2', name: 'w-2' });
  const aIdle = await agents.start({ project: 'demo', mode: 'headed', task: '', name: 'w-idle' });
  assert.equal(aIdle.status, 'waiting');
  assert.equal(agents.carrierLimits().counts.claude, 2, 'idle agent whose turn is over does not count against cap');

  // (4a) Short answer to an agent waiting on a permission prompt (status: attention) goes through AT ONCE even at cap!
  agents.handleHook('Notification', { anvilAgentId: aIdle.id, notification_type: 'permission_prompt', message: 'Allow Bash?' });
  assert.equal(agents.get(aIdle.id).status, 'attention');
  const permAns = await agents.send(aIdle.id, 'yes');
  assert.equal(permAns.queued, undefined, 'short answer to permission prompt bypasses cap');
  assert.equal(sent.at(-1).text, 'yes');

  // Bring aIdle back to waiting with a question in lastMessage -> (4b) short answer to question also goes through AT ONCE!
  agents.handleHook('Stop', { anvilAgentId: aIdle.id, last_assistant_message: 'Should I run the full build now?' });
  assert.equal(agents.get(aIdle.id).status, 'waiting');
  const qAns = await agents.send(aIdle.id, 'Yes, go ahead');
  assert.equal(qAns.queued, undefined, 'short answer to a question bypasses cap');
  assert.equal(sent.at(-1).text, 'Yes, go ahead');

  // Return aIdle to normal waiting (statement, no question).
  agents.handleHook('Stop', { anvilAgentId: aIdle.id, last_assistant_message: 'All done with the previous step.' });
  assert.equal(agents.get(aIdle.id).status, 'waiting');

  // (1) send_to_agent to idle agent at cap -> queued (0 ahead), message not lost!
  const qSend = await agents.send(aIdle.id, 'Start the next refactor task on server/pm.js');
  assert.equal(qSend.queued, true);
  assert.equal(qSend.ahead, 0);
  assert.ok(qSend.queueId);

  // (2) start_agent at cap -> queued (1 ahead) with its whole task!
  const qStart = await agents.start({ project: 'demo', mode: 'headed', task: 'Whole queued task for w-4', name: 'w-4' });
  assert.equal(qStart.queued, true);
  assert.equal(qStart.ahead, 1);

  // Another queued start to test cancel (2 ahead).
  const qCancel = await agents.start({ project: 'demo', mode: 'headed', task: 'Will be cancelled', name: 'w-cancel' });
  assert.equal(qCancel.queued, true);
  assert.equal(qCancel.ahead, 2);

  // Shows in carrierLimits() and can cancel an item cleanly.
  assert.equal(agents.carrierLimits().queue.length, 3);
  const cancelled = agents.cancelQueued(qCancel.queueId);
  assert.equal(cancelled.ok, true);
  assert.equal(agents.carrierLimits().queue.length, 2);

  // (3) Survives an Anvil restart: close and construct a fresh agents instance from the same home folder!
  agents.close();
  const agents2 = agentsModule.create(mkCtx());
  t.after(() => agents2.close());
  assert.equal(agents2.carrierLimits().queue.length, 2, 'queue survives Anvil restart');
  assert.equal(agents2.carrierLimits().queue[0].id, qSend.queueId);
  assert.equal(agents2.carrierLimits().queue[1].id, qStart.queueId);

  // (5) An agent that only waits on a background job does NOT count as running -> frees a slot & dispatches oldest queued item!
  const bgScreen = [
    '  Running in the background (1 background task)',
    RULE,
    '❯ ',
    RULE,
    '  1 background task · ↓ to manage',
  ].join('\n');
  assert.equal(usageLimits.isBackgroundWaitScreen(bgScreen), true);
  screens.set(`anvil-${a1.id}`, bgScreen);

  // Wait for tickHeaded to mark a1 backgroundOnly -> drains oldest item (qSend to aIdle) automatically!
  const end1 = Date.now() + 4000;
  while (Date.now() < end1 && !sent.some((s) => s.text === 'Start the next refactor task on server/pm.js')) {
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.equal(sent.some((s) => s.text === 'Start the next refactor task on server/pm.js'), true, 'oldest queued send dispatched when slot freed');
  assert.equal(agents2.carrierLimits().queue.length, 1, 'second queued item still waiting at cap');

  // Now finish a2 (Stop hook) -> next oldest queued item (qStart w-4 with whole task) launches automatically!
  agents2.handleHook('Stop', { anvilAgentId: a2.id, last_assistant_message: 'Finished run 2.' });
  const end2 = Date.now() + 4000;
  while (Date.now() < end2 && !agents2.list().find((x) => x.name === 'w-4')) {
    await new Promise((r) => setTimeout(r, 80));
  }
  const w4 = agents2.list().find((x) => x.name === 'w-4');
  assert.ok(w4, 'queued start_agent w-4 started FIFO once second slot freed');
  assert.equal(w4.task, 'Whole queued task for w-4');
  assert.equal(agents2.carrierLimits().queue.length, 0);
});
