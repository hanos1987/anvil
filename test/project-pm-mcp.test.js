'use strict';
process.env.ANVIL_OWNER_NAME = 'Sam'; // the owner's name in the text the server shows
// Tests for the tool profiles in bin/anvil-mcp: the project PM's set (ANVIL_PM_ROLE=project), the main PM's set with
// ask_project_pm and project_state (ANVIL_PM_PROJECTS=1), and the report, state and ask tools. Each test starts the
// server as a child over stdio with the MCP SDK client, pointed at a stub HTTP backend that records every request.
// Nothing touches a real Anvil. Also checks the two project PM prompt files.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const BIN = path.join(__dirname, '..', 'bin', 'anvil-mcp');
const PROMPTS = path.join(__dirname, '..', 'server', 'prompts');
const PPM_TOKEN = 'demo-city-pm-token';
const MAIN_TOKEN = 'main-pm-token';
const PROJECT_ENV = { ANVIL_PM_ROLE: 'project', ANVIL_PM_PROJECT: 'demo-city' };

const DOC_TOOLS = [
  'doc_add_block', 'doc_add_image', 'doc_add_video', 'doc_comment', 'doc_create', 'doc_import_markdown', 'doc_link_folder',
  'doc_list', 'doc_move', 'doc_open', 'doc_read', 'doc_remove_block', 'doc_tick', 'doc_update_block',
];
// The whole project PM set: 13 named tools and every doc tool.
const PROJECT_SET = [
  'list_agents', 'needs_attention', 'pin_message', 'read_agent', 'report_up', 'send_file', 'send_to_agent', 'set_agent_chat',
  'set_agent_effort', 'set_state_card', 'show_image', 'start_agent', 'stop_agent', ...DOC_TOOLS,
].sort();

let stub;
let stubUrl;
let requests = [];

/** The stub's answer to one route. Only the project PM's token and the main PM's token are accepted. */
function route(method, pathname, search, body) {
  if (method === 'POST' && pathname === '/api/ppm/report') return { status: 200, json: { ok: true, kind: body.kind } };
  if (method === 'POST' && pathname === '/api/ppm/state') {
    if (body.text.length > 3000) return { status: 400, json: { error: 'the state card is longer than 3000 characters' } };
    return { status: 200, json: { ok: true } };
  }
  if (method === 'POST' && pathname === '/api/ppm/ask') {
    if (body.project === 'no-such-project') return { status: 404, json: { error: 'no project "no-such-project"' } };
    // A project PM that does not answer in time: the backend says so in the body, with a 200.
    if (body.project === 'quiet-project') return { status: 200, json: { error: 'the project PM did not answer within 10 minutes' } };
    return { status: 200, json: { answer: `Two agents are running. You asked: ${body.question}` } };
  }
  if (method === 'GET' && pathname === '/api/ppm/state') {
    const project = new URLSearchParams(search).get('project');
    const text = project === 'Empty Project' ? '' : 'Demo City is the 3D game.\nOne agent is running.';
    return { status: 200, json: { project, text } };
  }
  return { status: 404, json: { error: `no route ${method} ${pathname}` } };
}

/** Stub backend: checks the bearer token, records the request, then answers it. */
function handleStub(req, res) {
  const url = new URL(req.url, 'http://stub');
  let raw = '';
  req.on('data', (chunk) => {
    raw += chunk;
  });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ method: req.method, path: url.pathname, query: url.search, auth: req.headers.authorization, body });
    const allowed = [`Bearer ${PPM_TOKEN}`, `Bearer ${MAIN_TOKEN}`].includes(req.headers.authorization);
    const answer = allowed ? route(req.method, url.pathname, url.search, body) : { status: 401, json: { error: 'unauthorized' } };
    res.writeHead(answer.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer.json));
  });
}

/** Starts the server with this environment and token, runs fn with its client, then closes the client. */
async function withServer(env, token, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN],
    env: { ANVIL_LOCAL_FILE: '/nonexistent-anvil-local', ANVIL_URL: stubUrl, ANVIL_TOKEN: token, ...env },
  });
  const client = new Client({ name: 'anvil-mcp-test', version: '0.0.0' });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

/** The sorted names of the tools this server offers. */
async function toolNames(client) {
  const { tools } = await client.listTools();
  return tools.map((t) => t.name).sort();
}

/** Call a tool and return its text and error flag. */
async function callOn(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  assert.equal(res.content[0].type, 'text');
  return { text: res.content[0].text, isError: res.isError === true };
}

/** True when the server refuses the tool: an error result, or a protocol error for a tool it does not have. */
async function refused(client, name, args = {}) {
  try {
    const res = await client.callTool({ name, arguments: args });
    return res.isError === true;
  } catch {
    return true;
  }
}

/** The most recent request the stub received. */
function last() {
  assert.ok(requests.length > 0, 'the backend got no request');
  return requests[requests.length - 1];
}

/** The prompt file's line count: one per newline, since each file ends with one. */
function lineCount(file) {
  return (fs.readFileSync(file, 'utf8').match(/\n/g) || []).length;
}

before(async () => {
  stub = http.createServer(handleStub);
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  stubUrl = `http://127.0.0.1:${stub.address().port}`;
});

after(async () => {
  await new Promise((resolve) => stub.close(resolve));
});

test('a project PM (ANVIL_PM_ROLE=project) is offered exactly the project set, with report_up and set_state_card', async () => {
  const names = await withServer(PROJECT_ENV, PPM_TOKEN, toolNames);
  assert.deepEqual(names, PROJECT_SET);
  assert.equal(names.length, 27);
  assert.ok(names.includes('report_up'));
  assert.ok(names.includes('set_state_card'));
});

test('a project PM is offered every doc tool, and none of the desktop, secret, guest, Studio, settings or main-only tools', async () => {
  const names = await withServer(PROJECT_ENV, PPM_TOKEN, toolNames);
  for (const doc of DOC_TOOLS) assert.ok(names.includes(doc), `missing ${doc}`);
  const barred = names.filter((n) => /^(desktop_|secret_(box|copy)|guest_|studio_)/.test(n));
  assert.deepEqual(barred, []);
  for (const name of ['set_project_chat', 'list_projects', 'project_brief', 'project_todos', 'add_todo', 'update_todo', 'archive_project',
    'set_pm_model', 'create_project', 'show_agent', 'ask_project_pm', 'project_state']) {
    assert.ok(!names.includes(name), `${name} must not be offered to a project PM`);
  }
});

test('a project PM that calls ask_project_pm is refused, and the backend is not called', async () => {
  await withServer(PROJECT_ENV, PPM_TOKEN, async (client) => {
    const count = requests.length;
    assert.equal(await refused(client, 'ask_project_pm', { project: 'demo-city', question: 'What is open?' }), true);
    assert.equal(requests.length, count, 'the backend must not be called');
  });
});

test('the main PM with ANVIL_PM_PROJECTS unset is offered the same 58 tools as before (with set_owner_name), the six game tools and the 76 Studio tools, without ask_project_pm or project_state', async () => {
  await withServer({}, MAIN_TOKEN, async (client) => {
    const names = await toolNames(client);
    assert.equal(names.length, 140);
    assert.equal(names.filter((n) => n.startsWith('studio_')).length, 76);
    assert.ok(names.includes('game_where') && names.includes('game_new'), 'the Game Studio tools');
    assert.ok(names.includes('iteration_view_set'));
    assert.ok(names.includes('set_project_chat'));
    assert.ok(names.includes('secret_copy'));
    assert.ok(names.includes('desktop_click'));
    assert.ok(names.includes('guest_reply'));
    assert.ok(!names.includes('ask_project_pm'));
    assert.ok(!names.includes('project_state'));
    assert.ok(!names.includes('report_up'));
    assert.ok(!names.includes('set_state_card'));
  });
});

test('the main PM with ANVIL_PM_PROJECTS=1 is also offered ask_project_pm and project_state', async () => {
  await withServer({ ANVIL_PM_PROJECTS: '1' }, MAIN_TOKEN, async (client) => {
    const names = await toolNames(client);
    assert.equal(names.length, 142);
    assert.ok(names.includes('ask_project_pm'));
    assert.ok(names.includes('project_state'));
    assert.ok(!names.includes('report_up'));
    assert.ok(!names.includes('set_state_card'));
  });
});

test('report_up: POST /api/ppm/report with the project PM token; kind, text and picture are sent', async () => {
  await withServer(PROJECT_ENV, PPM_TOKEN, async (client) => {
    const r = await callOn(client, 'report_up', { kind: 'decision', text: 'Sam, pick the save format.', picture: '/home/user/shot.png' });
    assert.equal(r.isError, false);
    assert.equal(r.text, 'Reported to the main PM (decision).');
    const req = last();
    assert.equal(req.method, 'POST');
    assert.equal(req.path, '/api/ppm/report');
    assert.equal(req.auth, `Bearer ${PPM_TOKEN}`);
    assert.deepEqual(req.body, { kind: 'decision', text: 'Sam, pick the save format.', picture: '/home/user/shot.png' });
  });
});

test('report_up: without a picture the body has no picture', async () => {
  await withServer(PROJECT_ENV, PPM_TOKEN, async (client) => {
    const r = await callOn(client, 'report_up', { kind: 'milestone', text: 'The build runs.' });
    assert.equal(r.text, 'Reported to the main PM (milestone).');
    assert.deepEqual(last().body, { kind: 'milestone', text: 'The build runs.' });
  });
});

test('report_up: a kind outside the four, or text over 1200 characters, is refused before the backend is called', async () => {
  await withServer(PROJECT_ENV, PPM_TOKEN, async (client) => {
    const count = requests.length;
    assert.equal(await refused(client, 'report_up', { kind: 'routine', text: 'Step 4 done.' }), true);
    assert.equal(await refused(client, 'report_up', { kind: 'failure', text: 'x'.repeat(1201) }), true);
    assert.equal(requests.length, count, 'the backend must not be called');
  });
});

test('report_up: a backend refusal comes back as an isError result with its message', async () => {
  await withServer(PROJECT_ENV, 'wrong-token', async (client) => {
    const r = await callOn(client, 'report_up', { kind: 'conflict', text: 'Two agents want the same port.' });
    assert.equal(r.isError, true);
    assert.equal(r.text, 'unauthorized');
    assert.equal(last().path, '/api/ppm/report');
  });
});

test('set_state_card: POST /api/ppm/state with the text; a card over 3000 characters is refused before the backend', async () => {
  await withServer(PROJECT_ENV, PPM_TOKEN, async (client) => {
    const r = await callOn(client, 'set_state_card', { text: 'Demo City is the 3D game.\nTwo agents are running.' });
    assert.equal(r.isError, false);
    assert.equal(r.text, 'State card saved.');
    assert.equal(last().path, '/api/ppm/state');
    assert.equal(last().auth, `Bearer ${PPM_TOKEN}`);
    assert.deepEqual(last().body, { text: 'Demo City is the 3D game.\nTwo agents are running.' });
    const count = requests.length;
    assert.equal(await refused(client, 'set_state_card', { text: 'x'.repeat(3001) }), true);
    assert.equal(requests.length, count, 'the backend must not be called');
  });
});

test('ask_project_pm (main PM): POST /api/ppm/ask with the project and question; the reply is the answer text', async () => {
  await withServer({ ANVIL_PM_PROJECTS: '1' }, MAIN_TOKEN, async (client) => {
    const r = await callOn(client, 'ask_project_pm', { project: 'demo-city', question: 'What is open?' });
    assert.equal(r.isError, false);
    assert.equal(r.text, 'Two agents are running. You asked: What is open?');
    const req = last();
    assert.equal(req.method, 'POST');
    assert.equal(req.path, '/api/ppm/ask');
    assert.equal(req.auth, `Bearer ${MAIN_TOKEN}`);
    assert.deepEqual(req.body, { project: 'demo-city', question: 'What is open?' });
  });
});

test('ask_project_pm: an error in the reply, or a refused project, comes back as an isError result with the text', async () => {
  await withServer({ ANVIL_PM_PROJECTS: '1' }, MAIN_TOKEN, async (client) => {
    const quiet = await callOn(client, 'ask_project_pm', { project: 'quiet-project', question: 'Still there?' });
    assert.equal(quiet.isError, true);
    assert.equal(quiet.text, 'the project PM did not answer within 10 minutes');
    const missing = await callOn(client, 'ask_project_pm', { project: 'no-such-project', question: 'Hello?' });
    assert.equal(missing.isError, true);
    assert.equal(missing.text, 'no project "no-such-project"');
  });
});

test('project_state (main PM): GET /api/ppm/state with the project name URL-encoded; the card text is returned', async () => {
  await withServer({ ANVIL_PM_PROJECTS: '1' }, MAIN_TOKEN, async (client) => {
    const r = await callOn(client, 'project_state', { project: 'Demo City' });
    assert.equal(r.isError, false);
    assert.equal(r.text, 'Demo City is the 3D game.\nOne agent is running.');
    const req = last();
    assert.equal(req.method, 'GET');
    assert.equal(req.path, '/api/ppm/state');
    assert.equal(req.query, '?project=Demo%20City');
    assert.equal(req.auth, `Bearer ${MAIN_TOKEN}`);
    const empty = await callOn(client, 'project_state', { project: 'Empty Project' });
    assert.equal(empty.text, 'No state card yet.');
  });
});

test('the project PM prompt exists, is under 80 lines, and carries the quiet rule and the report kinds', () => {
  const file = path.join(PROMPTS, 'project-pm.md');
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(lineCount(file) < 80, `project-pm.md has ${lineCount(file)} lines`);
  assert.match(text, /\[quiet\]/);
  for (const word of ['report_up', 'set_state_card', 'milestone', 'decision', 'failure', 'conflict']) {
    assert.match(text, new RegExp(word));
  }
});

test('the main PM prompt for project PMs exists and is under 30 lines, and names the two tools', () => {
  const file = path.join(PROMPTS, 'project-pm-main.md');
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(lineCount(file) < 30, `project-pm-main.md has ${lineCount(file)} lines`);
  assert.match(text, /ask_project_pm/);
  assert.match(text, /project_state/);
  assert.match(text, /\[Project report\]/);
});
