'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for the agy mode of server/pm.js (a model whose id starts with "agy/"): a temp ANVIL_HOME with the test-only fake
// agy runner (test/fake/pm-only-agy.js). Each turn is one `agy -p` spawn that prints one JSON object when it is done.
// Never touches the real agy.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const pmModule = require('../server/pm.js');
const usageModule = require('../server/usage.js');
const unreadModule = require('../server/unread.js');
const pinsModule = require('../server/pins.js');
const { PM_MODELS, DEFAULTS } = require('../server/settings.js');
const effort = require('../server/effort.js');

const REPO = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fake', 'pm-only-agy.js');
const AGY_LOG = path.join(os.tmpdir(), `anvil-agy-test-${process.pid}.jsonl`);
const AGY_MODE = path.join(os.tmpdir(), `anvil-agy-mode-${process.pid}.json`);
const MODEL = 'agy/gemini-4-carbon-medium';

let harness;

/** A PM set to the agy model, with the fake runner from config.agyBin. */
function setup(pmOverrides = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-agy-test-'));
  const bus = new EventEmitter();
  let settings = { pm: { model: MODEL, autoEvents: true, driving: false, digestMinutes: 0, ...pmOverrides } };
  const ctx = {
    config: { home, port: 11999, token: 'testtoken', claudeBin: 'not-used', agyBin: FAKE, repoDir: REPO, imagesMaxBytes: 50 * 1024 * 1024, filesMaxBytes: 50 * 1024 * 1024 },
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
  };
  const rec = { entries: [], statuses: [], partials: [] };
  bus.on('pm.entry', (e) => rec.entries.push(e));
  bus.on('pm.status', (s) => rec.statuses.push(s));
  bus.on('pm.partial', (p) => rec.partials.push(p));
  ctx.unread = unreadModule.create(ctx);
  ctx.pins = pinsModule.create(ctx);
  const pm = pmModule.create(ctx);
  return { home, pm, rec, ctx, cleanup() { pm.shutdown(); fs.rmSync(home, { recursive: true, force: true }); } };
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

/** The runs the fake recorded, last k entries parsed. */
function runs(k = 1) {
  try {
    const lines = fs.readFileSync(AGY_LOG, 'utf8').split('\n').filter(Boolean);
    return lines.slice(-k).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

/** Sets the mode the fake runner takes on its next runs (see test/fake/pm-only-agy.js). null: the default reply. */
function setMode(mode) {
  if (mode === null) {
    try { fs.unlinkSync(AGY_MODE); } catch { /* none set */ }
    return;
  }
  fs.writeFileSync(AGY_MODE, JSON.stringify(mode));
}

/** Whether the PM's status is idle (the runner is up and no turn is in flight). */
const isIdle = (pm) => () => pm.status().status === 'idle';

before(() => {
  try { fs.unlinkSync(AGY_LOG); } catch { /* first run */ }
  process.env.ANVIL_AGY_LOG = AGY_LOG;
  process.env.ANVIL_AGY_MODE_FILE = AGY_MODE;
});

after(() => {
  try { fs.unlinkSync(AGY_LOG); } catch { /* done */ }
  setMode(null);
});

test('the agy runner answers a message, with the model id after agy/ and the prompt first', async () => {
  harness = setup();
  const { home, pm, rec } = harness;
  pm.start();
  assert.ok(rec.statuses.some((s) => s.status === 'idle'), 'the runner is up and idle');
  pm.send('what is up');
  const pmEntry = await until(() => rec.entries.find((e) => e.role === 'pm' && e.text.startsWith('agy reply:')), 'the fake PM reply');
  assert.equal(pmEntry.text, 'agy reply: what is up');
  const first = await until(() => runs(1)[0], 'the fake run record');
  assert.equal(first.model, 'gemini-4-carbon-medium', 'the agy/ prefix is stripped');
  assert.equal(first.askedSession, null, 'a new conversation has no --conversation');
  assert.ok(first.message.endsWith('\n\nwhat is up'), 'the message follows the PM prompt');
  assert.ok(first.message.length > 'what is up'.length + 100, 'the PM prompt leads the first message');
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'pm', 'state.json'), 'utf8'));
  assert.equal(saved.agySessionId, first.sessionId, 'the conversation id was saved for the next turn');
  assert.equal(pm.status().sessionId, first.sessionId, 'the status carries the agy conversation id');
  assert.equal(fs.existsSync(path.join(home, 'pm', 'opencode.json')), false, 'agy gets no opencode config (it has no MCP tools)');
});

test('the next message resumes the same agy conversation, without the prompt again', async () => {
  const { rec, pm } = harness;
  const first = runs(1)[0];
  pm.send('and now two');
  await until(() => rec.entries.some((e) => e.role === 'pm' && e.text === 'agy reply: and now two'), 'the second reply');
  const second = runs(1)[0];
  assert.equal(second.askedSession, first.sessionId, 'the run resumes with --conversation');
  assert.equal(second.message, 'and now two', 'the message goes as it is');
  await until(isIdle(pm), 'back to idle');
});

test('a message that starts with "-" is the -p value, and an image is named by its path', async () => {
  setMode(null);
  const h = setup();
  const imgPath = path.join(os.tmpdir(), 'anvil-agy-test-x.png');
  h.ctx.images = { read: () => ({ type: 'image/png', buffer: Buffer.from('x'), path: imgPath }) };
  try {
    h.pm.start();
    h.pm.send('- read this list', 'typed', ['img-1']);
    await until(() => h.rec.entries.some((e) => e.role === 'pm' && e.text.startsWith('agy reply: Attached images')), 'the reply');
    const run = runs(1)[0];
    const at = run.argv.indexOf('-p');
    assert.ok(run.argv[at + 1].includes('- read this list'), 'the message is the -p value');
    assert.ok(run.argv[at + 1].endsWith(`\n\nAttached images (saved files): ${imgPath}`), 'the image path is named at the end');
    assert.deepEqual(run.argv.filter((a) => a === '-f'), [], 'agy gets no -f flag');
  } finally {
    h.cleanup();
  }
});

test('a saved agy conversation id is resumed after a restart', async () => {
  setMode(null);
  const h = setup();
  try {
    fs.mkdirSync(path.join(h.home, 'pm'), { recursive: true });
    fs.writeFileSync(path.join(h.home, 'pm', 'state.json'), JSON.stringify({ sessionId: null, ocSessionId: null, agySessionId: 'saved-conv-1' }));
    h.pm.start();
    h.pm.send('still there');
    await until(() => h.rec.entries.some((e) => e.role === 'pm' && e.text === 'agy reply: still there'), 'the reply');
    assert.equal(runs(1)[0].askedSession, 'saved-conv-1', 'the saved conversation is resumed');
  } finally {
    h.cleanup();
  }
});

test('a FAILED status is a failed reply that names the status', async () => {
  setMode({ mode: 'error' });
  const h = setup();
  try {
    h.pm.start();
    h.pm.send('this fails');
    await until(() => h.rec.entries.some((e) => e.role === 'system' && e.text === 'PM reply failed (FAILED).'), 'the failed line');
    await until(isIdle(h.pm), 'back to idle');
    assert.equal(h.rec.entries.some((e) => e.role === 'pm' && e.text.includes('this fails')), false, 'no reply is written');
  } finally {
    setMode(null);
    h.cleanup();
  }
});

test('output that is not JSON from a clean exit is a failed reply', async () => {
  setMode({ mode: 'garbage' });
  const h = setup();
  try {
    h.pm.start();
    h.pm.send('garbage out');
    await until(() => h.rec.entries.some((e) => e.role === 'system' && e.text === 'PM reply failed (agy gave no answer).'), 'the failed line');
    await until(isIdle(h.pm), 'back to idle');
  } finally {
    setMode(null);
    h.cleanup();
  }
});

test('a crash is retried for the next message, as opencode runs are', async () => {
  setMode({ mode: 'crash' });
  const h = setup();
  try {
    h.pm.start();
    h.pm.send('crash once');
    await until(() => h.rec.entries.some((e) => e.role === 'system' && e.text === 'PM reply failed. Trying the next message again shortly.'), 'the retry line');
    setMode(null);
    h.pm.send('after the crash');
    await until(() => h.rec.entries.some((e) => e.role === 'pm' && e.text === 'agy reply: after the crash'), 'the reply after the crash');
  } finally {
    setMode(null);
    h.cleanup();
  }
});

test('a hung agy turn is cut off by the watchdog, and the next message still gets a reply', async () => {
  setMode({ mode: 'hang' });
  const h = setup();
  try {
    h.pm.start();
    h.ctx.ocTurnMs = 300;
    h.pm.send('this one hangs');
    await until(() => h.rec.entries.some((e) => e.role === 'system' && e.text.startsWith('The GLM reply took too long')), 'the cut-off line');
    await until(isIdle(h.pm), 'the status goes back to idle, not thinking');
    setMode(null);
    h.pm.send('after the cut');
    await until(() => h.rec.entries.some((e) => e.role === 'pm' && e.text === 'agy reply: after the cut'), 'the reply after the cut');
  } finally {
    setMode(null);
    h.cleanup();
  }
});

test('settings: the agy models are picker ids, and the default PM is Claude Sonnet 5.5', () => {
  assert.equal(DEFAULTS.pm.model, 'claude-sonnet-5-5');
  assert.ok(PM_MODELS.includes('agy/gemini-4-carbon-medium'));
  assert.ok(PM_MODELS.includes('agy/gpt-oss-120b-medium'));
  assert.equal(PM_MODELS.filter((m) => m.startsWith('agy/')).length, 27, 'every id from agy models');
});

test('effort: agy models take no effort flag, and a Fable-style default never applies to them', () => {
  assert.equal(effort.isAgy('agy/gemini-4-carbon-medium'), true);
  assert.equal(effort.isAgy('opencode/glm-5.3-flash-free'), false);
  assert.equal(effort.effortFor('agy/gemini-4-carbon-medium', undefined), null);
  assert.equal(effort.effortFor('agy/gemini-4-carbon-medium', 'high'), null);
});

test('usage: agy PM turns and 429 quota resets are persisted into agy-usage.json', async () => {
  const h = setup();
  const agyUsageFile = path.join(h.home, 'agy-usage.json');
  const meter = usageModule.create(h.ctx, {
    claudeCredentials: path.join(h.home, 'no-claude'),
    openrouterKeyFiles: [path.join(h.home, 'no-or')],
    runpodKeyFile: path.join(h.home, 'no-rp'),
    elevenlabsKeyFile: path.join(h.home, 'no-el'),
    opencodeBin: path.join(h.home, 'no-oc'),
    opencodeConfigs: [],
    metaKeyFile: path.join(h.home, 'no-meta'),
    nvidiaSmi: path.join(h.home, 'no-smi'),
    agyBin: FAKE,
    agyUsageFile,
  });
  h.ctx.usage = meter;
  try {
    setMode({ usage: { input_tokens: 700, output_tokens: 300, total_tokens: 1000 }, num_turns: 2 });
    h.pm.start();
    h.pm.send('count these tokens');
    await until(() => h.rec.entries.some((e) => e.role === 'pm' && e.text === 'agy reply: count these tokens'), 'PM reply');
    await until(isIdle(h.pm), 'PM idle after turn');

    let g = meter.snapshot().providers.find((p) => p.id === 'gemini');
    assert.ok(g && g.agy, 'gemini segment populated');
    assert.equal(g.agy.w5h.tokens, 1000);
    assert.equal(g.agy.w5h.turns, 2);
    const carbon = g.agy.families.find((f) => f.id === 'carbon');
    assert.deepEqual(carbon.w5h, { tokens: 1000, turns: 2 });
    assert.equal(fs.existsSync(agyUsageFile), true, 'persisted to agy-usage.json');

    // A 429 FAILED response records a future quota reset countdown for Carbon.
    setMode({ mode: 'error', error: 'HTTP 429 RESOURCE_EXHAUSTED: Your quota will reset after 1h30m' });
    h.pm.send('hit quota');
    await until(() => h.rec.entries.some((e) => e.role === 'system' && e.text === 'PM reply failed (FAILED).'), 'failed line');
    await until(isIdle(h.pm), 'PM idle after 429');

    g = meter.snapshot().providers.find((p) => p.id === 'gemini');
    assert.ok(g.agy.resetsAt, '429 reset timestamp recorded');
    assert.equal(g.agy.quotaFamily, 'Carbon');
  } finally {
    setMode(null);
    meter.stop();
    h.cleanup();
  }
});


const FAKE_CLAUDE = path.join(__dirname, 'fake', 'pm-only-claude.js');
const AGY_NO_GUESTS = 'The PM is on an Antigravity (agy) model, which cannot take guest messages safely. Try again later.';

/** How many runs the agy fake has recorded (0 when none). */
function agyRunCount() {
  try {
    return fs.readFileSync(AGY_LOG, 'utf8').split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

/** The system texts in the transcript. */
const systemTexts = (h) => h.rec.entries.filter((e) => e.role === 'system').map((e) => e.text);

test('agy: a guest message is refused with a system entry and never runs agy', async () => {
  setMode(null);
  const h = setup();
  try {
    h.pm.start();
    await until(isIdle(h.pm), 'agy idle');
    const before = agyRunCount();
    assert.throws(() => h.pm.sendGuest({ inviteId: 'inv-1', name: 'Gus', docId: 'd1', docTitle: 'Doc', text: 'hello there' }), (err) => err.status === 503);
    assert.ok(systemTexts(h).includes(AGY_NO_GUESTS));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(agyRunCount(), before, 'no agy run started for the guest message');
    assert.equal(h.pm.guestTurn(), null);
  } finally {
    h.cleanup();
  }
});

test('agy: a guest message queued before a switch to an agy model is dropped, not run', async () => {
  setMode(null);
  const h = setup({ model: 'claude-sonnet-5-5' });
  h.ctx.config.claudeBin = FAKE_CLAUDE;
  try {
    h.pm.start();
    await until(isIdle(h.pm), 'claude idle');
    h.pm.sendGuest({ inviteId: 'inv-9', name: 'Gus', docId: 'd1', docTitle: 'Doc', text: 'HOLD hello' });
    await until(() => h.pm.guestTurn(), 'the guest turn on claude');
    h.pm.sendGuest({ inviteId: 'inv-10', name: 'Zed', docId: 'd1', docTitle: 'Doc', text: 'second guest' });
    h.ctx.settings.update({ pm: { model: MODEL } });
    fs.writeFileSync(path.join(h.home, 'pm', 'release'), '');
    await until(() => systemTexts(h).includes(AGY_NO_GUESTS), 'the dropped line');
    assert.equal(runs(50).some((r) => r.message && r.message.includes('second guest')), false, 'the queued guest message never reached agy');
  } finally {
    h.cleanup();
  }
});
