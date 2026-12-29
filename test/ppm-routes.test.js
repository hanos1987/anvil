'use strict';
const { ALL_ON } = require('./fixtures/all-on-permissions');
process.env.ANVIL_OWNER_NAME = 'Sam'; // the owner's name in the text the server shows
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for the Demo City pilot's HTTP side (server/index.js and server/ppm.js) against the real server, in-process: the routes
// a project PM may call, the refusals for the rest, the scope of its agents and docs, the report and state routes, the asks, the
// message routing and the websocket refusal. Every server here uses the test-only fake claude (test/fake-claude.js) and a stub
// wrappit on PATH. Never the real claude.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const WebSocket = require('ws');

const FAKE_SERVER = path.join(__dirname, 'fake-claude.js');
const WRAPPIT_STUB = path.join(__dirname, 'fake', 'wrappit-stub.js');
const TOKEN = 'ppm-routes-test-token';
const PROJECT = 'puzzlebox';

/** Poll until check() returns a truthy value, or fail after ms. */
async function until(check, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Starts the real server in a temp home with two projects (puzzlebox and other). Returns the handle, the base URL and the
 * folders. The server is shut down, and its tmux socket and folders removed, when the test ends.
 */
async function startAnvil(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-ppm-routes-'));
  const sock = path.join(root, 'tmux.sock');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(WRAPPIT_STUB, path.join(bin, 'wrappit'));
  const projects = path.join(root, 'projects');
  for (const name of [PROJECT, 'other']) fs.mkdirSync(path.join(projects, name), { recursive: true });
  const wrappitList = path.join(root, 'wrappit-projects.json');
  fs.writeFileSync(wrappitList, '[]');
  const claudeProjects = path.join(root, 'claude-projects');
  fs.mkdirSync(claudeProjects, { recursive: true });
  // The PM runs on claude here (the default is an agy model, which would run the real agy).
  fs.mkdirSync(path.join(root, 'home'), { recursive: true });
  fs.writeFileSync(path.join(root, 'home', 'settings.json'), JSON.stringify({ permissions: ALL_ON, pm: { model: 'claude-sonnet-5-5' } }));
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('ANVIL_') && k !== 'TMUX') env[k] = v;
  }
  const { start } = require('../server/index.js');
  const handle = await start({
    env: {
      ...env,
      PATH: `${bin}:${process.env.PATH}`,
      ANVIL_HOME: path.join(root, 'home'),
      ANVIL_PORT: '0',
      ANVIL_TOKEN: TOKEN,
      ANVIL_TMUX_SOCKET: sock,
      ANVIL_CLAUDE_BIN: FAKE_SERVER,
      ANVIL_WRAPPIT_PROJECTS: wrappitList,
      ANVIL_VOICE: 'off',
      ANVIL_USAGE: 'off',
      ANVIL_GUEST_PORT: 'off',
      ANVIL_MODELS: path.join(root, 'no-models'),
      ANVIL_CLAUDE_PROJECTS: claudeProjects,
      ANVIL_DOCS_SEED: 'off',
    },
    log: () => {},
  });
  t.after(async () => {
    await handle.close();
    spawnSync('tmux', ['-S', sock, 'kill-server'], { stdio: 'ignore' });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8 });
  });
  const base = handle.ctx.config.url;
  const home = handle.ctx.config.home;
  for (const name of [PROJECT, 'other']) {
    const added = await call(base, TOKEN, 'POST', '/api/projects/add', { path: path.join(projects, name) });
    assert.equal(added.status, 200, `add project ${name}: ${added.text}`);
  }
  return { handle, base, home, ctx: handle.ctx };
}

/** One HTTP call with a bearer token. Returns { status, json, text }. */
async function call(base, token, method, p, body) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, json, text };
}

/** Turns the Demo City pilot on for one project, through the settings route (as the owner does). */
async function pilotOn(base, projects = [PROJECT]) {
  const r = await call(base, TOKEN, 'PUT', '/api/settings', { pm: { projectPms: true, projectPmProjects: projects } });
  assert.equal(r.status, 200, r.text);
}

/** The state of a project in GET /api/ppm (as the owner sees it). */
async function stateOf(base, project = PROJECT) {
  const list = (await call(base, TOKEN, 'GET', '/api/ppm')).json;
  const row = list.find((r) => r.project === project);
  return row ? row.state : null;
}

/** The project PM's token, from its mcp.json (the registry writes the file when the PM is first used). */
function pmTokenOf(home, project = PROJECT) {
  const cfg = JSON.parse(fs.readFileSync(path.join(home, 'ppm', project, 'mcp.json'), 'utf8'));
  return cfg.mcpServers.anvil.env.ANVIL_TOKEN;
}

/** Wakes the project PM as the owner does, and waits until it is idle; returns its token. */
async function wakeAndTokenOf(s, project = PROJECT) {
  const r = await call(s.base, TOKEN, 'POST', `/api/ppm/${project}/wake`);
  assert.equal(r.status, 200, r.text);
  await until(() => s.ctx.ppm.status(project).state === 'idle', 'the project PM idle');
  return pmTokenOf(s.home, project);
}

test('pilot off: the project PM routes answer as if there were no project PM, and nothing is made on disk', async (t) => {
  const s = await startAnvil(t);
  assert.deepEqual((await call(s.base, TOKEN, 'GET', '/api/ppm')).json, []);
  const report = await call(s.base, TOKEN, 'POST', '/api/ppm/report', { kind: 'decision', text: 'x' });
  assert.equal(report.status, 403, 'Sam cannot report as a project PM');
  const mainReport = await call(s.base, s.ctx.pmToken, 'POST', '/api/ppm/report', { kind: 'decision', text: 'x' });
  assert.equal(mainReport.status, 403, 'the main PM cannot report as a project PM');
  assert.equal((await call(s.base, TOKEN, 'POST', `/api/ppm/${PROJECT}/wake`)).status, 400);
  const state = await call(s.base, TOKEN, 'GET', `/api/ppm/state?project=${PROJECT}`);
  assert.equal(state.status, 400);
  assert.equal((await call(s.base, 'not-a-token', 'POST', '/api/ppm/report', { kind: 'decision', text: 'x' })).status, 401);
  assert.equal(fs.existsSync(path.join(s.home, 'ppm')), false, 'no folder under ppm/');
});

test('pilot on: a project PM is listed asleep, wakes for the owner, and its token is its own role, limited to its routes', async (t) => {
  const s = await startAnvil(t);
  await pilotOn(s.base);
  assert.equal(await stateOf(s.base), 'asleep');
  const token = await wakeAndTokenOf(s);
  assert.notEqual(token, TOKEN);
  assert.notEqual(token, s.ctx.pmToken);

  // Routes outside its list are refused, whether or not they exist.
  for (const [method, p] of [['GET', '/api/state'], ['PUT', '/api/settings'], ['GET', '/api/ppm'], ['POST', '/api/ppm/ask'], [`POST`, `/api/ppm/${PROJECT}/sleep`], ['GET', '/api/nothing-here']]) {
    const r = await call(s.base, token, method, p, method === 'GET' ? undefined : {});
    assert.equal(r.status, 403, `${method} ${p}`);
    assert.equal(r.json.error, 'project PMs may not use this route', `${method} ${p}`);
  }
  // A raw file route is not for a project PM either.
  const raw = await fetch(`${s.base}/api/pm/files/abc/raw`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(raw.status, 403);
  await raw.text();
  // A file in the data folder but not its own: refused by the scope, not by the list.
  const picture = await call(s.base, token, 'POST', '/api/pm/show_image', { path: path.join(s.home, 'mcp.json') });
  assert.equal(picture.status, 403);
  assert.equal(picture.json.error, 'that file is not one a project PM may use');
  // Websockets refuse a project PM's token.
  const outcome = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${s.handle.ctx.config.port}/ws?token=${token}`);
    ws.on('open', () => resolve('open'));
    ws.on('error', (err) => resolve(err.message));
  });
  assert.notEqual(outcome, 'open');
  assert.match(outcome, /401/);
});

test('a project PM reports to the main PM and keeps its state card; the owner has no state route to write', async (t) => {
  const s = await startAnvil(t);
  await pilotOn(s.base);
  const token = await wakeAndTokenOf(s);

  const decision = await call(s.base, token, 'POST', '/api/ppm/report', { kind: 'decision', text: 'Use the 3D rig' });
  assert.deepEqual(decision.json, { ok: true });
  await until(() => s.ctx.pm.transcript(300).some((e) => e.role === 'event' && e.text === `[Project report] ${PROJECT} (decision): Use the 3D rig`), 'the report in the main PM');
  const bad = await call(s.base, token, 'POST', '/api/ppm/report', { kind: 'note', text: 'x' });
  assert.equal(bad.status, 400);
  assert.equal((await call(s.base, TOKEN, 'POST', '/api/ppm/report', { kind: 'decision', text: 'x' })).status, 403, 'Sam cannot report');

  assert.deepEqual((await call(s.base, token, 'POST', '/api/ppm/state', { text: 'Level two is blocked' })).json, { ok: true });
  const card = await call(s.base, TOKEN, 'GET', `/api/ppm/state?project=${PROJECT}`);
  assert.deepEqual(card.json, { project: PROJECT, text: 'Level two is blocked' });
  const long = await call(s.base, token, 'POST', '/api/ppm/state', { text: 'x'.repeat(3001) });
  assert.equal(long.status, 400);
  assert.equal((await call(s.base, TOKEN, 'POST', '/api/ppm/state', { text: 'x' })).status, 403, 'Sam has no state route to write');
});

test('the main PM asks a project PM and gets the answer; the owner may ask too; an unlisted project is refused', async (t) => {
  const s = await startAnvil(t);
  await pilotOn(s.base);
  const byMain = await call(s.base, s.ctx.pmToken, 'POST', '/api/ppm/ask', { project: PROJECT, question: 'What is the state?' });
  assert.equal(byMain.status, 200, byMain.text);
  assert.deepEqual(byMain.json, { answer: 'PM heard: [From the main PM] What is the state?' });
  const byOwner = await call(s.base, TOKEN, 'POST', '/api/ppm/ask', { project: PROJECT, question: 'Still there?' });
  assert.equal(byOwner.status, 200);
  assert.match(byOwner.json.answer, /Still there\?/);
  const unlisted = await call(s.base, s.ctx.pmToken, 'POST', '/api/ppm/ask', { project: 'other', question: 'Hi' });
  assert.equal(unlisted.status, 400);
  assert.equal(unlisted.json.error, 'no project PM for other');
});

test('scope: a project PM lists and starts agents of its own project only, and another project agent is refused', async (t) => {
  const s = await startAnvil(t);
  await pilotOn(s.base);
  const token = await wakeAndTokenOf(s);
  const other = await call(s.base, TOKEN, 'POST', '/api/agents', { project: 'other', mode: 'headless', task: 'Other job', name: 'other-1' });
  assert.equal(other.status, 200, other.text);
  const ours = await call(s.base, TOKEN, 'POST', '/api/agents', { project: PROJECT, mode: 'headless', task: 'Our job', name: 'og-1' });
  assert.equal(ours.status, 200, ours.text);

  const list = await call(s.base, token, 'GET', '/api/agents');
  assert.equal(list.status, 200);
  assert.ok(list.json.length >= 1);
  assert.ok(list.json.every((a) => a.projectName === PROJECT), 'only its own project');
  assert.ok(list.json.some((a) => a.id === ours.json.id));

  // A start is forced into its project, and its chat is its own project PM, whatever the body says.
  const forced = await call(s.base, token, 'POST', '/api/agents', { project: 'other', mode: 'headless', task: 'Sneaky', name: 'og-2', from: 'pm' });
  assert.equal(forced.status, 200, forced.text);
  assert.equal(forced.json.projectName, PROJECT);
  assert.equal(forced.json.chat, `ppm:${PROJECT}`);
  const asMain = await call(s.base, token, 'POST', '/api/agents', { project: PROJECT, mode: 'headless', task: 'x', chat: 'pm' });
  assert.equal(asMain.status, 403, 'the PM tab is not its chat');
  assert.equal(asMain.json.error, 'that chat is in another project');

  // Another project's agent: refused on every agent route.
  for (const [method, p, body] of [
    ['POST', `/api/agents/${other.json.id}/stop`, undefined],
    ['GET', `/api/agents/${other.json.id}/read`, undefined],
    ['POST', `/api/agents/${other.json.id}/send`, { text: 'hi' }],
    ['POST', `/api/agents/${other.json.id}/chat`, { chat: null }],
  ]) {
    const r = await call(s.base, token, method, p, body);
    assert.equal(r.status, 403, `${method} ${p}`);
    assert.equal(r.json.error, 'that agent is in another project', `${method} ${p}`);
  }
  const read = await call(s.base, token, 'GET', `/api/agents/${ours.json.id}/read`);
  assert.notEqual(read.status, 403, 'its own agent is readable');
});

test('scope: a project PM sees and changes its own docs; a new top-level doc gets its project; other docs are refused', async (t) => {
  const s = await startAnvil(t);
  await pilotOn(s.base);
  const token = await wakeAndTokenOf(s);
  const mine = (await call(s.base, TOKEN, 'POST', '/api/docs', { title: 'Demo City plan' })).json;
  const setMine = await call(s.base, TOKEN, 'POST', `/api/docs/${mine.doc ? mine.doc.id : mine.id}/project`, { project: PROJECT });
  assert.equal(setMine.status, 200, setMine.text);
  const theirsId = (await call(s.base, TOKEN, 'POST', '/api/docs', { title: 'Nobody project' })).json.id;
  assert.ok(theirsId);
  const mineId = mine.doc ? mine.doc.id : mine.id;

  const docs = (await call(s.base, token, 'GET', '/api/docs')).json.docs;
  assert.ok(docs.length >= 1 && docs.every((d) => d.project === PROJECT), 'the list shows only its project');
  assert.ok(docs.some((d) => d.id === mineId));
  assert.equal((await call(s.base, token, 'GET', `/api/docs/${theirsId}`)).status, 403);
  assert.equal((await call(s.base, token, 'GET', `/api/docs/${mineId}`)).status, 200);
  assert.equal((await call(s.base, token, 'POST', `/api/docs/${theirsId}/move`, { parent: mineId })).status, 403);
  assert.equal((await call(s.base, token, 'POST', `/api/docs/${mineId}/project`, { project: 'other' })).status, 403, 'a PM cannot set projects');

  const created = await call(s.base, token, 'POST', '/api/docs', { title: 'New from the PM' });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.project, PROJECT);
  const createdId = created.json.id;
  const check = (await call(s.base, TOKEN, 'GET', `/api/docs/${createdId}`)).json;
  assert.equal(check.project, PROJECT, 'the project is kept on the doc');

  assert.equal((await call(s.base, token, 'POST', '/api/docs', { title: 'Sneaky sub', parent: theirsId })).status, 403);
  const sub = await call(s.base, token, 'POST', '/api/docs', { title: 'Sub page', parent: mineId });
  assert.equal(sub.status, 200, sub.text);
  assert.equal((await call(s.base, TOKEN, 'GET', '/api/docs')).json.docs.find((d) => d.id === sub.json.id).project, PROJECT);
});

test('a message from the owner to a project PM view goes to that PM; the main view goes to the main PM', async (t) => {
  const s = await startAnvil(t);
  await pilotOn(s.base);
  await wakeAndTokenOf(s);
  const toProject = await call(s.base, TOKEN, 'POST', '/api/pm/send', { text: 'Hello project', view: { kind: 'ppm', project: PROJECT } });
  assert.equal(toProject.status, 200, toProject.text);
  await until(() => s.ctx.ppm.get(PROJECT).transcript(100).some((e) => e.role === 'owner' && e.text === 'Hello project'), 'Sam message in the project PM');
  assert.equal(s.ctx.pm.transcript(300).some((e) => e.text === 'Hello project'), false, 'not in the main PM');

  const toMain = await call(s.base, TOKEN, 'POST', '/api/pm/send', { text: 'Hello main', view: { kind: 'pm' } });
  assert.equal(toMain.status, 200);
  await until(() => s.ctx.pm.transcript(300).some((e) => e.role === 'owner' && e.text === 'Hello main'), 'Sam message in the main PM');
});

test('opening a project PM tab wakes it; switching the pilot off refuses its token and clears the list', async (t) => {
  const s = await startAnvil(t);
  await pilotOn(s.base);
  assert.equal(await stateOf(s.base), 'asleep');
  assert.equal((await call(s.base, TOKEN, 'POST', '/api/view', { view: { kind: 'ppm', project: PROJECT } })).status, 200);
  await until(() => s.ctx.ppm.status(PROJECT).state !== 'asleep', 'woken by the opened tab');
  const token = pmTokenOf(s.home);

  await pilotOn(s.base, []);
  assert.deepEqual((await call(s.base, TOKEN, 'GET', '/api/ppm')).json, []);
  assert.equal((await call(s.base, token, 'POST', '/api/ppm/report', { kind: 'decision', text: 'x' })).status, 401, 'the old token is refused');
});

test('GET /api/ppm/<project>/transcript: the owner reads a listed project PM\'s rows (tail, default 500); 404 for an unlisted project; the PM tokens are refused', async (t) => {
  const s = await startAnvil(t);
  // Pilot off: no project PM, so 404, and nothing is made on disk.
  assert.equal((await call(s.base, TOKEN, 'GET', `/api/ppm/${PROJECT}/transcript`)).status, 404);
  assert.equal(fs.existsSync(path.join(s.home, 'ppm')), false, 'no folder under ppm/');
  await pilotOn(s.base);
  assert.equal((await call(s.base, TOKEN, 'GET', '/api/ppm/other/transcript')).status, 404, 'a project that is not listed');
  const empty = await call(s.base, TOKEN, 'GET', `/api/ppm/${PROJECT}/transcript`);
  assert.equal(empty.status, 200, empty.text);
  assert.deepEqual(empty.json, { project: PROJECT, entries: [] });
  assert.equal(await stateOf(s.base), 'asleep', 'reading the transcript does not wake the PM');
  // Two messages to the project PM; the rows come back in order, tagged with the PM, and tail keeps the newest.
  for (const text of ['first note', 'second note']) {
    assert.equal((await call(s.base, TOKEN, 'POST', '/api/pm/send', { text, view: { kind: 'ppm', project: PROJECT } })).status, 200);
    await until(() => s.ctx.ppm.get(PROJECT).transcript(100).some((e) => e.text === text), `${text} in the project PM`);
  }
  const all = (await call(s.base, TOKEN, 'GET', `/api/ppm/${PROJECT}/transcript`)).json;
  assert.equal(all.project, PROJECT);
  assert.deepEqual(all.entries.filter((e) => e.role === 'owner').map((e) => e.text), ['first note', 'second note']);
  assert.ok(all.entries.every((e) => e.pm === `ppm:${PROJECT}`), 'every row is tagged with its project PM');
  const last = (await call(s.base, TOKEN, 'GET', `/api/ppm/${PROJECT}/transcript?tail=1`)).json;
  assert.deepEqual(last.entries, all.entries.slice(-1), 'tail=1 is the newest row');
  // A tail that is not a whole number from 1 to 2000 is 400.
  for (const bad of ['0', '-3', '2001', '1.5', 'abc']) {
    assert.equal((await call(s.base, TOKEN, 'GET', `/api/ppm/${PROJECT}/transcript?tail=${bad}`)).status, 400, `tail=${bad}`);
  }
  assert.equal((await call(s.base, TOKEN, 'GET', `/api/ppm/${PROJECT}/transcript?tail=2000`)).status, 200);
  // The owner only: the main PM's token and the project PM's own token are refused.
  assert.equal((await call(s.base, s.ctx.pmToken, 'GET', `/api/ppm/${PROJECT}/transcript`)).status, 403, 'the main PM is refused');
  assert.equal((await call(s.base, pmTokenOf(s.home), 'GET', `/api/ppm/${PROJECT}/transcript`)).status, 403, 'the project PM is refused');
});
