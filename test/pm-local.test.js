'use strict';
// Tests for the local Qwen4 model as a PM model (a model whose id starts with "local/"). The PM runs on the opencode runner,
// with the test-only fake runner (test/fake/pm-only-opencode.js), and the local card is a FAKE localModel that implements the
// interface in docs/local-model.md (status, wake, touch, release, onChange). Nothing here touches the real GPU, systemctl,
// nvidia-smi or opencode: the fake card records its calls, and the fake runner stands in for opencode.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const pmModule = require('../server/pm.js');
const unreadModule = require('../server/unread.js');
const pinsModule = require('../server/pins.js');
const failover = require('../server/pm-failover.js');
const { PM_MODELS } = require('../server/settings.js');

const REPO = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fake', 'pm-only-opencode.js');
const OC_LOG = path.join(os.tmpdir(), `anvil-local-test-${process.pid}.jsonl`);
const OC_MODE = path.join(os.tmpdir(), `anvil-local-mode-${process.pid}.json`);
const LOCAL = 'local/qwen4-35b-a3b';
const BASE = 'http://127.0.0.1:8816/v1';
const OK_WAKE = { ok: true, wakeMs: 1500, paused: [], baseURL: BASE };

/**
 * A fake local card with the interface of server/local-model.js. wake() answers the next result in f.wakes (else OK_WAKE);
 * with f.hold set, wake() waits until the test calls f.finishWake(result). Every call is recorded in f.calls.
 */
function fakeLocal() {
  const listeners = new Set();
  const notify = () => {
    for (const fn of listeners) fn(f.status());
  };
  const f = {
    calls: [],
    state: 'off',
    paused: [],
    blocked: null,
    wakes: [],
    hold: false,
    finishWake: null,
    status() {
      return {
        state: f.state, model: LOCAL, baseURL: BASE, since: null, wakeMs: null, idleMinutes: 20, idleAt: null,
        paused: f.paused.map((p) => ({ ...p })), blocked: f.blocked, text: 'fake card',
      };
    },
    wake() {
      f.calls.push('wake');
      const answer = (res) => {
        if (res.ok) {
          f.state = 'ready';
          f.paused = (res.paused || []).map((p) => ({ ...p }));
        } else {
          f.state = 'off';
          f.blocked = res.blocked || null;
        }
        notify();
        return res;
      };
      if (f.hold) {
        return new Promise((resolve) => {
          f.hold = false;
          f.finishWake = (res) => resolve(answer(res));
        });
      }
      return Promise.resolve(answer(f.wakes.length ? f.wakes.shift() : OK_WAKE));
    },
    touch() {
      f.calls.push('touch');
    },
    release(why) {
      f.calls.push(`release:${why}`);
      const resumed = f.paused.map((p) => p.name);
      f.paused = [];
      f.state = 'off';
      notify();
      return Promise.resolve({ resumed });
    },
    // The idle timer's release (the card goes to sleep on its own, the jobs it paused resume).
    idleRelease() {
      f.calls.push('release:idle');
      f.paused = [];
      f.state = 'off';
      notify();
    },
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    listeners,
  };
  return f;
}

/**
 * A PM set to the local model, with the fake runner from config.opencodeBin. local: false leaves ctx.localModel out.
 * ctx overrides go onto the ctx object (e.g. ocTurnMs).
 */
function setup({ pm = {}, local = true, model = LOCAL, ctxExtra = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-local-test-'));
  const bus = new EventEmitter();
  let settings = { pm: { model, autoEvents: true, driving: false, digestMinutes: 0, ...pm } };
  const card = local ? fakeLocal() : null;
  const ctx = {
    config: { home, port: 11999, token: 'testtoken', claudeBin: 'not-used', opencodeBin: FAKE, repoDir: REPO, localModel: { gpuLabel: '04:00' }, imagesMaxBytes: 50 * 1024 * 1024, filesMaxBytes: 50 * 1024 * 1024 },
    bus,
    store: require('../server/store.js'),
    settings: {
      get: () => settings,
      update(patch) {
        settings = { ...settings, pm: { ...settings.pm, ...(patch.pm || {}) } };
        bus.emit('settings', settings);
        return settings;
      },
    },
    log: () => {},
    ...(card ? { localModel: card } : {}),
    ...ctxExtra,
  };
  const rec = { entries: [], statuses: [], partials: [] };
  bus.on('pm.entry', (e) => rec.entries.push(e));
  bus.on('pm.status', (s) => rec.statuses.push(s));
  bus.on('pm.partial', (p) => rec.partials.push(p));
  ctx.unread = unreadModule.create(ctx);
  ctx.pins = pinsModule.create(ctx);
  const pm2 = pmModule.create(ctx);
  return {
    home, pm: pm2, rec, ctx, card,
    cleanup() {
      pm2.shutdown();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Poll until check() returns a truthy value, or fail after ms. */
async function until(check, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** The runs the fake runner recorded, oldest first. */
function allRuns() {
  try {
    return fs.readFileSync(OC_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

/** Sets the mode the fake runner takes on its next runs (see test/fake/pm-only-opencode.js). null: the default reply. */
function setMode(mode) {
  if (mode === null) {
    try { fs.unlinkSync(OC_MODE); } catch { /* none set */ }
    return;
  }
  fs.writeFileSync(OC_MODE, JSON.stringify(mode));
}

/** A message sent to the PM and answered: the card wakes for it (if asleep), the run goes, and the PM is idle again. */
async function askAndWait(h, text) {
  h.pm.send(text);
  await until(() => allRuns().find((r) => r.message === text), `the run for "${text}"`);
  await until(isIdle(h.pm), 'idle after the reply');
}

const entryText = (rec) => rec.entries.filter((e) => e.role === 'system').map((e) => e.text);
const hasEntry = (rec, text) => entryText(rec).some((t) => t === text || t.startsWith(text));
const isIdle = (pm) => () => pm.status().status === 'idle';

before(() => {
  try { fs.unlinkSync(OC_LOG); } catch { /* first run */ }
  process.env.ANVIL_OC_LOG = OC_LOG;
  process.env.ANVIL_OC_MODE_FILE = OC_MODE;
});

after(() => {
  try { fs.unlinkSync(OC_LOG); } catch { /* done */ }
  setMode(null);
});

test('the local model is in PM_MODELS, and the local carrier is not a failover target', () => {
  assert.ok(PM_MODELS.includes(LOCAL), 'the id is in PM_MODELS');
  assert.equal(failover.backendOf(LOCAL), 'local');
  assert.equal(failover.modelSlug(LOCAL), 'qwen4-35b-a3b');
  assert.equal(failover.BACKEND_LABEL.local, 'Qwen4 (local)');
  assert.throws(
    () => failover.cleanFailover({ order: [LOCAL] }, PM_MODELS),
    (e) => e.status === 400,
    'a local model is refused in the failover order',
  );
  assert.throws(
    () => failover.cleanFailover({ primary: LOCAL }, PM_MODELS),
    (e) => e.status === 400,
    'a local model is refused as the failover primary',
  );
  assert.equal(failover.cleanFailover({ order: ['codex/gpt-6.2-astra'] }, PM_MODELS).order[0], 'codex/gpt-6.2-astra');
});

test('the PM wakes the local model on the first message, then answers on the opencode runner', async () => {
  const h = setup();
  try {
    h.pm.start();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.card.calls.includes('wake'), false, 'the start does not wake the card');
    h.pm.send('hello local');
    await until(() => h.card.calls.includes('wake'), 'the first message wakes the local card');
    assert.ok(hasEntry(h.rec, 'Waking Qwen4 on card 04:00 ...'), 'the waking entry comes first');
    await until(() => hasEntry(h.rec, 'Qwen4 ready in '), 'the ready entry');
    assert.equal(entryText(h.rec).find((t) => t.startsWith('Qwen4 ready')), 'Qwen4 ready in 2 s.', 'the wake time is in seconds, rounded');
    const run = await until(() => allRuns().find((r) => r.message === 'hello local'), 'the local run');
    assert.equal(run.model, LOCAL, 'the run gets the local model id as-is');
    assert.equal(run.modelsFetchOff, '1', 'the models.dev fetch is off for the local run');
    const reply = await until(() => h.rec.entries.find((e) => e.role === 'pm' && e.text === 'oc reply: hello local'), 'the local reply');
    assert.ok(reply, 'the reply is in the transcript');
    // The card was touched when the turn started and again when its run ended.
    await until(() => h.card.calls.filter((c) => c === 'touch').length >= 2, 'touch at start and end of the turn');
    assert.equal(h.pm.status().local.state, 'ready', 'the status carries the card state');
  } finally {
    h.cleanup();
  }
});

test('the opencode config gets the local provider block, and only for a local model', async () => {
  const h = setup();
  try {
    h.pm.start();
    h.pm.send('config please');
    await until(() => hasEntry(h.rec, 'Qwen4 ready in '), 'the ready entry');
    const cfg = JSON.parse(fs.readFileSync(path.join(h.home, 'pm', 'opencode.json'), 'utf8'));
    assert.deepEqual(cfg.provider.local.options, { baseURL: BASE, apiKey: 'none' }, 'the server address is the local /v1');
    assert.equal(cfg.provider.local.npm, '@ai-sdk/openai-compatible');
    assert.deepEqual(Object.keys(cfg.provider.local.models), ['qwen4-35b-a3b']);
    assert.equal(cfg.provider.local.models['qwen4-35b-a3b'].limit.context, 65536);
    assert.equal(cfg.provider.local.models['qwen4-35b-a3b'].limit.output, 16384);
    assert.equal(cfg.provider.local.models['qwen4-35b-a3b'].tool_call, true);
    // The MCP server and the permissions are still there next to it.
    assert.ok(cfg.mcp.anvil.environment.ANVIL_TOKEN, 'the MCP entry still holds the PM token');
    // The local model's tools/list is the lite one (no counts or patterns the grammar cannot take).
    assert.equal(cfg.mcp.anvil.environment.ANVIL_SCHEMA_LITE, '1', 'the MCP entry asks for the lite schemas');
  } finally {
    h.cleanup();
  }
  const glm = setup({ model: 'opencode/glm-5.3-flash-free', local: false });
  try {
    glm.pm.start();
    await until(() => fs.existsSync(path.join(glm.home, 'pm', 'opencode.json')), 'the GLM config');
    const cfg = JSON.parse(fs.readFileSync(path.join(glm.home, 'pm', 'opencode.json'), 'utf8'));
    assert.equal(cfg.provider, undefined, 'an opencode model gets no provider block');
    assert.equal(cfg.mcp.anvil.environment.ANVIL_SCHEMA_LITE, undefined, 'an opencode model keeps the full schemas');
  } finally {
    glm.cleanup();
  }
});

test('a message waits while the card wakes, and goes out once the wake is done', async () => {
  const h = setup();
  try {
    h.card.hold = true;
    h.pm.start();
    h.pm.send('held message');
    await until(() => h.card.calls.includes('wake'), 'the message starts the wake');
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(allRuns().filter((r) => r.message === 'held message').length, 0, 'no run while the card wakes');
    assert.equal(h.pm.status().status, 'starting', 'the PM says it is starting');
    assert.equal(h.pm.status().queue, 1, 'the message is kept in the queue');
    assert.equal(h.card.calls.filter((c) => c === 'wake').length, 1, 'one wake, not one per queued message');
    h.card.finishWake({ ...OK_WAKE, paused: [{ name: 'stars-16', mib: 9000, pid: 4, unit: 'stars.scope', how: 'freeze', since: 0 }] });
    await until(() => allRuns().find((r) => r.message === 'held message'), 'the held message runs');
    assert.ok(hasEntry(h.rec, 'Paused: stars-16 (9000 MiB)'), 'the paused job is named');
  } finally {
    h.cleanup();
  }
});

function pendingAlerts(t) {
  const ids = ['a-000001', 'a-000002', 'a-000003', 'a-000004'];
  const h = require('./fake/agent-alerts')(ids.map((id) => ({ id, name: id })));
  t.after(() => h.pm.shutdown());
  const alerts = [];
  h.bus.on('agent.update', (a) => { if (a.pmNotified === false) alerts.push(a); });
  return { ...h, ids, alerts };
}

test('agent alerts: failed local wake surfaces only current unanswered requests, retaining metadata', async (t) => {
  const { agents, pm, settings, ask, finish, ids: [a, b, c, d], alerts } = pendingAlerts(t);
  ask(a, 'build');
  ask(a, 'build');
  agents.handleHook('SessionStart', { anvilAgentId: a, session_id: 'new-session' });
  ask(b, 'answered');
  agents.handleHook('PostToolUse', { anvilAgentId: b });
  ask(c, 'first');
  ask(c, 'replacement');
  ask(d, 'again');
  agents.handleHook('Interrupt', { anvilAgentId: d });
  assert.equal(pm.status().status, 'starting');
  assert.deepEqual(alerts, []);
  settings.autoEvents = false;
  ask(d, 'again'); // Even identical text is a new request after resolution. It already alerted directly.
  assert.deepEqual(alerts.map((x) => x.id), [d]);
  await finish({ ok: false, text: 'No room for the local model.' });
  assert.deepEqual(alerts.map((x) => x.id).sort(), [a, c, d]);
  assert.equal(alerts.find((x) => x.id === a).sessionId, 'new-session');
  assert.equal(alerts.find((x) => x.id === c).attention, 'Codex wants to run: replacement');
  assert.equal(pm.status().queue, 1, 'the merged PM event is still queued for retry');
  assert.equal(pm.transcript().filter((e) => e.role === 'event').length, 6, 'no new PM events on fallback');
});

test('agent alerts: successful local wake delivers the event without a manual alert', async (t) => {
  const { pm, ask, finish, ids: [id], alerts } = pendingAlerts(t);
  ask(id, 'build on wake');
  await finish(OK_WAKE);
  await until(() => pm.transcript().some((e) => e.role === 'pm' && e.text.includes('build on wake')), 'fake PM reply');
  assert.deepEqual(alerts, []);
});

test('agent alerts: a stale wake cannot clear a newer wake or alert for its request', async (t) => {
  const { pm, ask, finish, ids: [id, queued], alerts } = pendingAlerts(t);
  ask(id, 'first');
  ask(queued, 'still waiting');
  pm.restart();
  ask(id, 'second');
  await finish({ ok: false });
  assert.equal(pm.status().status, 'starting');
  assert.deepEqual(alerts, []);
  await finish(new Error('wake rejected'));
  assert.deepEqual(alerts.map((a) => a.attention).sort(), ['Codex wants to run: second', 'Codex wants to run: still waiting']);
});

test('agent alerts: a replacement wake that succeeds or starts with a discarded queue stays quiet', async (t) => {
  const { pm, ask, finish, ids: [id], alerts } = pendingAlerts(t);
  ask(id, 'kept');
  pm.restart();
  await finish({ ok: false });
  await finish(OK_WAKE);
  await until(() => pm.transcript().some((e) => e.role === 'pm' && e.text.includes('kept')), 'reply after restart');
  pm.restart();
  ask(id, 'discarded');
  pm.stop();
  await finish({ ok: false });
  await finish({ ok: false });
  assert.deepEqual(alerts, []);
});

test('a blocked wake keeps the message queued, and the next message tries the wake again', async () => {
  const h = setup();
  try {
    h.card.wakes.push({ ok: false, reason: 'no-room', text: 'Qwen4 cannot start: it needs 18 GB and card 04:00 has 9 GB free.', detail: '' });
    h.pm.start();
    h.pm.send('kept message');
    await until(() => hasEntry(h.rec, 'Qwen4 cannot start'), 'the blocked entry');
    assert.equal(h.pm.status().status, 'down', 'the PM is not up, and stays selected');
    assert.equal(h.pm.status().model, LOCAL, 'the local model is still the PM model');
    assert.equal(h.pm.status().queue, 1, 'the message is kept in the queue');
    assert.equal(allRuns().filter((r) => r.message === 'kept message').length, 0, 'no run while the card is blocked');
    h.pm.send('second message');
    await until(() => allRuns().find((r) => r.message === 'kept message'), 'the kept message runs after the retry');
    assert.equal(h.card.calls.filter((c) => c === 'wake').length, 2, 'the new message tried the wake again');
  } finally {
    h.cleanup();
  }
});

test('a PM with no local model on the server says so clearly, and keeps the message', async () => {
  const h = setup({ local: false });
  try {
    const before = allRuns().length;
    h.pm.start();
    h.pm.send('no card here');
    await until(() => hasEntry(h.rec, 'The local Qwen4 model is not set up'), 'the not-set-up entry');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(allRuns().length, before, 'no run without a card');
    assert.equal(h.pm.status().status, 'down');
    assert.equal(h.pm.status().queue, 1, 'the message is kept');
    assert.equal(h.pm.status().local.state, 'off', 'the status stands in for a sleeping card');
  } finally {
    h.cleanup();
  }
});

test('leaving the local model frees the card and says what resumed', async () => {
  const h = setup({ pm: {} });
  try {
    h.card.wakes.push({ ...OK_WAKE, paused: [{ name: 'stars-16', mib: 9000, pid: 4, unit: 'stars.scope', how: 'freeze', since: 0 }] });
    h.pm.start();
    await askAndWait(h, 'warm up');
    h.ctx.settings.update({ pm: { model: 'opencode/glm-5.3-flash-free' } });
    await until(() => hasEntry(h.rec, 'Qwen4 unloaded; resumed: stars-16.'), 'the unloaded entry');
    assert.ok(h.card.calls.includes('release:switched'), 'the card was released with why = switched');
    assert.equal(h.pm.status().model, 'opencode/glm-5.3-flash-free');
    assert.equal(h.pm.status().local, null, 'no local status for another model');
  } finally {
    h.cleanup();
  }
});

test('the card going to sleep while idle is noticed: the next message wakes it again', async () => {
  const h = setup();
  try {
    h.pm.start();
    await askAndWait(h, 'first');
    h.card.idleRelease();
    await until(() => hasEntry(h.rec, 'Qwen4 is asleep and its card is free. Your next message wakes it.'), 'the asleep entry');
    assert.equal(h.pm.status().status, 'down', 'the PM shows down while the card sleeps');
    assert.equal(h.pm.status().local.state, 'off');
    h.pm.send('wake up please');
    await until(() => allRuns().find((r) => r.message === 'wake up please'), 'the run after the wake');
    assert.equal(h.card.calls.filter((c) => c === 'wake').length, 2, 'the message woke the card');
  } finally {
    h.cleanup();
  }
});

test('a local turn that runs past the watchdog is cut off with the Qwen4 text, and never counts as a usage limit', async () => {
  const h = setup({ pm: { failover: { ...failover.DEFAULT_FAILOVER, enabled: true, order: ['codex/gpt-6.2-astra'] } }, ctxExtra: { ocTurnMs: 300 } });
  try {
    h.pm.start();
    await askAndWait(h, 'warm up');
    setMode({ mode: 'hang' });
    h.pm.send('this one hangs');
    await until(() => hasEntry(h.rec, 'The local Qwen4 reply took too long, so it was cut off.'), 'the cut-off entry');
    assert.equal(h.rec.entries.some((e) => typeof e.text === 'string' && e.text.startsWith('PM now on')), false, 'no failover');
    assert.equal(h.pm.status().model, LOCAL, 'the PM stays on the local model');
    assert.deepEqual(h.pm.failoverState().limited, {}, 'the local model is not marked as limited');
  } finally {
    setMode(null);
    h.cleanup();
  }
});

test('shutdown stops listening to the card and does not release it', async () => {
  const h = setup();
  h.pm.start();
  await askAndWait(h, 'hello');
  h.pm.shutdown();
  assert.equal(h.card.listeners.size, 0, 'the PM stopped listening to the card');
  assert.ok(!h.card.calls.some((c) => c.startsWith('release')), 'shutdown does not release the card');
  fs.rmSync(h.home, { recursive: true, force: true });
});

test('a boot with the local model selected and its card asleep does not wake it; the first message does', async () => {
  const h = setup();
  try {
    h.pm.start();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.card.calls.includes('wake'), false, 'no wake at boot');
    assert.equal(h.rec.entries.some((e) => typeof e.text === 'string' && e.text.startsWith('Waking Qwen4')), false, 'no waking entry at boot');
    assert.equal(h.pm.status().status, 'down', 'the PM waits, not up');
    assert.equal(h.pm.status().model, LOCAL, 'the local model stays selected');
    h.pm.send('after boot');
    await until(() => allRuns().find((r) => r.message === 'after boot'), 'the run after the first message');
    assert.equal(h.card.calls.filter((c) => c === 'wake').length, 1, 'the message woke the card once');
  } finally {
    h.cleanup();
  }
});

test('a boot with the local model selected and its card already ready takes the PM at once, without a wake', async () => {
  const h = setup();
  try {
    h.card.state = 'ready';
    h.pm.start();
    assert.equal(h.pm.status().status, 'idle', 'the runner is up at once');
    assert.equal(h.card.calls.includes('wake'), false, 'no wake');
    assert.equal(h.rec.entries.some((e) => typeof e.text === 'string' && (e.text.startsWith('Waking Qwen4') || e.text.startsWith('Paused:'))), false, 'no waking or pause entries');
    h.pm.send('card was ready');
    await until(() => allRuns().find((r) => r.message === 'card was ready'), 'the run on the ready card');
    assert.equal(h.card.calls.includes('wake'), false, 'still no wake');
    assert.equal(h.card.calls.filter((c) => c === 'touch').length >= 1, true, 'the turn touches the card');
  } finally {
    h.cleanup();
  }
});
