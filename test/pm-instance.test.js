'use strict';
// Tests for the project PM instances of server/pm.js (create(ctx, { project, ... }), the Demo City pilot). Each test drives
// the real module with the test-only fake claude (test/fake/pm-only-claude.js) in a temp home. The main PM is made the
// same way for the tests that need both. Never touches /var/lib/anvil or the real claude.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const pmModule = require('../server/pm.js');
const promptTemplate = require('../server/prompt-template.js');
const unreadModule = require('../server/unread.js');
const pinsModule = require('../server/pins.js');
const docsModule = require('../server/docs.js');

const REPO = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fake', 'pm-only-claude.js');
const DRIVING_PM = promptTemplate.renderFile(path.join(REPO, 'server', 'prompts', 'driving.md'));
// The notes the main PM gets while pm.projectPms is on (written with the project PM prompt).
const MAIN_NOTES = path.join(REPO, 'server', 'prompts', 'project-pm-main.md');
// The same file as the main PM gets it (rendered).
const MAIN_NOTES_TEXT = () => promptTemplate.renderFile(MAIN_NOTES);

/**
 * A test home with a bus, settings (a plain merge that emits 'settings', as the real module does) and a recorder of the PM
 * entries. pmOverrides replaces the pm settings. withDocs adds the docs module (ctx.docs, as index.js wires it) and env.docs.
 * make(opts) creates a PM on this ctx; cleanup() shuts every one down and removes the home.
 */
function makeEnv(pmOverrides = {}, { withDocs = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-pm-instance-'));
  const bus = new EventEmitter();
  let settings = { pm: { model: 'claude-sonnet-5-5', autoEvents: true, driving: false, digestMinutes: 0, ...pmOverrides } };
  const ctx = {
    config: { home, port: 11999, token: 'testtoken', claudeBin: FAKE, repoDir: REPO, imagesMaxBytes: 50 * 1024 * 1024, filesMaxBytes: 50 * 1024 * 1024 },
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
  const rec = { entries: [] };
  bus.on('pm.entry', (e) => rec.entries.push(e));
  ctx.unread = unreadModule.create(ctx);
  ctx.pins = pinsModule.create(ctx);
  const made = [];
  const env = {
    ctx, bus, home, rec, docs: null,
    make(opts = {}) {
      const pm = pmModule.create(ctx, opts);
      made.push(pm);
      return pm;
    },
    cleanup() {
      for (const pm of made) pm.shutdown();
      if (env.docs) env.docs.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
  if (withDocs) {
    // The stub wrappit for any export, so the docs module never reaches the real one; the seed is off.
    ctx.config.env = { ANVIL_DOCS_SEED: 'off', ANVIL_WRAPPIT_BIN: path.join(REPO, 'test', 'fake', 'wrappit-stub.js') };
    ctx.docs = docsModule.create(ctx, { digestQuietMs: 60000, digestMaxMs: 600000 });
    env.docs = ctx.docs;
  }
  return env;
}

/** Calls a docs route by method and path, the way the server does (synchronous for the docs module). */
function docCall(docs, method, p, body = {}) {
  const route = docs.routes.find((r) => r.method === method && r.re.test(p));
  return route.fn(route.re.exec(p), body, new URLSearchParams());
}

/** Options that make a project PM: its own folder under the home, its own mcp.json, and its own token. Extra options merge in. */
function projectOpts(env, project, extra = {}) {
  const dir = path.join(env.home, 'ppm', project);
  return { project, pmDir: dir, mcpFile: path.join(dir, 'mcp.json'), token: `token-${project}`, ...extra };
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Idle, with the session id known (the init line has been read). */
const idleOf = (pm) => () => pm.status().status === 'idle' && typeof pm.status().sessionId === 'string';

/** The entries a PM wrote: the ones with its pm id (a project PM), or the ones with no pm key (the main PM). */
const entriesOf = (env, pmId) => env.rec.entries.filter((e) => e.pm === pmId);

/** Every launch of the fake in a folder (the fake writes launches.jsonl in its working directory), in order. */
function launchesIn(dir) {
  const file = path.join(dir, 'launches.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/** Values that follow a flag, up to the next flag. */
function valuesAfter(argv, flag) {
  const i = argv.indexOf(flag);
  assert.ok(i >= 0, `missing ${flag}`);
  const out = [];
  for (let j = i + 1; j < argv.length && !argv[j].startsWith('--'); j += 1) out.push(argv[j]);
  return out;
}

/** The value after a flag (one argument, such as the system prompt text). */
const argAfter = (argv, flag) => argv[argv.indexOf(flag) + 1];

/** The deny list of the --settings a launch was started with. */
const denyOf = (argv) => JSON.parse(argAfter(argv, '--settings')).permissions.deny;

const dirOf = (env, project) => path.join(env.home, 'ppm', project);

test('a project PM starts asleep: no process and no mcp.json until it is woken', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  const pm = env.make(projectOpts(env, 'puzzlebox'));
  assert.equal(pm.project, 'puzzlebox');
  assert.equal(pm.id, 'ppm:puzzlebox');
  assert.equal(pm.status().status, 'down');
  assert.equal(fs.existsSync(path.join(dirOf(env, 'puzzlebox'), 'mcp.json')), false, 'no mcp.json before wake');
  assert.equal(launchesIn(dirOf(env, 'puzzlebox')).length, 0, 'no process before wake');

  pm.wake();
  await until(idleOf(pm), 'the project PM idle after wake');
  assert.equal(fs.existsSync(path.join(dirOf(env, 'puzzlebox'), 'mcp.json')), true, 'mcp.json after wake');
  assert.equal(launchesIn(dirOf(env, 'puzzlebox')).length, 1, 'one process after wake');
});

test('wake spawns the project PM in its folder, with its own mcp.json and token', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  const dir = dirOf(env, 'puzzlebox');
  const pm = env.make(projectOpts(env, 'puzzlebox'));
  pm.wake();
  await until(idleOf(pm), 'idle');

  // The fake writes its launch log in its working directory, so the log in the project folder shows the cwd was the folder.
  const [argv] = launchesIn(dir);
  assert.equal(argAfter(argv, '--mcp-config'), path.join(dir, 'mcp.json'));
  assert.equal(fs.existsSync(path.join(env.home, 'pm', 'launches.jsonl')), false, 'the main PM folder was not used');
  const mcp = JSON.parse(fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8'));
  const anvil = mcp.mcpServers.anvil;
  assert.equal(anvil.env.ANVIL_TOKEN, 'token-puzzlebox');
  assert.notEqual(anvil.env.ANVIL_TOKEN, env.ctx.pmToken, 'not the main PM token');
  assert.equal(anvil.env.ANVIL_URL, 'http://127.0.0.1:11999');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'mcp.json')).mode & 0o777, 0o600);
  const launchEnv = JSON.parse(fs.readFileSync(path.join(dir, 'launch-env.jsonl'), 'utf8').split('\n')[0]);
  assert.equal(launchEnv.ANVIL_TOKEN, 'token-puzzlebox');
  // No --effort flag for a project PM, and the model is the settings model.
  assert.equal(argv.includes('--effort'), false);
  assert.equal(argAfter(argv, '--model'), 'claude-sonnet-5-5');
});

test('an injected event on an asleep project PM wakes it and is answered', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  const pm = env.make(projectOpts(env, 'puzzlebox'));
  pm.injectEvent('[Anvil event] Agent "og-lead" finished.');
  await until(() => entriesOf(env, 'ppm:puzzlebox').some((e) => e.role === 'pm'), 'the project reply');
  await until(idleOf(pm), 'idle after the reply');
  const reply = entriesOf(env, 'ppm:puzzlebox').find((e) => e.role === 'pm');
  assert.equal(reply.text, 'PM heard: [Anvil event] Agent "og-lead" finished.');
  assert.equal(launchesIn(dirOf(env, 'puzzlebox')).length, 1);
});

test('sleep stops the project PM; a later wake resumes the same session', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  const dir = dirOf(env, 'puzzlebox');
  const pm = env.make(projectOpts(env, 'puzzlebox'));
  pm.wake();
  await until(idleOf(pm), 'idle');
  const sid = pm.status().sessionId;

  pm.sleep();
  assert.equal(pm.status().status, 'down');
  assert.equal(pm.status().sessionId, sid, 'the session id is kept');
  await sleep(100);
  assert.equal(pm.status().status, 'down', 'a stopped process is not restarted');
  assert.equal(env.rec.entries.some((e) => e.role === 'system' && /stopped unexpectedly/.test(e.text)), false);

  // The session id is kept in memory, so the PM can look idle before its new process has started: wait for the launch itself.
  pm.wake();
  await until(() => launchesIn(dir).length === 2, 'the second launch');
  await until(idleOf(pm), 'idle after the second wake');
  const launches = launchesIn(dir);
  assert.equal(launches.length, 2);
  assert.deepEqual(valuesAfter(launches[1], '--resume'), [sid]);
});

test('a project entry carries pm; the main PM entry carries none and the project reply is not unread', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  const main = env.make();
  const proj = env.make(projectOpts(env, 'puzzlebox'));
  main.start();
  proj.wake();
  await until(idleOf(main), 'main idle');
  await until(idleOf(proj), 'project idle');

  main.send('hello main');
  await until(() => env.rec.entries.some((e) => e.role === 'pm' && !e.pm), 'the main reply');
  const mainReply = env.rec.entries.find((e) => e.role === 'pm' && e.text === 'PM heard: hello main');
  assert.equal(mainReply.pm, undefined, 'the main PM entry has no pm key');
  // The main reply is unread until the owner sends his next message (the project message below clears the unread list).
  assert.ok(env.ctx.unread.list().items.some((it) => it.id === mainReply.id), 'the main reply is unread');

  proj.send('hello project');
  await until(() => entriesOf(env, 'ppm:puzzlebox').some((e) => e.role === 'pm'), 'the project reply');
  const projOwner = entriesOf(env, 'ppm:puzzlebox').find((e) => e.role === 'owner');
  assert.equal(projOwner.text, 'hello project');
  const projReply = entriesOf(env, 'ppm:puzzlebox').find((e) => e.role === 'pm');
  assert.equal(env.ctx.unread.list().items.some((it) => it.id === projReply.id), false, 'a project reply does not mark unread');
});

test('agent events: an event of a project PM chat goes to that project PM only; a doc event goes to the main PM only', { timeout: 30000 }, async (t) => {
  const env = makeEnv({ projectPms: true, projectPmProjects: ['puzzlebox'] }, { withDocs: true });
  t.after(() => env.cleanup());
  const main = env.make();
  env.ctx.pm = main;
  const proj = env.make(projectOpts(env, 'puzzlebox'));
  const city = docCall(env.docs, 'POST', '/api/docs', { title: 'Demo City' });
  main.start();
  proj.wake();
  await until(idleOf(main), 'main idle');
  await until(idleOf(proj), 'project idle');
  const agent = (chat) => ({ id: 'a-222222', name: 'og-lead', projectName: 'puzzlebox', mode: 'headed', chat });
  const mainEvents = () => env.rec.entries.filter((e) => e.role === 'event' && !e.pm);

  env.bus.emit('agent.event', { kind: 'attention', agent: agent('ppm:puzzlebox'), text: 'Which level?' });
  await until(() => entriesOf(env, 'ppm:puzzlebox').some((e) => e.role === 'event'), 'the project event');
  await sleep(100);
  assert.equal(mainEvents().length, 0, 'the main PM did not take the project chat event');

  env.bus.emit('agent.event', { kind: 'attention', agent: agent(city.id), text: 'Which way?' });
  await until(() => mainEvents().length === 1, 'the main event');
  assert.equal(mainEvents()[0].docId, city.id);
  await sleep(100);
  assert.equal(entriesOf(env, 'ppm:puzzlebox').filter((e) => e.role === 'event').length, 1, 'the project PM did not take the doc event');
});

test('sendGuest is refused for a project PM with status 400', (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  const proj = env.make(projectOpts(env, 'puzzlebox'));
  assert.throws(
    () => proj.sendGuest({ inviteId: 'inv-1', name: 'Guest', docId: 'doc-1', docTitle: 'Plan', text: 'hi' }),
    (err) => err.status === 400 && err.message === 'project PMs take no guest turns',
  );
});

test('the project PM prompt has no desktop section; the driving notes only with drivingVoice all', async (t) => {
  const env = makeEnv({ driving: true, drivingVoice: 'main-only' });
  t.after(() => env.cleanup());
  const dir = dirOf(env, 'puzzlebox');
  const promptFile = path.join(env.home, 'project-prompt.md');
  fs.writeFileSync(promptFile, 'PROJECT PROMPT TEST');
  const proj = env.make(projectOpts(env, 'puzzlebox', { promptFile }));
  proj.wake();
  await until(idleOf(proj), 'idle');
  // Exactly the project prompt: no computer-use notes, and no driving notes while the voice is main-only.
  assert.equal(argAfter(launchesIn(dir)[0], '--append-system-prompt'), 'PROJECT PROMPT TEST\n\nYou are the project PM for puzzlebox.');

  // A driving change does not relaunch a running project PM.
  env.ctx.settings.update({ pm: { drivingVoice: 'all' } });
  await sleep(100);
  assert.equal(launchesIn(dir).length, 1, 'no relaunch for a driving change');

  // The next spawn picks it up: the driving notes are added now that the voice is all.
  proj.sleep();
  proj.wake();
  await until(() => launchesIn(dir).length === 2, 'the second launch');
  assert.equal(argAfter(launchesIn(dir)[1], '--append-system-prompt'), `PROJECT PROMPT TEST\n\nYou are the project PM for puzzlebox.\n\n${DRIVING_PM}`);
});

test('ask: the reply text of the turn resolves the promise; an asleep PM wakes first', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  const proj = env.make(projectOpts(env, 'puzzlebox'));
  const answer = await proj.ask('What is the state?');
  assert.equal(answer, 'PM heard: [From the main PM] What is the state?');
  assert.equal(launchesIn(dirOf(env, 'puzzlebox')).length, 1, 'the ask woke the project PM');
  assert.ok(entriesOf(env, 'ppm:puzzlebox').some((e) => e.role === 'event' && /^\[From the main PM\] What is the state\?$/.test(e.text)));
});

test('ask: a sleep while the question is waiting resolves it with an empty string', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  const proj = env.make(projectOpts(env, 'puzzlebox'));
  proj.wake();
  await until(idleOf(proj), 'idle');
  // HOLD keeps the fake's reply open until a release file exists, so the turn is still running when the PM sleeps.
  const pending = proj.ask('HOLD this');
  await until(() => proj.status().status === 'thinking', 'the held turn');
  proj.sleep();
  assert.equal(await pending, '');
});

test('a project PM relaunches when its model changes, and its own model comes from opts.model', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  const dir = dirOf(env, 'puzzlebox');
  let model = 'claude-sonnet-5-5';
  const proj = env.make(projectOpts(env, 'puzzlebox', { model: () => model }));
  proj.wake();
  await until(idleOf(proj), 'idle');
  model = 'claude-haiku-5-5';
  env.ctx.settings.update({ pm: {} });
  await until(() => launchesIn(dir).length === 2, 'the relaunch');
  assert.equal(argAfter(launchesIn(dir)[1], '--model'), 'claude-haiku-5-5');
  assert.equal(proj.status().model, 'claude-haiku-5-5');
});

test('the project PM may not read the main folder, any mcp.json, or another project folder; its own folder stays open', async (t) => {
  const env = makeEnv({ projectPmProjects: ['puzzlebox', 'demo-city'] });
  t.after(() => env.cleanup());
  const main = env.make();
  const proj = env.make(projectOpts(env, 'puzzlebox'));
  main.start();
  proj.wake();
  await until(idleOf(main), 'main idle');
  await until(idleOf(proj), 'project idle');
  const projDeny = denyOf(launchesIn(dirOf(env, 'puzzlebox'))[0]);
  assert.ok(projDeny.includes(`Read(${require('../server/programs').rulePath(env.home)}/pm/**)`), 'the main PM folder');
  assert.ok(projDeny.includes(`Read(${require('../server/programs').rulePath(env.home)}/**/mcp.json)`), 'every mcp.json');
  assert.ok(projDeny.includes(`Read(${require('../server/programs').rulePath(env.home)}/ppm/demo-city/**)`), 'the other project folder');
  assert.equal(projDeny.includes(`Read(${require('../server/programs').rulePath(env.home)}/ppm/puzzlebox/**)`), false, 'its own folder stays readable');
  // The main PM keeps the rules it had before: the same list as denyReadRules for its home.
  assert.deepEqual(denyOf(launchesIn(path.join(env.home, 'pm'))[0]), pmModule.denyReadRules(env.home));
});

test('turning pm.projectPms on relaunches the main PM with the project notes and ANVIL_PM_PROJECTS', { skip: !fs.existsSync(MAIN_NOTES) && 'project-pm-main.md is not written yet' }, async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  const dir = path.join(env.home, 'pm');
  const main = env.make();
  main.start();
  await until(idleOf(main), 'main idle');
  const mcpFile = path.join(env.home, 'mcp.json');
  assert.equal(JSON.parse(fs.readFileSync(mcpFile, 'utf8')).mcpServers.anvil.env.ANVIL_PM_PROJECTS, undefined);
  assert.equal(argAfter(launchesIn(dir)[0], '--append-system-prompt').includes(MAIN_NOTES_TEXT()), false);

  env.ctx.settings.update({ pm: { projectPms: true } });
  await until(() => launchesIn(dir).length === 2, 'the main relaunch');
  await until(idleOf(main), 'main idle after the relaunch');
  assert.equal(JSON.parse(fs.readFileSync(mcpFile, 'utf8')).mcpServers.anvil.env.ANVIL_PM_PROJECTS, '1');
  assert.equal(argAfter(launchesIn(dir)[1], '--append-system-prompt').endsWith(MAIN_NOTES_TEXT()), true);
});
