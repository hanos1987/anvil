'use strict';
// The folded routine traffic of the Project Manager chat, end to end in the web page (part of npm run e2e): agent events, digests,
// steps and quiet replies between two real messages are one closed line; real replies, the owner's messages, pictures, files, copy
// cards, pinned and flagged replies and quiet questions stay outside; the marks on the line (failed, waiting; never unread); the keyboard; an
// open line that stays open and still while rows arrive; the unread list; a reload; Show earlier messages; a doc's chat; a phone.
// The browser chain is the one studio-harness.js sets up, on the mock backend. Each test puts its own rows in the mock (chat())
// and opens its own page.
// Run from the repo root: xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/chat-folds.test.js
// Screenshots go to /tmp/anvil-e2e/folds-*.png.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { start } = require('./studio-harness');

const SHOTS = '/tmp/anvil-e2e';
const DESK = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const MIN = 60000;
// The made-up agents of the chat, with their ids and projects.
const AGENTS = {
  'lamp-fix': ['a-f00001', 'desk-lamp'], 'roof-fix': ['a-f00002', 'tiny-house'], 'moss-shader': ['a-f00003', 'garden'],
  'kiln-export': ['a-f00004', 'kiln'], 'tide-tables': ['a-f00005', 'harbor'],
};

let h, mock, seq = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 8000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(60);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}
const shot = (pg, name) => pg.screenshot({ path: path.join(SHOTS, name), animations: 'disabled' });
const api = (method, p, body) => fetch(mock.url + p, {
  method, headers: { authorization: 'Bearer ' + mock.token, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
}).then(async (r) => { const got = await r.json(); assert.ok(r.ok, `${method} ${p}: ${got.error}`); return got; });
const newDoc = async (title) => { const d = await api('POST', '/api/docs', { title }); return (d.doc || d).id; };

// ---- the rows ------------------------------------------------------------------------------------
// One row, without a time (chat() gives the rows their times, one minute apart, ending a minute ago).
const row = (role, text, extra) => ({ id: 'f-' + String(++seq).padStart(6, '0'), role, text, ...(extra || {}) });
const own = (text, extra) => row('owner', text, { source: 'typed', ...extra });
const reply = (text, extra) => row('pm', text, extra);
const quiet = (text, extra) => row('pm', text, { quiet: true, ...extra });
const step = (name, input = {}, extra) => row('tool', [name, input.agent].filter(Boolean).join(' '), { tool: { name: 'mcp__anvil__' + name, input }, ...extra });
// An agent event's text, as formatEvent in server/pm.js writes it.
const eventText = (name, verb, body) => `[Anvil event] Agent "${name}" (${AGENTS[name][0]}, project ${AGENTS[name][1]}, headed) ${verb}.\n${body}`;
const event = (name, verb = 'finished its turn', body = 'All good.', extra) => row('event', eventText(name, verb, body), extra);
const DIGEST = '[Anvil digest] 2 routine updates since 2:10 PM (read_agent for detail):\n- moss-shader (a-f00003, garden): Rendering the dusk picture.\n- kiln-export (a-f00004, kiln): Exported 4 of 12.';
const DOC_EDIT = '[Anvil doc] Morgan edited "Harbor notes" (2 changes since your last look):\n- Times: added "low water at 6:12"; removed "tbc"\nUse doc_read to see it.';

// Puts these rows in the mock as the whole chat, with nothing pinned and, of the rows, only the given ones unread. attention: the
// agents that wait for permission now.
function chat(rows, { unread = [], flagged = [], pinned = [], waiting = [] } = {}) {
  const t = Date.now() - rows.length * MIN;
  rows.forEach((e, i) => { e.ts = new Date(t + i * MIN).toISOString(); });
  mock.offerEarlier(false);
  mock.state.pm = { ...mock.state.pm, status: 'idle' };
  mock.state.transcript.length = 0;
  mock.state.transcript.push(...rows);
  const item = (e, attention) => ({ id: e.id, ts: e.ts, preview: e.text.slice(0, 120), sticky: !!(attention || e.quiet), reasons: [], attention });
  mock.state.unread.items = rows.filter((e) => unread.includes(e) || flagged.includes(e)).map((e) => item(e, flagged.includes(e) ? 'Look at this one' : null));
  mock.state.pins.items = pinned.map((e) => ({ id: e.id, ts: e.ts, role: e.role, preview: e.text, text: e.text, images: 0, files: [], summary: null, by: 'owner', pinnedAt: e.ts }));
  mock.state.agents.length = 0;
  for (const [name, [id, project]] of Object.entries(AGENTS)) {
    mock.addAgent({ id, name, projectPath: '/opt/anvil', projectName: project, status: waiting.includes(name) ? 'attention' : 'working', attention: waiting.includes(name) ? 'Claude needs your permission to use Bash' : '' });
  }
  return rows;
}
// A long chat: rounds of a question, routine rows and a reply. Each round is rowsOf(i).
const rounds = (n) => Array.from({ length: n }, (_, i) => [
  own(`Question ${i}`), step('read_agent', { agent: 'lamp-fix' }), event('lamp-fix', 'finished its turn', `Round ${i} is done.`), quiet(`Read round ${i}.`), reply(`Answer ${i}. The arm holds steady, and the next run starts soon.`),
]).flat();
// Runs fn with a page on the chat (at a size), and closes it.
async function withPage(fn, size = DESK, opts) {
  const c = await h.open('folds', size, opts);
  try {
    await c.page.locator('.transcript .row').first().waitFor({ state: 'attached' });
    await fn(c.page);
  } finally {
    await c.ctx.close().catch(() => {});
  }
}

// ---- the page -------------------------------------------------------------------------------------
const folds = (pg) => pg.locator('.transcript > .fold:not(.scope-hidden)');
const foldOf = (pg, e) => pg.locator('.transcript > .fold', { has: pg.locator(`.fold-body > .row[data-id="${e.id}"]`) });
const rowOf = (pg, e) => pg.locator(`.transcript .row[data-id="${e.id}"]`);
const sumOf = (fold) => fold.locator('.fold-head > .fold-sum');
const lineOf = (pg, e) => rowOf(pg, e).locator(':scope > .fold-line');
const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const textOf = async (loc) => flat(await loc.textContent());
const isOpen = async (fold) => (await sumOf(fold).getAttribute('aria-expanded')) === 'true';
const itemOpen = async (pg, e) => (await lineOf(pg, e).getAttribute('aria-expanded')) === 'true';
const mark = (fold, kind) => fold.locator(`.fold-head .fold-mark.${kind}`);
// The count a mark shows, or 0 when the mark is not there.
const markCount = async (fold, kind) => ((await mark(fold, kind).count()) && (await mark(fold, kind).isVisible()) ? Number((/\d+/.exec(await mark(fold, kind).textContent()) || [])[0]) : 0);
const timeOf = (pg, e) => pg.evaluate((ts) => A.fmtTime(ts), e.ts).then(flat);
const unreadIds = () => mock.state.unread.items.map((i) => i.id);
const topOf = (loc) => loc.evaluate((el) => el.getBoundingClientRect().top);
// The transcript as it reads from top to bottom: 'fold' for a closed or open line, and the id of each row outside one.
const shape = (pg) => pg.evaluate(() => [...document.querySelector('.transcript').children]
  .filter((n) => !n.classList.contains('scope-hidden') && (n.classList.contains('fold') || n.dataset.id))
  .map((n) => (n.classList.contains('fold') ? 'fold:' + [...n.querySelectorAll('.fold-body > .row:not(.scope-hidden)')].map((r) => r.dataset.id).join('+') : n.dataset.id)));
const F = (...rows) => 'fold:' + rows.map((e) => e.id).join('+');
// Whether an element lies inside the chat's own box on screen.
const inChat = (loc) => loc.evaluate((el) => {
  const r = el.getBoundingClientRect(), s = A.pm.scroller().getBoundingClientRect();
  return r.height > 0 && r.top >= s.top - 1 && r.bottom <= s.bottom + 1;
});
const fromBottom = (pg) => pg.evaluate(() => { const s = A.pm.scroller(); return s.scrollHeight - s.clientHeight - s.scrollTop; });
const latest = (pg) => pg.locator('.jump-latest');
// Rows whose real content (card, bubble or step detail) is on show.
const contentShown = (pg, e) => rowOf(pg, e).locator('.event-card, .bubble, .tool-detail').first().isVisible();
// Waits until this row is drawn, then for a smooth follow to have ended.
const arrived = async (pg, e) => { await rowOf(pg, e).waitFor({ state: 'attached' }); await sleep(700); };

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  h = await start();
  mock = h.mock;
});
after(async () => {
  if (h) await h.close();
});

// ---- one line ---------------------------------------------------------------------------------------
test('a mixed run between two real messages is one closed line, with its counts, names, time and marks', async () => {
  const routine = [
    step('read_agent', { agent: 'lamp-fix' }), event('lamp-fix', 'finished its turn', 'The gate passed.\n' + 'More of it.\n'.repeat(8) + 'Last line of the report.'), row('event', DIGEST),
    event('roof-fix', 'failed', 'Out of memory.'), event('tide-tables', 'exited', 'The session ended.'), row('event', DOC_EDIT),
    row('event', '[Project report] garden (milestone): The dusk picture is in the gallery.'), row('event', '[Project report] garden (failure): The night picture did not render.'),
    step('list_agents'), quiet('**Read** it. Nothing to do.'),
  ];
  const [ask, answer] = [own('How is it going?'), reply('Two things went wrong. I am on both.')];
  chat([ask, ...routine, answer]);
  await withPage(async (pg) => {
    assert.deepEqual(await shape(pg), [ask.id, F(...routine), answer.id], 'one line between the two messages');
    const fold = folds(pg);
    assert.equal(await isOpen(fold), false, 'it is closed');
    assert.equal(await fold.locator('.fold-body').isVisible(), false, 'nothing of its rows shows');
    assert.equal(await textOf(fold.locator('.fold-text')), '5 agent updates, 1 doc edit, 2 project updates, 2 steps, 1 quiet reply');
    assert.match(await textOf(fold.locator('.fold-names')), /lamp-fix, moss-shader, kiln-export,? \+4$/, 'the first three names, then how many more');
    const time = await timeOf(pg, routine[9]);
    assert.equal(await textOf(fold.locator('.fold-time')), time, 'the time of its last row');
    assert.equal(await markCount(fold, 'failed'), 3, 'the failed agent, the exited one and the failed project');
    assert.equal(await markCount(fold, 'unread'), 0, 'routine rows are never unread');
    assert.equal(await markCount(fold, 'waiting'), 0, 'nobody waits');
    for (const attr of ['title', 'aria-label']) {
      const words = flat(await sumOf(fold).getAttribute(attr));
      assert.ok(words.startsWith('5 agent updates, 1 doc edit, 2 project updates, 2 steps, 1 quiet reply · lamp-fix, moss-shader, kiln-export'), `${attr}: ${words}`);
      assert.ok(words.endsWith(`· ${time} · 3 failed or exited`), `${attr}: ${words}`);
    }
    const line = await sumOf(fold).boundingBox();
    assert.ok(line.height <= 30, `the line is slim (${line.height} px)`);
    await shot(pg, 'folds-closed.png');

    // Open: one line for each row, each closed; one of them opens to its whole text, by itself.
    await sumOf(fold).click();
    assert.equal(await isOpen(fold), true);
    for (const e of routine) {
      assert.equal(await lineOf(pg, e).isVisible(), true, 'a line for ' + e.text.slice(0, 30));
      assert.equal(await itemOpen(pg, e), false);
      assert.equal(await contentShown(pg, e), false, 'only the line of ' + e.text.slice(0, 30));
      assert.ok((await lineOf(pg, e).boundingBox()).height <= 40, 'a single line');
    }
    assert.match(await textOf(lineOf(pg, routine[1])), /lamp-fix finished its turn · The gate passed\./);
    assert.match(await textOf(lineOf(pg, routine[2])), /2 routine updates: moss-shader, kiln-export/);
    assert.match(await textOf(lineOf(pg, routine[0])), /read_agent lamp-fix/);
    assert.match(await textOf(lineOf(pg, routine[9])), /Read it\. Nothing to do\./, 'without the stars');
    await lineOf(pg, routine[1]).click();
    const cut = await rowOf(pg, routine[1]).locator('.event-body').evaluate((el) => ({ last: el.textContent.trim().endsWith('Last line of the report.'), hidden: el.scrollHeight - el.clientHeight }));
    assert.equal(cut.last, true);
    assert.ok(cut.hidden <= 1, `the whole text shows with no second click (${cut.hidden} px are cut)`);
    assert.equal(await contentShown(pg, routine[3]), false, 'the others stay closed');
    await lineOf(pg, routine[0]).click();
    assert.match(await rowOf(pg, routine[0]).locator('pre.tool-detail').innerText(), /"agent": "lamp-fix"/);
    await shot(pg, 'folds-open.png');
    await lineOf(pg, routine[1]).click();
    assert.equal(await contentShown(pg, routine[1]), false, 'a second click closes the item');
    await sumOf(fold).click();
    assert.equal(await fold.locator('.fold-body').isVisible(), false, 'and the line closes');
  });
});

test('one routine row alone is a line too, and names and texts are never read as HTML', async () => {
  const evil = row('event', '[Anvil event] Agent "<b id=evil>x</b> (old)" (a-f0000f, project garden, headed) finished its turn.\n<img src=x id=evil2>');
  const rows = chat([own('Go'), evil, reply('Done.'), step('list_agents'), reply('Listed.')]);
  await withPage(async (pg) => {
    assert.deepEqual(await shape(pg), [rows[0].id, F(evil), rows[2].id, F(rows[3]), rows[4].id]);
    assert.equal(await textOf(folds(pg).nth(0).locator('.fold-text')), '1 agent update');
    assert.equal(await textOf(folds(pg).nth(0).locator('.fold-names')), '<b id=evil>x</b> (old)');
    assert.equal(await textOf(folds(pg).nth(1).locator('.fold-text')), '1 step');
    assert.equal(await textOf(folds(pg).nth(1).locator('.fold-names')), 'list_agents', 'with no agent the tool is named');
    await sumOf(folds(pg).nth(0)).click();
    await lineOf(pg, evil).click();
    assert.equal(await pg.locator('#evil, #evil2').count(), 0);
  });
});

test('while the PM works, the line names the newest step; it goes back to the names when the PM is idle', async () => {
  const rows = chat([own('Go'), event('lamp-fix'), step('read_agent', { agent: 'lamp-fix' })]);
  await withPage(async (pg) => {
    const names = folds(pg).locator('.fold-names');
    assert.equal(await textOf(names), 'lamp-fix');
    mock.pmStatus({ status: 'thinking' });
    await until(async () => (await textOf(names)) === '… read_agent', 'the running step');
    const next = mock.rawEntry('tool', 'list_agents', { tool: { name: 'mcp__anvil__list_agents', input: {} } });
    await until(async () => (await textOf(names)) === '… list_agents', 'the next step');
    assert.deepEqual(await shape(pg), [rows[0].id, F(rows[1], rows[2], next)]);
    mock.pmStatus({ status: 'idle' });
    await until(async () => (await textOf(names)) === 'lamp-fix', 'the names are back');
  });
});

// ---- what stays outside ----------------------------------------------------------------------------
test('real replies, the owner\'s messages, pictures, files, copy cards, pinned and flagged replies are never folded', async () => {
  const put = (e, extra) => Object.assign(e, extra);
  const picture = put(mock.pmShowImage('Here is the roof.'), { quiet: true });
  const file = put(mock.pmShareFile({ name: 'roof.txt', type: 'text/plain', data: 'tiles', caption: '' }), { quiet: true });
  const copy = quiet('', { secretCopy: { id: 'copy-1', label: 'Demo key', fingerprint: 'ab12' } });
  const [pin, flag, plain] = [quiet('Pinned and quiet.'), quiet('Flagged and quiet.'), quiet('Only quiet.')];
  const [ask, answer, sys] = [own('Show me the roof'), reply('The roof is done.'), row('system', 'New conversation.')];
  const s = () => step('read_agent', { agent: 'roof-fix' });
  const steps = Array.from({ length: 8 }, s);
  chat([ask, steps[0], picture, steps[1], file, steps[2], copy, steps[3], pin, steps[4], flag, steps[5], plain, answer, steps[6], sys, steps[7]], { flagged: [flag], pinned: [pin] });
  await withPage(async (pg) => {
    assert.deepEqual(await shape(pg), [ask.id, F(steps[0]), picture.id, F(steps[1]), file.id, F(steps[2]), copy.id, F(steps[3]), pin.id, F(steps[4]), flag.id, F(steps[5], plain), answer.id, F(steps[6]), sys.id, F(steps[7])]);
    for (const [e, sel] of [[ask, '.bubble'], [picture, '.bubble-pic'], [file, '.file-chip'], [copy, '.copy-card'], [pin, '.bubble'], [flag, '.bubble'], [answer, '.bubble'], [sys, '.system-line']]) {
      assert.equal(await rowOf(pg, e).locator(sel).first().isVisible(), true, `${sel} of "${e.text}" shows`);
      assert.equal(await lineOf(pg, e).isVisible(), false, `"${e.text}" has no fold line`);
    }
    assert.equal(await contentShown(pg, plain), false, 'the plain quiet reply is folded');
    assert.match(await textOf(rowOf(pg, flag).locator('.unread-mark')), /Needs you: Look at this one/);
  });
});

test('a quiet reply pinned or flagged after it was folded comes out, and stays out until the chat is drawn again', async () => {
  const e = [own('Go'), event('lamp-fix'), quiet('First quiet.'), event('roof-fix'), quiet('Second quiet.'), event('moss-shader')];
  chat(e);
  await withPage(async (pg) => {
    assert.deepEqual(await shape(pg), [e[0].id, F(...e.slice(1))]);
    await sumOf(folds(pg)).click();
    // Pinned from another device: the line splits in two around the reply, and both parts stay open.
    await api('POST', '/api/pm/pins', { id: e[2].id });
    await until(async () => (await folds(pg).count()) === 2, 'the line splits');
    assert.deepEqual(await shape(pg), [e[0].id, F(e[1]), e[2].id, F(e[3], e[4], e[5])]);
    assert.equal(await contentShown(pg, e[2]), true, 'the pinned reply shows in full');
    assert.equal(await lineOf(pg, e[2]).isVisible(), false);
    assert.deepEqual([await isOpen(folds(pg).nth(0)), await isOpen(folds(pg).nth(1))], [true, true]);
    // Flagged by the PM in its turn (its last reply).
    mock.pmStatus({ status: 'thinking' });
    await api('POST', '/api/pm/attention', { summary: 'Pick a colour' });
    mock.pmStatus({ status: 'idle' });
    await until(async () => (await folds(pg).count()) === 3, 'the line splits again');
    assert.deepEqual(await shape(pg), [e[0].id, F(e[1]), e[2].id, F(e[3]), e[4].id, F(e[5])]);
    assert.match(await textOf(rowOf(pg, e[4]).locator('.unread-mark')), /Needs you: Pick a colour/);
    assert.equal(await contentShown(pg, e[4]), true);
    // Ticked and unpinned: neither goes away under the pointer.
    await rowOf(pg, e[4]).locator('.unread-tick').click();
    await until(() => !unreadIds().includes(e[4].id), 'the tick marks it read');
    await rowOf(pg, e[2]).locator('.pin-btn').click();
    await until(() => mock.state.pins.items.length === 0, 'the pin is off');
    await sleep(300);
    assert.deepEqual(await shape(pg), [e[0].id, F(e[1]), e[2].id, F(e[3]), e[4].id, F(e[5])]);
    await pg.reload({ waitUntil: 'load' });
    await until(async () => (await folds(pg).count()) === 1, 'after a reload all is one line');
    assert.deepEqual(await shape(pg), [e[0].id, F(...e.slice(1))]);
  });
});

// ---- the waiting mark --------------------------------------------------------------------------------
test('a permission request is marked on the closed line while the agent waits, and the mark goes when it goes on', async () => {
  const need = (name) => event(name, 'needs permission', 'Claude needs your permission to use Bash');
  const e = [own('Go'), need('roof-fix'), need('lamp-fix'), reply('Both asked.'), step('read_agent', { agent: 'roof-fix' }), need('roof-fix')];
  chat(e, { waiting: ['roof-fix'] });
  await withPage(async (pg) => {
    const [first, last] = [folds(pg).nth(0), folds(pg).nth(1)];
    assert.equal(await markCount(last, 'waiting'), 1, 'the newest request of the waiting agent');
    assert.equal(await markCount(first, 'waiting'), 0, 'its older request and the agent that went on are not marked');
    assert.match(flat(await sumOf(last).getAttribute('aria-label')), /· 1 waiting for permission$/);
    mock.update('roof-fix', { status: 'working', attention: '' });
    await until(async () => (await markCount(last, 'waiting')) === 0, 'the mark goes');
    assert.doesNotMatch(await sumOf(last).getAttribute('aria-label'), /waiting/);
    // A new request that comes in while the page is open.
    mock.update('lamp-fix', { status: 'attention', attention: 'Claude needs your permission to use Edit' });
    mock.rawEntry('event', eventText('lamp-fix', 'needs permission', 'Claude needs your permission to use Edit'));
    await until(async () => (await markCount(last, 'waiting')) === 1, 'the new request is marked');
    assert.equal(await markCount(first, 'waiting'), 0);
    assert.equal(await isOpen(last), false, 'on the closed line');
  });
});

// ---- the keyboard ------------------------------------------------------------------------------------
test('Tab, Enter and Space open and close the line and its items', async () => {
  const e = chat([own('Go'), event('lamp-fix', 'finished its turn', 'The gate passed.'), step('list_agents'), reply('Done.')]);
  await withPage(async (pg) => {
    const focused = (loc) => loc.evaluate((el) => el === document.activeElement);
    const fold = folds(pg);
    await rowOf(pg, e[0]).locator('.pin-btn').focus();
    await pg.keyboard.press('Tab');
    assert.equal(await focused(sumOf(fold)), true, 'Tab reaches the line');
    assert.equal(await pg.evaluate(() => document.getElementById(document.activeElement.getAttribute('aria-controls')).classList.contains('fold-body')), true, 'it names what it opens');
    await pg.keyboard.press('Enter');
    assert.equal(await isOpen(fold), true, 'Enter opens it');
    assert.equal(await focused(sumOf(fold)), true, 'and keeps the focus');
    await pg.keyboard.press('Tab');
    assert.equal(await focused(lineOf(pg, e[1])), true, 'Tab goes to the first item');
    await pg.keyboard.press('Space');
    assert.equal(await itemOpen(pg, e[1]), true, 'Space opens the item');
    assert.equal(await contentShown(pg, e[1]), true);
    await pg.keyboard.press('Tab');
    assert.equal(await focused(lineOf(pg, e[2])), true, 'then the second');
    await pg.keyboard.press('Enter');
    assert.equal(await itemOpen(pg, e[2]), true);
    await pg.keyboard.press('Enter');
    assert.equal(await itemOpen(pg, e[2]), false);
    await pg.keyboard.press('Shift+Tab');
    await pg.keyboard.press('Shift+Tab');
    await pg.keyboard.press('Space');
    assert.equal(await isOpen(fold), false, 'Space closes the line');
    // A closed line's items are not in the Tab order.
    await pg.keyboard.press('Tab');
    assert.equal(await pg.evaluate(() => !!document.activeElement.closest('.fold')), false);
  });
});

// ---- open while rows arrive ---------------------------------------------------------------------------
// New rows of every sort come in while a line and an item in it are open: they stay open, and the line stays where it was.
async function rowsArrive(pg, fold, item, joins) {
  const before = await topOf(sumOf(fold));
  const still = async (what) => {
    assert.ok(Math.abs((await topOf(sumOf(fold))) - before) <= 1, `${what}: the line moved by ${(await topOf(sumOf(fold))) - before} px`);
    assert.equal(await isOpen(fold), true, what + ': the line is open');
    assert.equal(await itemOpen(pg, item), true, what + ': the item is open');
  };
  mock.pmStatus({ status: 'thinking' });
  await sleep(500);
  await still('the PM starts');
  const a = mock.rawEntry('tool', 'list_agents', { tool: { name: 'mcp__anvil__list_agents', input: {} } });
  const b = mock.rawEntry('event', eventText('moss-shader', 'finished its turn', 'The dusk picture is ready.\n'.repeat(6)));
  const c = mock.pmEntry('Read it.', { quiet: true });
  await arrived(pg, c);
  await still('routine rows');
  if (joins) {
    const ids = await fold.locator('.fold-body > .row').evaluateAll((rs) => rs.map((r) => r.dataset.id));
    assert.deepEqual(ids.slice(-3), [a.id, b.id, c.id], 'the new rows are at the bottom of the open line');
  }
  const real = mock.pmEntry('A real answer.\n\n' + 'It has some length to it. '.repeat(20));
  await arrived(pg, real);
  await still('a real reply');
  mock.pmStatus({ status: 'idle' });
  await sleep(500);
  await still('the PM is idle');
  const later = mock.rawEntry('event', eventText('kiln-export', 'finished its turn', 'Exported.'));
  await arrived(pg, later);
  await still('a routine row after the reply');
  assert.deepEqual((await shape(pg)).slice(-2), [real.id, F(later)], 'it starts a new line');
  assert.equal(await isOpen(foldOf(pg, later)), false, 'which is closed');
}

test('at the bottom of a long chat: opening the newest line and an item does not move it, and rows that arrive leave it open and still', async () => {
  const rows = [...rounds(30), own('And now?'), step('read_agent', { agent: 'roof-fix' }), event('roof-fix', 'finished its turn', 'Line one.\n' + 'More of the report.\n'.repeat(8)), quiet('Noted.')];
  chat(rows);
  await withPage(async (pg) => {
    const item = rows.at(-2);
    const fold = foldOf(pg, item);
    await until(async () => (await fromBottom(pg)) <= 1, 'the chat starts at the bottom');
    const at = await topOf(sumOf(fold));
    await sumOf(fold).click();
    await sleep(500);
    assert.ok(Math.abs((await topOf(sumOf(fold))) - at) <= 1, `opening moved the line by ${(await topOf(sumOf(fold))) - at} px`);
    // The item may be below the edge: it is brought in view first, as the owner would scroll to it.
    await lineOf(pg, item).scrollIntoViewIfNeeded();
    const itemAt = await topOf(lineOf(pg, item));
    await lineOf(pg, item).click();
    await sleep(500);
    assert.ok(Math.abs((await topOf(lineOf(pg, item))) - itemAt) <= 1, `opening the item moved it by ${(await topOf(lineOf(pg, item))) - itemAt} px`);
    await rowsArrive(pg, fold, item, true);
    await shot(pg, 'folds-arrive.png');
    assert.equal(await latest(pg).isVisible(), true, 'the Latest button offers the way down');
    await latest(pg).click();
    await until(async () => (await fromBottom(pg)) <= 1, 'and goes there');
    assert.equal(await latest(pg).isVisible(), false);
  });
});

test('scrolled up in a long chat: a line opened there stays open and still while rows arrive', async () => {
  const rows = chat(rounds(40));
  await withPage(async (pg) => {
    const item = rows[20 * 5 + 2];
    const fold = foldOf(pg, item);
    await sumOf(fold).evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await sleep(300);
    const at = await topOf(sumOf(fold));
    await sumOf(fold).click();
    await lineOf(pg, item).click();
    await sleep(300);
    assert.ok(Math.abs((await topOf(sumOf(fold))) - at) <= 1, 'opening moved the line');
    await rowsArrive(pg, fold, item, false);
  });
});

test('a new row joins the open line at its bottom while the owner reads the line above it', async () => {
  const rows = [own('Go'), event('lamp-fix'), step('list_agents')];
  chat(rows);
  await withPage(async (pg) => {
    // A short chat: everything fits, so the new rows are in view.
    await sumOf(folds(pg)).click();
    await lineOf(pg, rows[1]).focus();
    const next = mock.rawEntry('event', eventText('roof-fix', 'failed', 'Out of memory.'));
    await arrived(pg, next);
    assert.deepEqual(await shape(pg), [rows[0].id, F(rows[1], rows[2], next)]);
    assert.equal(await lineOf(pg, next).isVisible(), true);
    assert.equal(await itemOpen(pg, next), false, 'the new item is closed');
    assert.equal(await lineOf(pg, rows[1]).evaluate((el) => el === document.activeElement), true, 'the focus stays');
    assert.equal(await textOf(folds(pg).locator('.fold-text')), '2 agent updates, 1 step');
    assert.equal(await markCount(folds(pg), 'failed'), 1);
    assert.equal(await latest(pg).isVisible(), false, 'all of the chat is on screen');
  });
});

test('the Latest button: folded routine rows do not count, a failure and a reply do; at the bottom the chat still follows', async () => {
  chat(rounds(30));
  await withPage(async (pg) => {
    const count = pg.locator('.jump-latest .jump-count');
    await until(async () => (await fromBottom(pg)) <= 1, 'the chat starts at the bottom');
    // Closed lines only: the chat follows new rows, as it does today.
    await arrived(pg, mock.rawEntry('event', eventText('lamp-fix', 'finished its turn', 'Fine.')));
    await arrived(pg, mock.pmEntry('A reply to follow. '.repeat(30)));
    assert.ok((await fromBottom(pg)) <= 1, 'the chat followed');
    assert.equal(await latest(pg).isVisible(), false);
    // Scrolled up by the wheel.
    await pg.mouse.move(640, 400);
    await pg.mouse.wheel(0, -1500);
    await until(() => latest(pg).isVisible(), 'the Latest button');
    mock.rawEntry('tool', 'list_agents', { tool: { name: 'mcp__anvil__list_agents', input: {} } });
    mock.rawEntry('event', eventText('lamp-fix', 'finished its turn', 'Fine again.'));
    await arrived(pg, mock.pmEntry('Seen.', { quiet: true }));
    assert.equal(await count.isVisible(), false, 'routine rows are not counted');
    await arrived(pg, mock.rawEntry('event', eventText('roof-fix', 'failed', 'Out of memory.')));
    assert.equal(await textOf(count), '1', 'a failure is');
    await arrived(pg, mock.pmEntry('A real one.'));
    assert.equal(await textOf(count), '2', 'and a reply');
  });
});

test('after opening a line: scrolling down to the bottom, or closing it there, follows new rows again', async () => {
  const rows = chat([...rounds(30), event('roof-fix', 'finished its turn', 'More of the report.\n'.repeat(40))]);
  await withPage(async (pg) => {
    const fold = foldOf(pg, rows.at(-1));
    const item = lineOf(pg, rows.at(-1));
    await until(async () => (await fromBottom(pg)) <= 1, 'the chat starts at the bottom');
    await sumOf(fold).click();
    await item.click();
    await pg.mouse.move(640, 400);
    await pg.mouse.wheel(0, 5000);
    await until(async () => (await fromBottom(pg)) <= 1, 'the wheel reaches the bottom');
    await until(async () => !(await latest(pg).isVisible()), 'no Latest button at the bottom');
    await arrived(pg, mock.pmEntry('Follow me. '.repeat(40)));
    assert.ok((await fromBottom(pg)) <= 1, 'the chat follows again');
    // Closing the last open thing while the chat is at its bottom.
    const live = mock.rawEntry('event', eventText('lamp-fix', 'finished its turn', 'Fine.'));
    await arrived(pg, live);
    const newest = foldOf(pg, live);
    await sumOf(newest).click();
    await sleep(200);
    await sumOf(newest).click();
    await sumOf(fold).evaluate((el) => el.click());
    await sleep(300);
    assert.equal(await latest(pg).isVisible(), (await fromBottom(pg)) > 80, 'the button shows only when there is something below');
    await pg.evaluate(() => { const s = A.pm.scroller(); s.scrollTop = s.scrollHeight; });
    await sleep(200);
    await arrived(pg, mock.pmEntry('And again. '.repeat(40)));
    assert.ok((await fromBottom(pg)) <= 1, 'and follows after it is closed');
  });
});

test('the owner\'s own message goes to the bottom even while a line is open', async () => {
  const rows = chat(rounds(30));
  await withPage(async (pg) => {
    const fold = foldOf(pg, rows[50 + 2]);
    await sumOf(fold).evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await sumOf(fold).click();
    await pg.locator('#pm-input').fill('Stop there, please.');
    await pg.locator('#pm-send').click();
    await pg.locator('.bubble.owner', { hasText: 'Stop there, please.' }).waitFor();
    await until(async () => (await fromBottom(pg)) <= 1, 'the chat goes to the bottom');
    await until(() => pg.locator('.bubble.pm', { hasText: 'echo: Stop there, please.' }).isVisible(), 'the answer shows');
    await sleep(700);
    assert.ok((await fromBottom(pg)) <= 1, 'and it stays there for the answer');
    assert.equal(await isOpen(fold), true, 'the line above is still open');
  });
});

// ---- unread --------------------------------------------------------------------------------------------
for (const [name, size] of [['desktop', DESK], ['phone', PHONE]]) {
  test(`${name}: routine rows never count as unread, on the line, the pill or the tab; what needs the owner does`, async () => {
    chat([own('Go'), event('lamp-fix'), step('read_agent'), quiet('Noted.'), reply('Done.')]);
    await withPage(async (pg) => {
      const counted = async () => [await pg.locator('#unread-pill').isVisible(), await pg.locator('.unread-tab-dot:not(.hidden)').count()];
      // Quiet replies that arrive live, folded into a line.
      await arrived(pg, mock.pmEntry('Came in quiet.', { quiet: true }));
      assert.deepEqual(unreadIds(), []);
      assert.deepEqual(await counted(), [false, 0], 'no pill and no dot');
      assert.equal(await pg.locator('.fold-tick, .fold-mark.unread').count(), 0);
      await shot(pg, `folds-quiet-${name}.png`);
      // A quiet question stands outside the line; on screen, it is read by itself. A flag stays until it is ticked.
      const ask = mock.pmEntry('Both pass. Merge it?', { quiet: true });
      await rowOf(pg, ask).locator('.bubble').waitFor({ state: 'visible' });
      await until(() => !unreadIds().includes(ask.id), 'seen, it is read');
      await arrived(pg, mock.pmEntry('Pick a colour.', { quiet: true }));
      await api('POST', '/api/pm/attention', { summary: 'Pick a colour' });
      await until(async () => (await textOf(pg.locator('#unread-count'))) === '1', 'the flag counts');
      await until(async () => (await pg.locator('.row.attention .unread-mark').count()) === 1, 'and shows on its row');
      assert.equal((await counted())[0], true);
      assert.equal(await pg.locator('.fold-tick, .fold-mark.unread').count(), 0, 'still nothing on any line');
      await shot(pg, `folds-needs-you-${name}.png`);
      await pg.locator('.row.attention .unread-tick').click();
      await until(async () => !(await counted())[0], 'ticked, the pill goes');
    }, size);
  });
}

test('the unread list opens the line and the item of a folded reply and brings it in view', async () => {
  // Only a list kept by an older server can still name a folded reply; the jump must work then too.
  const rows = rounds(40);
  const target = rows[10 * 5 + 3];
  chat(rows, { unread: [target] });
  await withPage(async (pg) => {
    const fold = foldOf(pg, target);
    assert.equal(await markCount(fold, 'unread'), 0);
    await pg.locator('#unread-pill').click();
    await pg.locator(`#unread-menu .unread-row[data-id="${target.id}"]`).click();
    await until(async () => (await isOpen(fold)) && (await itemOpen(pg, target)), 'the line and the item open');
    const bubble = rowOf(pg, target).locator('.bubble');
    await until(() => inChat(bubble), 'the reply is in view');
    await until(() => !unreadIds().includes(target.id), 'it is marked read there');
    assert.equal(await inChat(bubble), true, 'the chat did not move away');
  });
});

// ---- a reload, and older rows ---------------------------------------------------------------------------
test('after a reload the old rows fold the same and every line is closed', async () => {
  const rows = rounds(12);
  chat(rows);
  await withPage(async (pg) => {
    const was = await shape(pg);
    const live = mock.pmEntry('One more, live.', { quiet: true });
    await arrived(pg, live);
    assert.deepEqual(await shape(pg), [...was, F(live)]);
    await sumOf(foldOf(pg, rows[2])).evaluate((el) => el.click());
    await lineOf(pg, rows[2]).evaluate((el) => el.click());
    assert.equal(await isOpen(foldOf(pg, rows[2])), true);
    await pg.reload({ waitUntil: 'load' });
    await until(async () => (await folds(pg).count()) === 13, 'the lines are drawn again');
    assert.deepEqual(await shape(pg), [...was, F(live)], 'a live row and an old one fold the same');
    assert.equal(await pg.locator('.fold-sum[aria-expanded="true"], .fold-line[aria-expanded="true"]').count(), 0, 'all are closed');
    assert.equal(await pg.locator('.fold-tick, .fold-mark.unread').count(), 0, 'no line says unread');
  });
});

test('Show earlier messages keeps an open line open, and the place on screen', async () => {
  // 340 rows: the 300 the page gets start inside a run, so the first line grows when the older rows join it.
  const rows = [...rounds(7), own('Before'), step('list_agents'), step('list_agents'), step('list_agents'), step('list_agents'), step('read_agent'), event('roof-fix', 'finished its turn', 'The ridge is closed.'), quiet('Seen.'), reply('After it.'), ...rounds(60).slice(0, 296)];
  chat(rows);
  mock.offerEarlier(true);
  const cut = rows.slice(-300);
  assert.equal(cut[0].role, 'tool', 'the page starts inside a run');
  await withPage(async (pg) => {
    const item = rows[35 + 6];
    const after = rows[35 + 8];
    const other = rows[44 + 2];
    await pg.evaluate(() => { A.pm.scroller().scrollTop = 0; });
    await sumOf(foldOf(pg, item)).click();
    await lineOf(pg, item).click();
    await sumOf(foldOf(pg, other)).click();
    const small = await foldOf(pg, item).locator('.fold-body > .row').count();
    const at = await topOf(rowOf(pg, after));
    await pg.locator('.earlier-btn').click();
    await rowOf(pg, rows[0]).waitFor({ state: 'attached' });
    await sleep(300);
    assert.ok((await foldOf(pg, item).locator('.fold-body > .row').count()) > small, 'the older steps joined the line');
    assert.equal(await isOpen(foldOf(pg, item)), true, 'it is still open');
    assert.equal(await itemOpen(pg, item), true, 'and its item');
    assert.equal(await isOpen(foldOf(pg, other)), true, 'and the other line');
    assert.ok(Math.abs((await topOf(rowOf(pg, after))) - at) <= 2, `the chat moved by ${(await topOf(rowOf(pg, after))) - at} px`);
    assert.equal(await isOpen(foldOf(pg, rows[2])), false, 'the older lines are closed');
  });
});

// ---- a doc's chat --------------------------------------------------------------------------------------
async function openDoc(pg, id) {
  await pg.locator('#btn-menu').click();
  await pg.locator(`#doc-list .doc-card[data-doc="${id}"]`).click();
  await pg.locator('.doc-chat .transcript').waitFor({ state: 'visible' });
}
test('a doc\'s chat folds its own rows only, as one line across the hidden rows of others; Show all chat and back', async () => {
  const [a, b] = [await newDoc('Harbor notes'), await newDoc('Kiln notes')];
  const A1 = { docId: a };
  const B = { docId: b };
  const e = [
    own('For the harbor', A1), event('tide-tables', 'finished its turn', 'Tables read.', A1), own('For the kiln', B), event('kiln-export', 'failed', 'No memory.', B), reply('The kiln stopped.', B),
    step('read_agent', { agent: 'tide-tables' }, A1), quiet('Read the tables.', A1), reply('The tables are in.', A1), event('kiln-export', 'finished its turn', 'Done.', B), quiet('Kiln is done.', B),
  ];
  chat(e);
  await withPage(async (pg) => {
    const all = [e[0].id, F(e[1]), e[2].id, F(e[3]), e[4].id, F(e[5], e[6]), e[7].id, F(e[8], e[9])];
    assert.deepEqual(await shape(pg), all, 'the PM tab shows every row');
    await openDoc(pg, a);
    const mine = [e[0].id, F(e[1], e[5], e[6]), e[7].id];
    await until(async () => JSON.stringify(await shape(pg)) === JSON.stringify(mine), 'the doc has one line');
    const fold = folds(pg).first();
    assert.equal(await textOf(fold.locator('.fold-text')), '1 agent update, 1 step, 1 quiet reply');
    assert.equal(await textOf(fold.locator('.fold-names')), 'tide-tables');
    assert.equal(await textOf(fold.locator('.fold-time')), await timeOf(pg, e[6]));
    assert.equal(await markCount(fold, 'failed'), 0, 'only the doc\'s own marks');
    // Rows that arrive: another doc's changes nothing here, this doc's starts a line.
    const theirs = mock.rawEntry('event', eventText('kiln-export', 'finished its turn', 'Again.'), B);
    const ours = mock.rawEntry('event', eventText('tide-tables', 'finished its turn', 'Again.'), A1);
    await arrived(pg, ours);
    assert.deepEqual(await shape(pg), [...mine, F(ours)]);
    await sumOf(fold).click();
    await lineOf(pg, e[5]).click();
    await shot(pg, 'folds-doc.png');
    // Every row: the line is in two parts, both still open.
    await pg.locator('button.doc-chat-all').click();
    const every = [...all.slice(0, -1), F(e[8], e[9], theirs, ours)];
    await until(async () => JSON.stringify(await shape(pg)) === JSON.stringify(every), 'Show all chat shows every row');
    assert.deepEqual([await isOpen(foldOf(pg, e[1])), await isOpen(foldOf(pg, e[5])), await isOpen(foldOf(pg, e[3]))], [true, true, false]);
    assert.equal(await itemOpen(pg, e[5]), true);
    await pg.locator('button.doc-chat-all').click();
    await until(async () => JSON.stringify(await shape(pg)) === JSON.stringify([...mine, F(ours)]), 'and back');
    assert.equal(await isOpen(folds(pg).first()), true);
    await pg.locator('#tab-pm').click();
    await until(async () => JSON.stringify(await shape(pg)) === JSON.stringify(every), 'the PM tab shows every row again');
  });
});

// ---- widths and themes ------------------------------------------------------------------------------------
// The busiest line there is: every sort of row, long names, and both marks.
function busy(extra) {
  const e = [
    own('Go', extra), event('lamp-fix', 'finished its turn', 'A path with no break: /opt/desk-lamp/' + 'very-long-folder-name/'.repeat(8) + 'report.txt', extra), row('event', DIGEST, extra),
    event('roof-fix', 'needs permission', 'Claude needs your permission to use Bash', extra), event('tide-tables', 'exited', 'The session ended.', extra), row('event', DOC_EDIT, extra),
    row('event', '[Project report] garden (milestone): In the gallery.', extra), step('read_agent', { agent: 'lamp-fix', note: 'x'.repeat(200) }, extra), quiet('Read ' + 'it'.repeat(80), extra), reply('Done.', extra),
    step('list_agents', {}, extra),
  ];
  chat(e, { waiting: ['roof-fix'] });
  return e;
}
// Nothing scrolls sideways, and each closed or open line is one row, as tall as a line of one word, at every width: when there is no
// room the names give way first, then the counts end in an ellipsis; the time and the marks are whole and uncovered.
async function fits(pg, what) {
  const r = await pg.evaluate(() => {
    const s = A.pm.scroller();
    const box = s.getBoundingClientRect();
    const out = [];
    for (const el of document.querySelectorAll('.fold:not(.scope-hidden) :is(.fold-sum, .fold-text, .fold-time, .fold-mark, .fold-line, .event-card, .tool-detail, .bubble)')) {
      const b = el.getBoundingClientRect();
      if (!b.width || !b.height) continue;
      if (b.left < box.left - 0.5 || b.right > Math.min(box.right, innerWidth) + 0.5) out.push(`${el.className} at ${b.left}..${b.right}`);
      if (el.matches('.fold-time, .fold-mark') && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflow !== 'visible') out.push(`${el.className} is cut`);
    }
    for (const head of document.querySelectorAll('.fold:not(.scope-hidden) .fold-head')) {
      const sum = head.querySelector('.fold-sum');
      const line = sum.title;
      const one = sum.cloneNode(true);
      one.querySelectorAll('.fold-names, .fold-time, .fold-mark').forEach((el) => el.remove());
      one.querySelector('.fold-text').textContent = 'step';
      head.append(one);
      const tall = one.getBoundingClientRect().height;
      one.remove();
      if (Math.abs(sum.getBoundingClientRect().height - tall) > 0.5) out.push(`${sum.getBoundingClientRect().height} px tall, one word is ${tall}: ${line}`);
      if (sum.scrollWidth > sum.clientWidth + 1) out.push(`overflows its box by ${sum.scrollWidth - sum.clientWidth}: ${line}`);
      // Cut words need a full line: what is left beside the line is no room.
      const [text, names] = ['.fold-text', '.fold-names'].map((q) => head.querySelector(q));
      const cut = (el) => el.getBoundingClientRect().width > 0 && el.scrollWidth > el.clientWidth + 1;
      const room = head.getBoundingClientRect().right - sum.getBoundingClientRect().right;
      if ((cut(text) || cut(names)) && room > 2) out.push(`cut with ${room} px of room: ${line}`);
      if (cut(text) && names.getBoundingClientRect().width > 1) out.push(`the counts are cut beside the names: ${line}`);
      // The marks may not sit on the words beside them.
      const bits = [...head.querySelectorAll('.fold-text, .fold-names, .fold-time, .fold-mark')].map((el) => [el.className, el.getBoundingClientRect()]).filter(([, b]) => b.width);
      bits.forEach(([n, x], i) => bits.slice(i + 1).forEach(([m, y]) => {
        if (x.left < y.right - 1 && y.left < x.right - 1 && x.top < y.bottom - 1 && y.top < x.bottom - 1) out.push(`${n} covers ${m}`);
      }));
    }
    return { out, page: document.documentElement.scrollWidth - innerWidth, chat: s.scrollWidth - s.clientWidth };
  });
  assert.deepEqual(r, { out: [], page: 0, chat: 0 }, what);
}
async function busyFits(pg, e, name) {
  const fold = foldOf(pg, e[1]);
  assert.deepEqual([await markCount(fold, 'failed'), await markCount(fold, 'waiting'), await markCount(fold, 'unread')], [1, 1, 0]);
  await fits(pg, name + ', closed');
  await shot(pg, `folds-${name}.png`);
  await sumOf(fold).evaluate((el) => el.click());
  for (const x of [e[1], e[7], e[8]]) await lineOf(pg, x).evaluate((el) => el.click());
  await fits(pg, name + ', open');
  await sumOf(fold).evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await shot(pg, `folds-${name}-open.png`);
}

// Lines with none, one and both of the marks, each with few words and with many. Returns [the rows, the marks of each line].
function manyLines(extra) {
  const steps = (n) => Array.from({ length: n }, () => step('list_agents', {}, extra));
  const failed = () => event('tide-tables', 'failed', 'No memory.', extra);
  const need = (name) => event(name, 'needs permission', 'Claude needs your permission to use Bash', extra);
  const long = () => [...['lamp-fix', 'moss-shader', 'kiln-export'].map((n) => event(n, 'finished its turn', 'Done.', extra)), row('event', DOC_EDIT, extra), row('event', '[Project report] garden (milestone): In the gallery.', extra), ...steps(12), quiet('Seen.', extra)];
  const lines = [
    [steps(1), []], [long(), []], [[failed()], ['failed']], [[need('lamp-fix')], ['waiting']],
    [[need('moss-shader'), failed()], ['failed', 'waiting']], [[...long(), need('roof-fix'), failed()], ['failed', 'waiting']],
  ];
  const rows = lines.flatMap(([run], i) => [...run, reply(`Answer ${i}.`, extra)]);
  chat(rows, { waiting: ['lamp-fix', 'moss-shader', 'roof-fix'] });
  return lines.map(([, marks]) => marks);
}
async function linesFit(pg, want, name) {
  assert.equal(await folds(pg).count(), want.length);
  const got = await folds(pg).evaluateAll((fs) => fs.map((f) => [...f.querySelectorAll('.fold-mark')].map((m) => m.classList[1])));
  assert.deepEqual(got, want, 'the marks of each line');
  await fits(pg, name);
  await shot(pg, `folds-lines-${name}.png`);
}
for (const [name, size] of [['desktop', DESK], ['phone', PHONE]]) {
  test(`${name} (${size.width}x${size.height}): every closed line is one row, with none to two marks`, async () => {
    const want = manyLines();
    await withPage((pg) => linesFit(pg, want, name), size);
  });
}
for (const width of [380, 300]) {
  test(`a doc's chat ${width} px wide: every closed line is one row, with none to two marks`, async () => {
    const doc = await newDoc(`Notes ${width}`);
    const want = manyLines({ docId: doc });
    await withPage(async (pg) => {
      await openDoc(pg, doc);
      await until(async () => Math.abs((await pg.locator('aside.doc-chat').boundingBox()).width - width) <= 2, `the column is ${width} px`);
      await linesFit(pg, want, 'doc' + width);
    }, DESK, { init: `try { localStorage.setItem('anvil.docChat.width', '${width}'); } catch { /* a sandboxed frame has no storage */ }` });
  });
}

test('phone (390x844): the busiest line fits with its marks inside the screen, closed and open', async () => {
  const e = busy();
  await withPage((pg) => busyFits(pg, e, 'phone'), PHONE);
});

test('the narrowest doc chat (300 px): the busiest line fits, closed and open', async () => {
  const doc = await newDoc('Narrow notes');
  const e = busy({ docId: doc });
  await withPage(async (pg) => {
    await openDoc(pg, doc);
    await until(async () => (await pg.locator('aside.doc-chat').boundingBox()).width <= 302, 'the column is at its narrowest');
    await busyFits(pg, e, 'narrow');
  }, DESK, { init: "try { localStorage.setItem('anvil.docChat.width', '300'); } catch { /* a sandboxed frame has no storage */ }" });
});

test('light and dark: the failed mark is the theme\'s red, the waiting mark its amber, and the line reads in both', async () => {
  const e = busy();
  await withPage(async (pg) => {
    const seen = [];
    for (const theme of ['light', 'dark']) {
      mock.setSettings({ ui: { theme } });
      await until(() => pg.evaluate((t) => document.documentElement.dataset.theme === t, theme), theme);
      await sleep(300);
      const c = await pg.evaluate((id) => {
        const fold = document.querySelector(`.row[data-id="${id}"]`).closest('.fold');
        const probe = (v) => { const p = document.createElement('i'); p.style.color = `var(${v})`; document.body.append(p); const got = getComputedStyle(p).color; p.remove(); return got; };
        const of = (sel) => getComputedStyle(fold.querySelector(sel)).color;
        return { red: probe('--red'), amber: probe('--amber'), failed: of('.fold-mark.failed'), waiting: of('.fold-mark.waiting'), text: of('.fold-text'), bg: getComputedStyle(document.body).backgroundColor };
      }, e[1].id);
      assert.deepEqual([c.failed, c.waiting], [c.red, c.amber], theme);
      const lum = (s) => { const [r, g, b] = s.match(/[\d.]+/g).map((n) => { const v = n / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const [hi, lo] = [lum(c.text), lum(c.bg)].sort((x, y) => y - x);
      seen.push(c.text);
      assert.ok((hi + 0.05) / (lo + 0.05) >= 3, `${theme}: the words stand out (${((hi + 0.05) / (lo + 0.05)).toFixed(2)})`);
      await shot(pg, `folds-${theme}.png`);
    }
    assert.notEqual(seen[0], seen[1], 'the colours follow the theme');
  });
  mock.setSettings({ ui: { theme: 'light' } });
});

test('no page threw an error', () => {
  assert.deepEqual(h.errors, []);
});
