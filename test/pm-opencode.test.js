'use strict';
// Tests for the opencode mode of server/pm.js (a model whose id starts with "opencode/"): a temp ANVIL_HOME with
// the test-only fake opencode runner (test/fake/pm-only-opencode.js). Each turn is one spawn; the fake answers
// with the same JSON events the real one prints, in the mode the test sets (setMode). Never touches the real opencode.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tempDir } = require('./fake/temp-dir');
const { EventEmitter } = require('node:events');
const pmModule = require('../server/pm.js');
const unreadModule = require('../server/unread.js');
const pinsModule = require('../server/pins.js');

const REPO = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fake', 'pm-only-opencode.js');
const OC_LOG = path.join(os.tmpdir(), `anvil-oc-test-${process.pid}.jsonl`);
const OC_MODE = path.join(os.tmpdir(), `anvil-oc-mode-${process.pid}.json`);
// A claude conversation id, as state.json held before the two runtimes had their own ids.
const CLAUDE_ID = '547aae03-09dd-488b-bf72-906c36215d17';

let harness;

/** A PM set to the opencode model, with the fake runner from config.opencodeBin. */
function setup(pmOverrides = {}) {
  const home = tempDir('anvil-oc-test-');
  const bus = new EventEmitter();
  let settings = { pm: { model: 'opencode/glm-5.3-flash-free', autoEvents: true, driving: false, digestMinutes: 0, ...pmOverrides } };
  const ctx = {
    config: { home, port: 11999, token: 'testtoken', claudeBin: 'not-used', opencodeBin: FAKE, repoDir: REPO, imagesMaxBytes: 50 * 1024 * 1024, filesMaxBytes: 50 * 1024 * 1024 },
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
  // pm-prompt.md must exist (writeOcRunFiles reads systemPrompt); prompts are read from the repo in the test.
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
    const lines = fs.readFileSync(OC_LOG, 'utf8').split('\n').filter(Boolean);
    return lines.slice(-k).map((l) => JSON.parse(l));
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

/** Whether the PM's status is idle (the runner is up and no turn is in flight). */
const isIdle = (pm) => () => pm.status().status === 'idle';

before(() => {
  try { fs.unlinkSync(OC_LOG); } catch { /* first run */ }
  // The fake writes every run it ran into this file (the real one has no such log).
  process.env.ANVIL_OC_LOG = OC_LOG;
  // The fake reads its mode from this file on each run; no file means the default reply.
  process.env.ANVIL_OC_MODE_FILE = OC_MODE;
});

after(() => {
  try { fs.unlinkSync(OC_LOG); } catch { /* done */ }
  setMode(null);
});

test('the opencode runner answers a message and continues its session', async () => {
  harness = setup();
  const { home, pm, rec } = harness;
  pm.start();
  // Down before start; idle after (there is no starting phase without a long-lived child).
  assert.ok(rec.statuses.some((s) => s.status === 'idle'), 'the runner is up and idle');
  pm.send('what is up');
  const pmEntry = await until(
    () => rec.entries.find((e) => e.role === 'pm' && e.text.startsWith('oc reply:')),
    'the fake PM reply',
  );
  assert.equal(pmEntry.text, 'oc reply: what is up');
  assert.ok(rec.partials.some((p) => (p.text || '').includes('oc reply')), 'the reply streamed as a partial too');
  // The tool call became a tool entry (its MCP prefix dropped, as with claude's names).
  assert.ok(rec.entries.some((e) => e.role === 'tool' && e.text.startsWith('list_projects')), 'the tool entry is named list_projects');
  // The session was saved (in the opencode field), and the run got the message and no -s at first.
  const first = await until(() => runs(1)[0], 'the fake run record');
  assert.equal(first.message, 'what is up');
  assert.equal(first.model, 'opencode/glm-5.3-flash-free');
  assert.equal(first.askedSession, null);
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'pm', 'state.json'), 'utf8'));
  assert.equal(saved.ocSessionId, first.sessionId, 'the session id was saved for the next turn');
  // The next message continues the same session: the fake saw -s.
  pm.send('and now two');
  const second = await until(() => runs(2).length === 2 && runs(2)[1], 'the second fake run');
  assert.equal(second.askedSession, first.sessionId, 'the second run continues the session');
  assert.equal(second.message, 'and now two');
  // Idle again: the runner is one-shot per turn, so a run that ended leaves nothing running.
  const status = await until(() => (rec.statuses.at(-1) || {}).status === 'idle' ? rec.statuses.at(-1) : null, 'back to idle');
  assert.equal(status.status, 'idle');
});

test('the opencode config and prompt files are written for each turn', async () => {
  const { home } = harness;
  const ocConfig = JSON.parse(fs.readFileSync(path.join(home, 'pm', 'opencode.json'), 'utf8'));
  const prompt = fs.readFileSync(path.join(home, 'pm-prompt.md'), 'utf8');
  assert.ok(prompt.startsWith('# You are '), 'the PM prompt is there');
  assert.match(prompt, /Project Manager inside Anvil/);
  assert.equal(ocConfig.instructions[0], path.join(home, 'pm-prompt.md'), 'the prompt runs as instructions');
  assert.ok(ocConfig.mcp.anvil.environment.ANVIL_TOKEN, 'the MCP entry holds the PM token');
  assert.equal(ocConfig.mcp.anvil.command[0], 'node');
  // opencode uses this as the limit for each tool call (the secret box waits up to ten minutes for the owner).
  assert.equal(ocConfig.mcp.anvil.timeout, 30 * 60 * 1000, 'the MCP entry allows a long tool call');
});

test('settings is checked against the opencode model id', () => {
  // The server-side whitelist (PM_MODELS) and the runner both key on the same id prefix.
  const { PM_MODELS } = require('../server/settings.js');
  assert.ok(PM_MODELS.includes('opencode/glm-5.3-flash-free'), 'the id is in PM_MODELS');
});

test('a reply after a tool step lands, and the status goes back to idle', async () => {
  setMode({ mode: 'multistep' });
  const h = setup();
  try {
    h.pm.start();
    h.pm.send('look at the projects');
    await until(
      () => h.rec.entries.find((e) => e.role === 'pm' && e.text === 'oc reply: look at the projects'),
      'the reply after the tool step',
    );
    assert.ok(h.rec.entries.some((e) => e.role === 'tool' && e.text.startsWith('list_projects')), 'the tool step is listed');
    await until(isIdle(h.pm), 'back to idle');
    assert.equal(h.pm.status().queue, 0);
    assert.equal(runs(1)[0].message, 'look at the projects');
  } finally {
    setMode(null);
    h.cleanup();
  }
});

test('the guest lock holds between the steps of a guest turn', async () => {
  setMode({ mode: 'multistep', stepMs: 400 });
  const h = setup();
  try {
    h.pm.start();
    h.pm.sendGuest({ inviteId: 'inv1', name: 'G', docId: 'd1', docTitle: 'Doc', text: 'hi' });
    // The tool step has run and the reply is still to come: the turn is still locked to the guest tools.
    await until(() => h.rec.entries.some((e) => e.role === 'tool'), 'the tool step');
    assert.ok(h.pm.guestTurn(), 'the guest turn is still open between the steps');
    assert.equal(h.pm.gate('mcp__anvil__start_agent').allow, false, 'a locked tool is refused between the steps');
    assert.equal(h.pm.gate('mcp__anvil__guest_reply').allow, true, 'a guest tool is allowed between the steps');
    await until(() => h.rec.entries.some((e) => e.role === 'pm' && e.text.startsWith('oc reply:')), 'the guest reply');
    assert.equal(h.pm.guestTurn(), null, 'the lock lifts when the turn ends');
    assert.equal(h.pm.gate('mcp__anvil__start_agent').allow, true, 'tools work again after the guest turn');
  } finally {
    setMode(null);
    h.cleanup();
  }
});

test('a message queued during a run goes out after it, with no further send', async () => {
  setMode({ mode: 'multistep', stepMs: 300 });
  const h = setup();
  try {
    h.pm.start();
    h.pm.send('first one');
    h.pm.send('second one');
    assert.equal(h.pm.status().queue, 1, 'the second message waits while the first runs');
    await until(() => h.rec.entries.some((e) => e.role === 'pm' && e.text === 'oc reply: second one'), 'the second reply');
    const two = runs(2);
    assert.deepEqual(two.map((r) => r.message), ['first one', 'second one'], 'both runs were made, in order');
    assert.equal(two[1].askedSession, two[0].sessionId, 'the second run continues the first session');
    await until(isIdle(h.pm), 'back to idle');
    assert.equal(h.pm.status().queue, 0);
  } finally {
    setMode(null);
    h.cleanup();
  }
});

test('a message that starts with "-" goes after -- and an image is only a -f path', async () => {
  setMode(null);
  const h = setup();
  const imgPath = path.join(os.tmpdir(), 'anvil-oc-test-x.png');
  h.ctx.images = { read: () => ({ type: 'image/png', buffer: Buffer.from('x'), path: imgPath }) };
  try {
    h.pm.start();
    h.pm.send('- read this list', 'typed', ['img-1']);
    await until(() => h.rec.entries.some((e) => e.role === 'pm' && e.text.startsWith('oc reply: - read this list')), 'the reply');
    const run = runs(1)[0];
    const at = run.argv.indexOf('--');
    assert.ok(at > 0, 'the message follows --');
    assert.ok(run.argv[at + 1].startsWith('- read this list'), 'the whole message is the argument after --');
    assert.equal(run.argv[at - 2], '-f', 'the image is passed with -f');
    assert.equal(run.argv[at - 1], imgPath, 'the image path is the -f argument');
    assert.deepEqual(run.files, [imgPath], 'the image path is the only file');
  } finally {
    h.cleanup();
  }
});

test('an error event becomes a failed reply that names the error', async () => {
  setMode({ mode: 'error' });
  const h = setup();
  try {
    h.pm.start();
    h.pm.send('hello');
    await until(
      () => h.rec.entries.some((e) => e.role === 'system' && e.text.includes('Free usage limit reached')),
      'the error line',
    );
    await until(isIdle(h.pm), 'back to idle');
    assert.ok(!h.rec.entries.some((e) => e.text.startsWith('PM stopped')), 'one failed reply is not a crash loop');
  } finally {
    setMode(null);
    h.cleanup();
  }
});

test('a hung turn is cut off, and the next message still gets a reply', async () => {
  setMode({ mode: 'hang' });
  const h = setup();
  try {
    h.pm.start();
    h.ctx.ocTurnMs = 300;
    h.pm.send('this one hangs');
    await until(
      () => h.rec.entries.some((e) => e.role === 'system' && e.text.startsWith('The GLM reply took too long')),
      'the cut-off line',
    );
    await until(isIdle(h.pm), 'the status goes back to idle, not thinking');
    setMode(null);
    h.pm.send('after the cut');
    await until(() => h.rec.entries.some((e) => e.role === 'pm' && e.text === 'oc reply: after the cut'), 'the reply after the cut');
  } finally {
    setMode(null);
    h.cleanup();
  }
});

test('a hung turn waiting on an open secret box is not cut off until the box closes', async () => {
  setMode({ mode: 'hang' });
  const h = setup();
  let open = [{ id: 'box-1' }];
  h.ctx.secretbox = { pending: () => open };
  try {
    h.pm.start();
    h.ctx.ocTurnMs = 300;
    h.pm.send('wait for the secret');
    await new Promise((r) => setTimeout(r, 900));
    assert.ok(!h.rec.entries.some((e) => e.text.includes('took too long')), 'no cut-off while the box is open');
    open = [];
    await until(
      () => h.rec.entries.some((e) => e.role === 'system' && e.text.startsWith('The GLM reply took too long')),
      'the cut-off once the box is closed',
    );
  } finally {
    setMode(null);
    h.cleanup();
  }
});

test('a run that exits after a refused tool call is not a failed reply', async () => {
  setMode({ mode: 'refused' });
  const h = setup();
  try {
    h.pm.start();
    h.pm.send('do the thing');
    await until(() => h.rec.entries.some((e) => e.role === 'tool'), 'the tool step');
    await until(isIdle(h.pm), 'back to idle once the run exits');
    assert.ok(!h.rec.entries.some((e) => e.text.startsWith('PM reply failed')), 'no failed reply line');
    assert.ok(!h.rec.entries.some((e) => e.text.startsWith('PM stopped')), 'no restart');
    assert.equal(h.pm.status().queue, 0);
  } finally {
    setMode(null);
    h.cleanup();
  }
});

test('a claude session id in state.json stays, and the opencode id is saved beside it', async () => {
  setMode(null);
  const h = setup();
  try {
    fs.writeFileSync(path.join(h.home, 'pm', 'state.json'), JSON.stringify({ sessionId: CLAUDE_ID }));
    h.pm.start();
    h.pm.send('first');
    await until(() => h.rec.entries.some((e) => e.role === 'pm' && e.text === 'oc reply: first'), 'the reply');
    const run = runs(1)[0];
    assert.equal(run.askedSession, null, 'opencode is not handed the claude id');
    const saved = JSON.parse(fs.readFileSync(path.join(h.home, 'pm', 'state.json'), 'utf8'));
    assert.equal(saved.sessionId, CLAUDE_ID, 'the claude id is still there');
    assert.ok(run.sessionId.startsWith('ses_'), 'the fake gave an opencode id');
    assert.equal(saved.ocSessionId, run.sessionId, 'the opencode id is saved beside it');
  } finally {
    h.cleanup();
  }
});

test('opencode.json allows only the anvil tools, and is private (mode 0600)', () => {
  const h = setup();
  try {
    h.pm.start();
    const file = path.join(h.home, 'pm', 'opencode.json');
    const ocConfig = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(ocConfig.permission['*'], 'deny', 'every built-in tool is denied');
    assert.equal(ocConfig.permission['anvil_*'], 'allow', 'the anvil tools are allowed');
    assert.equal(ocConfig.tools['*'], false, 'every built-in tool is off');
    assert.equal(ocConfig.tools['anvil_*'], true, 'the anvil tools are on');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'only the owner can read the file');
  } finally {
    h.cleanup();
  }
});

test('a run that never exits after its last step does not hold the queue', async () => {
  setMode({ mode: 'linger' });
  const h = setup();
  h.ctx.ocExitGraceMs = 200;
  try {
    h.pm.start();
    h.pm.send('first lingers');
    await until(() => h.rec.entries.some((e) => e.role === 'pm' && e.text === 'oc reply: first lingers'), 'the first reply');
    // The first run has already started, so it read its mode; the next run reads the mode file as it is now.
    setMode(null);
    h.pm.send('second after the linger');
    await until(() => h.rec.entries.some((e) => e.role === 'pm' && e.text === 'oc reply: second after the linger'), 'the second reply');
    assert.ok(!h.rec.entries.some((e) => e.text.startsWith('PM reply failed')), 'no failed reply line');
    assert.ok(!h.rec.entries.some((e) => e.text.includes('took too long')), 'the watchdog did not cut off a turn');
    assert.ok(!h.rec.entries.some((e) => e.text.startsWith('PM stopped')), 'no restart');
    await until(isIdle(h.pm), 'back to idle');
    assert.equal(h.pm.status().queue, 0);
  } finally {
    setMode(null);
    h.cleanup();
  }
});
