'use strict';
// Tests for server/ppm.js, the registry of the Demo City pilot's project PMs: the pilot off and on, one PM per listed project, the
// tokens, the idle sleep, the reports to the main PM, the state cards, the asks, the settings changes and the doc routing. Each
// test drives the real pm.js instances with the test-only fake claude (test/fake/pm-only-claude.js) in a temp home. The main PM
// is a stub that records what the registry hands it. Never touches /var/lib/anvil or the real claude.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const ppmModule = require('../server/ppm.js');
const unreadModule = require('../server/unread.js');
const pinsModule = require('../server/pins.js');
const docsModule = require('../server/docs.js');
const store = require('../server/store.js');

const REPO = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fake', 'pm-only-claude.js');
const PROJECT = 'city-demo';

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The state of a project from the registry's list, or null when it is not in the list. */
const stateOf = (env, project = PROJECT) => {
  const row = env.ppm.list().find((r) => r.project === project);
  return row ? row.state : null;
};

/** Every launch of the fake in a folder (the fake writes launches.jsonl in its working directory), in order. */
function launchesIn(dir) {
  const file = path.join(dir, 'launches.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/** The value after a flag (one argument), or undefined when the flag is not there. */
const argAfter = (argv, flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);

/** The token a project PM's mcp.json carries (the registry makes the file when it first ensures the PM). */
function tokenOf(env, project = PROJECT) {
  const cfg = JSON.parse(fs.readFileSync(path.join(env.home, 'ppm', project, 'mcp.json'), 'utf8'));
  return cfg.mcpServers.anvil.env.ANVIL_TOKEN;
}

/**
 * A test home with a bus, settings (a merge that emits 'settings', as the real module does), the docs module, a stub main PM and
 * the registry. pm overrides the pm settings; registry is the registry's test options (idleMs, digestMs, askTimeoutMs).
 */
function makeEnv(pm = {}, registry = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-ppm-reg-'));
  const bus = new EventEmitter();
  bus.setMaxListeners(100);
  let settings = {
    pm: {
      model: 'claude-sonnet-5-5', autoEvents: true, driving: false, digestMinutes: 0, projectPms: false, projectPmProjects: [],
      projectPmDocTrees: true, projectPmModel: 'claude-sonnet-5-5', projectPmIdleMinutes: 15, ...pm,
    },
  };
  const ctx = {
    config: { home, port: 11999, token: 'testtoken', claudeBin: FAKE, repoDir: REPO, imagesMaxBytes: 50 * 1024 * 1024, filesMaxBytes: 50 * 1024 * 1024 },
    bus,
    store,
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
  const rec = { ppm: [], pmStatus: [], main: [] };
  bus.on('ppm.status', (s) => rec.ppm.push(s));
  bus.on('pm.status', (s) => rec.pmStatus.push(s));
  ctx.unread = unreadModule.create(ctx);
  ctx.pins = pinsModule.create(ctx);
  // A stub main PM: the registry hands it the milestones, the decisions and the pictures of the reports.
  ctx.pm = {
    id: 'pm',
    status: () => ({ status: 'down' }),
    injectEvent: (text, docId = null) => rec.main.push({ kind: 'event', text, docId }),
    showImage: async (file, caption, doc) => {
      rec.main.push({ kind: 'picture', path: file, caption, doc });
      return { id: 'pic-1' };
    },
  };
  ctx.config.env = { ANVIL_DOCS_SEED: 'off', ANVIL_WRAPPIT_BIN: path.join(REPO, 'test', 'fake', 'wrappit-stub.js') };
  ctx.docs = docsModule.create(ctx, { digestQuietMs: 60000, digestMaxMs: 600000 });
  const env = {
    ctx, bus, home, rec,
    docs: ctx.docs,
    ppm: null,
    settings: ctx.settings,
    cleanup() {
      if (env.ppm) env.ppm.shutdown();
      ctx.docs.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
  env.ppm = ppmModule.create(ctx, registry);
  // The docs module reads ctx.ppm for its digests, as index.js wires it.
  ctx.ppm = env.ppm;
  return env;
}

/** Calls a docs route by method and path, the way the server does (synchronous for the docs module). */
function docCall(docs, method, p, body = {}) {
  const route = docs.routes.find((r) => r.method === method && r.re.test(p));
  return route.fn(route.re.exec(p), body, new URLSearchParams());
}

/** A pilot on, with one project listed. */
const pilotOn = (env, projects = [PROJECT]) => env.settings.update({ pm: { projectPms: true, projectPmProjects: projects } });

test('pilot off: the list is empty, nothing is made on disk, no status event, and every report is refused', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  assert.deepEqual(env.ppm.list(), []);
  assert.equal(env.ppm.roleOf('anything'), null);
  // A view for a project PM goes to the main PM while the pilot is off.
  assert.equal(env.ppm.pmFor({ kind: 'ppm', project: PROJECT }), env.ctx.pm);
  assert.throws(() => env.ppm.report(PROJECT, { kind: 'decision', text: 'x' }), (err) => err.status === 400 && err.message === `no project PM for ${PROJECT}`);
  assert.throws(() => env.ppm.wake(PROJECT), (err) => err.status === 400);
  assert.throws(() => env.ppm.setState(PROJECT, 'card'), (err) => err.status === 400);
  assert.throws(() => env.ppm.getState(PROJECT), (err) => err.status === 400);
  await assert.rejects(env.ppm.ask(PROJECT, 'hello'), (err) => err.status === 400);
  assert.equal(fs.existsSync(path.join(env.home, 'ppm')), false, 'no folder under ppm/');
  assert.equal(env.rec.ppm.length, 0);
  assert.equal(env.rec.pmStatus.length, 0);
  assert.deepEqual(env.rec.main, [], 'nothing reached the main PM');
});

test('pilot on: a project PM is made on first use, with its own folder, mcp.json and token', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  pilotOn(env);
  assert.deepEqual(env.ppm.list(), [{ project: PROJECT, state: 'asleep', model: 'claude-sonnet-5-5', lastActive: null }]);
  assert.equal(fs.existsSync(path.join(env.home, 'ppm')), false, 'listing makes no folder');

  env.ppm.get(PROJECT);
  const dir = path.join(env.home, 'ppm', PROJECT);
  assert.equal(fs.existsSync(path.join(dir, 'mcp.json')), true, 'mcp.json once the PM is first ensured');
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8'));
  assert.equal(cfg.mcpServers.anvil.env.ANVIL_PM_ROLE, 'project');
  assert.equal(cfg.mcpServers.anvil.env.ANVIL_PM_PROJECT, PROJECT);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'mcp.json')).mode & 0o777, 0o600);
  assert.equal(launchesIn(dir).length, 0, 'still no process: ensuring is not waking');

  const token = tokenOf(env);
  assert.match(token, /^[0-9a-f]{64}$/, 'a 32-byte hex token');
  assert.equal(env.ppm.roleOf(token), `ppm:${PROJECT}`);
  assert.equal(env.ppm.roleOf('testtoken'), null, 'the main token is not a project role');
  assert.equal(env.ppm.roleOf('nope'), null);
  assert.equal(env.ppm.roleOf(''), null);
  assert.equal(env.ppm.get(PROJECT), env.ppm.get(PROJECT), 'one instance per project');
  assert.equal(env.ppm.pmFor({ kind: 'ppm', project: PROJECT }).project, PROJECT);
});

test('a project that is not listed gets no PM: its view goes to the main PM, and waking it is refused', (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  pilotOn(env, [PROJECT]);
  assert.equal(env.ppm.pmFor({ kind: 'ppm', project: 'other' }), env.ctx.pm);
  assert.throws(() => env.ppm.wake('other'), (err) => err.status === 400 && err.message === 'no project PM for other');
  assert.equal(fs.existsSync(path.join(env.home, 'ppm', 'other')), false);
});

test('a project PM wakes, goes idle, and its status events are its own (no pm.status)', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  pilotOn(env);
  env.ppm.wake(PROJECT);
  await until(() => stateOf(env) === 'idle', 'idle after wake');
  const states = env.rec.ppm.map((s) => s.state);
  assert.ok(states.includes('waking'), `waking seen: ${states}`);
  assert.equal(states[states.length - 1], 'idle');
  assert.equal(env.rec.pmStatus.length, 0, 'the project PM never emits pm.status');
  // The fake writes its launch log a moment after the process reports ready, so wait for the log itself.
  const [argv] = await until(() => launchesIn(path.join(env.home, 'ppm', PROJECT)).length === 1 && launchesIn(path.join(env.home, 'ppm', PROJECT)), 'the launch log');
  assert.equal(argAfter(argv, '--model'), 'claude-sonnet-5-5');
  assert.equal(argv.includes('--effort'), false, 'no effort flag for a project PM');
});

test('an agent event for a project PM chat wakes that PM; a doc event does not', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  pilotOn(env);
  const city = docCall(env.docs, 'POST', '/api/docs', { title: 'Demo City' });
  env.ppm.get(PROJECT);
  const dir = path.join(env.home, 'ppm', PROJECT);
  const agent = (chat) => ({ id: 'a-333333', name: 'og-lead', projectName: PROJECT, mode: 'headed', chat });

  env.bus.emit('agent.event', { kind: 'attention', agent: agent(city.id), text: 'Which way?' });
  await sleep(150);
  assert.equal(stateOf(env), 'asleep', 'a doc event does not wake the project PM');
  assert.equal(launchesIn(dir).length, 0);

  let accepted = false;
  env.bus.emit('agent.event', { kind: 'attention', agent: agent(`ppm:${PROJECT}`), text: 'Which level?' }, () => { accepted = true; });
  assert.equal(accepted, true, 'an asleep project PM takes the event when it wakes');
  await until(() => launchesIn(dir).length === 1, 'the project PM woken by its chat event');
  await until(() => stateOf(env) === 'idle', 'idle after the event');
});

test('a milestone is held and goes to the main PM with the other milestones as one message; a decision goes at once', async (t) => {
  const env = makeEnv({}, { digestMs: 120 });
  t.after(() => env.cleanup());
  pilotOn(env);
  assert.deepEqual(env.ppm.report(PROJECT, { kind: 'milestone', text: 'Level one built' }), { ok: true });
  assert.deepEqual(env.ppm.report(PROJECT, { kind: 'milestone', text: 'Level two built' }), { ok: true });
  assert.equal(env.rec.main.length, 0, 'the milestones wait for the digest');

  env.ppm.report(PROJECT, { kind: 'decision', text: 'Use the 3D rig' });
  assert.equal(env.rec.main.length, 1, 'the decision is sent at once');
  assert.equal(env.rec.main[0].text, `[Project report] ${PROJECT} (decision): Use the 3D rig`);

  await until(() => env.rec.main.length === 2, 'the milestone digest');
  assert.equal(env.rec.main[1].kind, 'event');
  assert.equal(
    env.rec.main[1].text,
    `[Project report] ${PROJECT} (milestone): Level one built\n\n[Project report] ${PROJECT} (milestone): Level two built`,
  );
  await sleep(200);
  assert.equal(env.rec.main.length, 2, 'one flush, nothing more');
});

test('a report with a picture shows the picture in the main PM tab, with the report text as caption', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  pilotOn(env);
  env.ppm.report(PROJECT, { kind: 'failure', text: 'Build broke', picture: '/tmp/shot.png' });
  await until(() => env.rec.main.some((r) => r.kind === 'picture'), 'the picture');
  const pic = env.rec.main.find((r) => r.kind === 'picture');
  assert.equal(pic.path, '/tmp/shot.png');
  assert.equal(pic.caption, 'Build broke');
  assert.equal(pic.doc, undefined);
  assert.equal(env.rec.main[0].kind, 'event', 'the text went first');
});

test('report validation: an unknown kind, an empty or long text and a bad picture are refused with 400', (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  pilotOn(env);
  const bad = (body) => assert.throws(() => env.ppm.report(PROJECT, body), (err) => err.status === 400);
  bad({ kind: 'note', text: 'x' });
  bad({ kind: 'decision', text: '' });
  bad({ kind: 'decision', text: '   ' });
  bad({ kind: 'decision', text: 'x'.repeat(1201) });
  bad({ kind: 'decision', text: 'ok', picture: 5 });
  assert.deepEqual(env.rec.main, [], 'nothing was sent');
});

test('state: set, then read back; a card over 3000 characters is refused; no state card means empty text', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  pilotOn(env, [PROJECT, 'other-listed']);
  assert.deepEqual(env.ppm.setState(PROJECT, 'Level two, blocked on art'), { ok: true });
  assert.deepEqual(env.ppm.getState(PROJECT), { project: PROJECT, text: 'Level two, blocked on art' });
  const file = path.join(env.home, 'ppm', PROJECT, 'state.md');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.throws(() => env.ppm.setState(PROJECT, 'x'.repeat(3001)), (err) => err.status === 400);
  assert.equal(env.ppm.getState(PROJECT).text, 'Level two, blocked on art', 'the refused card changed nothing');
  env.ppm.setState(PROJECT, 'y'.repeat(3000));
  assert.equal(env.ppm.getState(PROJECT).text.length, 3000);
  assert.deepEqual(env.ppm.getState('other-listed'), { project: 'other-listed', text: '' }, 'listed, no card yet');
  assert.equal(launchesIn(path.join(env.home, 'ppm', PROJECT)).length, 0, 'reading the state wakes nobody');
});

test('ask: a round trip through the fake PM, and an answer that is late gives the timeout error', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  pilotOn(env);
  const answer = await env.ppm.ask(PROJECT, 'What is the state?');
  assert.deepEqual(answer, { answer: 'PM heard: [From the main PM] What is the state?' });
  assert.equal(launchesIn(path.join(env.home, 'ppm', PROJECT)).length, 1, 'the ask woke the project PM');
  await assert.rejects(env.ppm.ask(PROJECT, '  '), (err) => err.status === 400);

  const slow = makeEnv({}, { askTimeoutMs: 200 });
  t.after(() => slow.cleanup());
  pilotOn(slow);
  // HOLD keeps the fake's reply open until a file named release is in the PM's folder.
  const late = await slow.ppm.ask(PROJECT, 'HOLD the state');
  assert.deepEqual(late, { error: 'the project PM did not answer within 10 minutes' });
  fs.writeFileSync(path.join(slow.home, 'ppm', PROJECT, 'release'), '');
  await until(() => stateOf(slow) === 'idle', 'the held reply finished');
});

test('idle sleep: after the idle time the PM sleeps; a later wake resumes the same session; a busy PM does not sleep', async (t) => {
  const env = makeEnv({}, { idleMs: 120 });
  t.after(() => env.cleanup());
  pilotOn(env);
  const dir = path.join(env.home, 'ppm', PROJECT);
  env.ppm.wake(PROJECT);
  await until(() => stateOf(env) === 'idle', 'idle');
  await until(() => stateOf(env) === 'asleep', 'asleep after the idle time', 3000);
  assert.equal(launchesIn(dir).length, 1, 'one process so far');

  // A held turn keeps the PM awake past the idle time.
  const pending = env.ppm.ask(PROJECT, 'HOLD for a while');
  await until(() => stateOf(env) === 'thinking', 'thinking');
  await sleep(350);
  assert.equal(stateOf(env), 'thinking', 'a busy PM is not put to sleep');
  fs.writeFileSync(path.join(dir, 'release'), '');
  await pending;
  await until(() => stateOf(env) === 'asleep', 'asleep again after the held turn', 3000);

  env.ppm.wake(PROJECT);
  await until(() => launchesIn(dir).length === 3, 'the wake after sleep');
  const launches = launchesIn(dir);
  assert.ok(launches[launches.length - 1].includes('--resume'), 'the wake resumes the session');
});

test('settings off: every project PM is shut down, its token stops being a role, and its folder stays', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  pilotOn(env);
  env.ppm.wake(PROJECT);
  await until(() => stateOf(env) === 'idle', 'idle');
  const token = tokenOf(env);
  assert.equal(env.ppm.roleOf(token), `ppm:${PROJECT}`);

  env.settings.update({ pm: { projectPms: false } });
  assert.equal(env.ppm.roleOf(token), null, 'the old token is no role any more');
  assert.deepEqual(env.ppm.list(), []);
  assert.equal(fs.existsSync(path.join(env.home, 'ppm', PROJECT, 'mcp.json')), true, 'the folder stays');
  assert.throws(() => env.ppm.report(PROJECT, { kind: 'decision', text: 'x' }), (err) => err.status === 400);
  await sleep(100);
  assert.equal(env.rec.pmStatus.length, 0);
});

test('a project taken off the list is shut down and its token stops being a role', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  pilotOn(env, [PROJECT, 'other']);
  env.ppm.get(PROJECT);
  env.ppm.get('other');
  const token = tokenOf(env);
  env.settings.update({ pm: { projectPmProjects: ['other'] } });
  assert.equal(env.ppm.roleOf(token), null);
  assert.equal(env.ppm.roleOf(tokenOf(env, 'other')), 'ppm:other', 'the project still listed keeps its PM');
  assert.deepEqual(env.ppm.list().map((r) => r.project), ['other']);
});

test('doc trees: a doc in a project tree goes to that project PM while pm.projectPmDocTrees is on, and to the main PM when it is off', (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  pilotOn(env);
  const plain = docCall(env.docs, 'POST', '/api/docs', { title: 'Plain' });
  const city = docCall(env.docs, 'POST', '/api/docs', { title: 'Demo City' });
  env.docs.setProject(city.id, PROJECT);
  assert.equal(env.ppm.pmFor({ kind: 'doc', docId: city.id }).project, PROJECT);
  assert.equal(env.ppm.pmFor({ kind: 'doc', docId: plain.id }), env.ctx.pm, 'a doc with no project goes to the main PM');
  env.settings.update({ pm: { projectPmDocTrees: false } });
  assert.equal(env.ppm.pmFor({ kind: 'doc', docId: city.id }), env.ctx.pm, 'trees off: the main PM');
});

test('a digest for a doc in a project tree wakes that project PM', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  pilotOn(env);
  const city = docCall(env.docs, 'POST', '/api/docs', { title: 'Demo City' });
  env.docs.setProject(city.id, PROJECT);
  const pm = env.ppm.pmFor({ kind: 'doc', docId: city.id });
  assert.equal(pm.id, `ppm:${PROJECT}`);
  // The digest itself is the docs module's job (ctx.ppm.pmFor in docs.js); here the project PM's injectEvent is checked directly.
  pm.injectEvent('[Doc changes] Demo City', city.id);
  await until(() => env.ppm.list().find((r) => r.project === PROJECT).state !== 'asleep', 'woken by the digest');
});

test('shutdown stops every project PM and clears the tokens', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  pilotOn(env);
  env.ppm.wake(PROJECT);
  await until(() => stateOf(env) === 'idle', 'idle');
  const token = tokenOf(env);
  await until(() => launchesIn(path.join(env.home, 'ppm', PROJECT)).length === 1, 'the launch log');
  env.ppm.shutdown();
  assert.equal(env.ppm.roleOf(token), null);
  await sleep(50);
  assert.equal(launchesIn(path.join(env.home, 'ppm', PROJECT)).length, 1, 'no second launch after shutdown');
});
