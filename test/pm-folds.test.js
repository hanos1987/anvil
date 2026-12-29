'use strict';
// Tests for the routine traffic in the PM chat (app/renderer/pm.js), which folds into one line between two real messages. The
// words come from pure functions (P.isRoutine, P.foldInfo, P.foldLabel, P.foldSummary, P.toolName), checked with plain values.
// The groups that P.renderAll, P.entry, P.setScope and the refreshes draw are checked on the DOM stub of chat-dom.js. How the
// line looks, the scrolling and the keyboard are checked in test/e2e.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { digestText } = require('../server/events');
const { formatEvent } = require('../server/pm');
const { buildChat, setClock, daysAgo, row, tool } = require('./chat-dom');

setClock(new Date(2026, 10, 7, 15, 30));
const { P: pure } = buildChat();
const same = (got, want, message) => assert.deepEqual(JSON.parse(JSON.stringify(got)), want, message);

// ---- entries, worded as the server words them ------------------------------------------------------
const agentText = (name, id, kind, body, title) => formatEvent({ kind, text: body, agent: { name, id, projectName: 'garden', mode: 'headed' } }, title);
const event = (text, extra) => row(daysAgo(0, 9), { role: 'event', text, ...extra });
const agent = (name, id, kind = 'finished', body = '', extra) => event(agentText(name, id, kind, body), extra);
const step = (name, extra) => tool(daysAgo(0, 9), name, extra);
const pm = (text, extra) => row(daysAgo(0, 9), { role: 'pm', text, ...extra });
const quiet = (text, extra) => pm(text, { quiet: true, ...extra });
const owner = (text, extra) => row(daysAgo(0, 9), { role: 'owner', text, ...extra });
const held = (...agents) => agents.map(([name, id, text], i) => ({ id, since: Date.now() + i, ev: { agent: { name, id, projectName: 'garden' }, text } }));

// ---- the pure functions ---------------------------------------------------------------------------

test('a quiet reply that asks a question is not routine: it shows in full, outside any group', () => {
  const is = (text) => pure.isRoutine({ role: 'pm', quiet: true, text });
  for (const text of ['Merge it?', 'Both pass.\n\n**Merge it?**\n', '(Ready?)']) assert.equal(is(text), false, text);
  for (const text of ['Is it ready? Done.', 'What?\nGreat.', '']) assert.equal(is(text), true, text);
  const e = [step('Read'), quiet('Merge it?'), step('Bash')];
  same(drawn(chat(e)), [[e[0].id], e[1].id, [e[2].id]]);
});

test('events, tool steps and plain quiet replies are routine; everything else is not', () => {
  const is = (entry) => pure.isRoutine(entry);
  assert.equal(is({ role: 'event', text: 'x' }), true);
  assert.equal(is({ role: 'tool', text: 'x' }), true);
  assert.equal(is({ role: 'pm', quiet: true, text: 'x' }), true);
  assert.equal(is({ role: 'pm', quiet: true, text: 'x', images: [], files: [] }), true, 'empty lists hold nothing');
  assert.equal(is({ role: 'pm', text: 'x' }), false, 'a normal reply');
  assert.equal(is({ role: 'owner', text: 'x' }), false);
  assert.equal(is({ role: 'system', text: 'x' }), false);
  for (const extra of [{ images: [{ id: 'i1' }] }, { files: [{ id: 'f1' }] }, { secretCopy: { id: 's1' } }, { attention: true }]) {
    assert.equal(is({ role: 'pm', quiet: true, text: 'x', ...extra }), false, 'a quiet reply with ' + Object.keys(extra)[0]);
  }
});

test('the name of a step is the first word of its label; the mcp__ prefix is dropped', () => {
  const { toolName } = pure;
  assert.equal(toolName({ text: 'Read /opt/x.md', tool: { name: 'Read' } }), 'Read', 'a path after the name is not part of it');
  assert.equal(toolName({ text: 'mcp__anvil__list_agents', tool: { name: 'mcp__anvil__list_agents' } }), 'list_agents');
  assert.equal(toolName({ text: 'mcp__claude_ai_Wrappit__list_pages' }), 'list_pages', 'a name with single underscores keeps them');
  assert.equal(toolName({ tool: { name: 'Bash' } }), 'Bash', 'no label: the tool name is used');
  assert.equal(toolName({ text: '   ' }), 'tool', 'an empty label is called tool');
  assert.equal(toolName({}), 'tool', 'no label and no tool');
});

test('an agent event gives its name, its id and its state', () => {
  const info = (kind) => pure.foldInfo(agent('lamp-fix', 'a-1a2b3c', kind, 'Some words.'));
  same(info('finished'), { kind: 'agent', count: 1, names: ['lamp-fix'], state: null, agentId: 'a-1a2b3c' });
  assert.equal(info('error').state, 'failed');
  assert.equal(info('exited').state, 'failed', 'an exit counts with the failures');
  assert.equal(info('attention').state, 'waiting-candidate');
  assert.equal(pure.foldInfo(agent('lamp-fix', 'a-1a2b3c', 'finished', 'The build failed.')).state, null, 'the words of the agent do not count');
});

test('an agent name with spaces, quotes or brackets, and a chat title, are read as they are', () => {
  for (const name of ['roof fix', 'the "big" one', 'arm (old)', 'arm (old, slow)', '<b>bold</b>']) {
    const info = pure.foldInfo(event(agentText(name, 'a-9f8e7d', 'error', 'x', 'Plan (v2) finished its turn.')));
    same(info, { kind: 'agent', count: 1, names: [name], state: 'failed', agentId: 'a-9f8e7d' }, name);
  }
});

test('a digest counts every update in it, on its own and after an agent event', () => {
  const digest = digestText(held(['lamp-fix', 'a-1', 'Done.'], ['roof (new)', 'a-2', 'Half way.']), 'Plan');
  same(pure.foldInfo(event(digest)), { kind: 'agent', count: 2, names: ['lamp-fix', 'roof (new)'], state: null, agentId: null });
  const both = event(agentText('kiln', 'a-3', 'error', 'It broke.\n\nSee the log.') + '\n\n' + digest);
  same(pure.foldInfo(both), { kind: 'agent', count: 3, names: ['kiln', 'lamp-fix', 'roof (new)'], state: 'failed', agentId: 'a-3' });
  assert.equal(pure.foldLabel(both), 'kiln failed · It broke.', 'the digest does not show as the words of the agent');
  assert.equal(pure.foldLabel(event(agentText('kiln', 'a-3', 'exited') + '\n\n' + digest)), 'kiln exited', 'an event with no words');
  assert.equal(pure.foldLabel(event(digest)), '2 routine updates: lamp-fix, roof (new)');
  const quoted = agent('kiln', 'a-3', 'finished', `It says:\n\n${digest}\n\nThat is all.`);
  assert.equal(pure.foldInfo(quoted).count, 1, 'a digest quoted by an agent is its words');
});

test('the two older wordings of a digest are read too', () => {
  const first = '[Anvil digest] 1 routine agent update held since 09:14 (latest message from each agent; read_agent for the full story):\n- Agent "lamp-fix" (a-1, project garden, headed) finished its turn: Done.';
  same(pure.foldInfo(event(first)), { kind: 'agent', count: 1, names: ['lamp-fix'], state: null, agentId: null });
  const second = '[Anvil digest] 2 routine agent updates held since 09:14 (read_agent for detail):\n- lamp-fix (a-1, garden): Done.\n- roof-fix (a-2, garden): Also done.';
  same(pure.foldInfo(event(second)).names, ['lamp-fix', 'roof-fix']);
});

test('doc edits, project reports and other notes', () => {
  const doc = event('[Anvil doc] Morgan edited "Roof "plan"" (3 changes since your last look):\n- Goals: added "x"\nUse doc_read to see it.');
  same(pure.foldInfo(doc), { kind: 'doc', count: 1, names: ['Roof "plan"'], state: null, agentId: null });
  assert.equal(pure.foldLabel(doc), 'Morgan edited "Roof "plan"" (3 changes since your last look):');
  const reports = event('[Project report] garden (milestone): The pond is in.\n\n[Project report] garden (milestone): The path is done.');
  same(pure.foldInfo(reports), { kind: 'project', count: 2, names: ['garden', 'garden'], state: null, agentId: null });
  const failure = event('[Project report] garden (failure): The pump broke.');
  assert.equal(pure.foldInfo(failure).state, 'failed');
  assert.equal(pure.foldLabel(failure), 'garden (failure): The pump broke.');
  const other = event('[From the main PM] How far is the pond?');
  same(pure.foldInfo(other), { kind: 'other', count: 1, names: [], state: null, agentId: null });
  assert.equal(pure.foldLabel(other), '[From the main PM] How far is the pond?');
  assert.equal(pure.foldLabel(event('')), 'update', 'an event with no text still has a line');
});

test('the line of a step is its label, and of a quiet reply its first words without marks', () => {
  assert.equal(pure.foldLabel(step('mcp__anvil__read_agent lamp-fix')), 'read_agent lamp-fix');
  assert.equal(pure.foldLabel(quiet('\n## **Noted**, `lamp-fix` is done.\nMore.')), 'Noted, lamp-fix is done.');
  assert.equal(pure.foldLabel(agent('lamp-fix', 'a-1', 'finished', '**The gate passed.** Next.')), 'lamp-fix finished its turn · The gate passed. Next.');
});

test('the summary counts each kind in a fixed order, and names agents, docs and projects', () => {
  const info = (...entries) => entries.map((e) => pure.foldInfo(e));
  same(pure.foldSummary(info(step('Read'), agent('lamp-fix', 'a-1'), quiet('Ok.'), agent('roof-fix', 'a-2'), step('Bash'), agent('lamp-fix', 'a-1'))),
    { text: '3 agent updates, 2 steps, 1 quiet reply', names: 'lamp-fix, roof-fix' });
  same(pure.foldSummary(info(agent('d', 'a-1'), agent('b', 'a-2'), agent('c', 'a-3'), agent('a', 'a-4'), agent('e', 'a-5'))),
    { text: '5 agent updates', names: 'd, b, c +2' }, 'three names in the order they came, then how many more');
  same(pure.foldSummary(info(event('hello'), quiet('a'), quiet('b'), event('[Project report] garden (milestone): x'), event('[Anvil doc] Morgan edited "Plan" (1 change since your last look):'))),
    { text: '1 doc edit, 1 project update, 2 quiet replies, 1 update', names: 'garden, Plan' });
  same(pure.foldSummary(info(quiet('a'))), { text: '1 quiet reply', names: '' }, 'nothing to name');
  same(pure.foldSummary([]), { text: '', names: '' });
});

test('with only steps to name, the tools are named with their counts; while live, the newest step', () => {
  const info = (...names) => names.map((n) => pure.foldInfo(step(n)));
  same(pure.foldSummary(info('doc_create', 'doc_add_block', 'doc_add_block', 'Read')), { text: '4 steps', names: 'doc_create, doc_add_block ×2, Read' });
  same(pure.foldSummary(info('Read', 'Edit'), true), { text: '2 steps', names: '… Edit' });
  same(pure.foldSummary([pure.foldInfo(agent('lamp-fix', 'a-1')), ...info('Read')], true), { text: '1 agent update, 1 step', names: '… Read' });
  same(pure.foldSummary([...info('Read'), pure.foldInfo(agent('lamp-fix', 'a-1'))], true), { text: '1 agent update, 1 step', names: 'lamp-fix' }, 'the newest row is not a step');
});

// ---- the drawn groups -------------------------------------------------------------------------------

/** A chat with these entries drawn. add() brings a new one in live. */
function chat(entries, setup) {
  const c = buildChat();
  c.A.state.transcript = entries;
  c.A.state.agents = [];
  c.read = [];
  c.A.unread = { markRead: (ids) => c.read.push([...ids]) };
  if (setup) setup(c);
  c.P.renderAll();
  c.add = (entry) => { c.A.state.transcript.push(entry); c.P.entry(entry); };
  c.unread = (...items) => { c.A.state.unread = { items }; c.P.unreadRefresh(); };
  return c;
}
/** The chat from top to bottom: a group as the ids in it (what shows, unless all is asked for), any other row as its id. */
const drawn = (c, all) => c.list.children.filter((n) => (n.classList.contains('row') || n.classList.contains('fold')) && !n.classList.contains('typing-row') && (all || !n.classList.contains('scope-hidden')))
  .map((n) => (n.classList.contains('fold') ? n.querySelector('.fold-body').children.filter((r) => all || !r.classList.contains('scope-hidden')).map((r) => r.dataset.id) : n.dataset.id));
const folds = (c) => c.list.querySelectorAll('.fold');
const sentence = (fold) => fold.querySelector('.fold-sum').getAttribute('aria-label');
const isOpen = (fold) => fold.classList.contains('open') && !fold.querySelector('.fold-body').classList.contains('hidden') && fold.querySelector('.fold-sum').getAttribute('aria-expanded') === 'true';
const markOf = (fold, kind) => { const m = fold.querySelector('.fold-mark.' + kind); return m ? m.textContent : null; };
const time = (c, entry) => c.A.fmtTime(entry.ts);
const ids = (...entries) => entries.map((e) => e.id);

test('the routine rows between two real messages are one group, closed; real messages stand on their own', () => {
  const e = [owner('Go.'), agent('lamp-fix', 'a-1'), step('Read'), quiet('Ok.'), pm('Done.'), step('Bash'), row(daysAgo(0, 9)), agent('roof-fix', 'a-2')];
  const c = chat(e);
  same(drawn(c), [e[0].id, ids(e[1], e[2], e[3]), e[4].id, [e[5].id], e[6].id, [e[7].id]], 'one routine row is a group too');
  assert.equal(folds(c).some(isOpen), false, 'all are closed');
  assert.equal(sentence(folds(c)[0]), `1 agent update, 1 step, 1 quiet reply · lamp-fix · ${time(c, e[3])}`);
  assert.equal(folds(c)[1].querySelector('.fold-names').textContent, 'Bash');
  assert.equal(folds(c)[0].querySelector('.fold-tick'), null, 'no tick with nothing unread');
});

test('live rows: a routine one joins the last group, a real one ends it, and the typing row stays last', () => {
  const c = chat([owner('Go.')]);
  c.A.state.pm = { status: 'thinking' };
  c.P.status();
  const a = step('Read'); const b = step('Edit');
  c.add(a); c.add(b);
  same(drawn(c).slice(1), [ids(a, b)]);
  assert.equal(folds(c)[0].querySelector('.fold-names').textContent, '… Edit', 'the newest step while the PM is on it');
  assert.equal(c.list.children.at(-1).classList.contains('typing-row'), true);
  c.A.state.pm = { status: 'idle' };
  c.P.status();
  assert.equal(folds(c)[0].querySelector('.fold-names').textContent, 'Read, Edit');
  c.A.state.pm = { status: 'thinking' };
  c.P.status();
  const reply = pm('Done.'); const later = step('Bash');
  c.add(reply); c.add(later);
  same(drawn(c).slice(1), [ids(a, b), reply.id, [later.id]]);
  assert.equal(folds(c)[0].querySelector('.fold-names').textContent, 'Read, Edit', 'the group that ended drops the live step');
  assert.equal(folds(c)[1].querySelector('.fold-names').textContent, '… Bash');
});

test('a quiet reply that is flagged or pinned shows in full outside a group, from the start or later', () => {
  const e = [step('Read'), quiet('Pinned.'), step('Edit'), quiet('Flagged.'), quiet('Plain.'), step('Bash')];
  const c = chat(e, ({ A }) => { A.state.pins = { items: [{ id: e[1].id }] }; });
  same(drawn(c), [[e[0].id], e[1].id, ids(e[2], e[3], e[4], e[5])], 'pinned before the chat is drawn');
  folds(c)[1].querySelector('.fold-sum').click();
  const node = c.P.rowFor(e[4].id);
  c.unread({ id: e[3].id, attention: 'Pick one' });
  same(drawn(c), [[e[0].id], e[1].id, [e[2].id], e[3].id, ids(e[4], e[5])], 'flagged later: the group splits');
  assert.equal(c.P.rowFor(e[4].id), node, 'the rows are the same elements');
  assert.deepEqual(folds(c).map(isOpen), [false, true, true], 'both parts of an open group stay open');
  c.unread();
  c.A.state.pins = { items: [] };
  c.P.pinsRefresh();
  same(drawn(c), [[e[0].id], e[1].id, [e[2].id], e[3].id, ids(e[4], e[5])], 'ticked and unpinned, they stay out');
  c.P.renderAll();
  same(drawn(c), [ids(...e)], 'until the chat is drawn again');
  c.A.state.pins = { items: [{ id: e[4].id }] };
  c.P.pinsRefresh();
  same(drawn(c), [ids(e[0], e[1], e[2], e[3]), e[4].id, [e[5].id]], 'pinned later');
});

test('a waiting permission is marked while the agent still waits, and only its newest request', () => {
  const e = [agent('lamp-fix', 'a-1', 'attention', 'Run it?'), pm('Hm.'), agent('lamp-fix', 'a-1', 'attention', 'Run it again?'), agent('roof-fix', 'a-2', 'attention')];
  const c = chat(e, ({ A }) => { A.state.agents = [{ id: 'a-1', status: 'attention' }, { id: 'a-2', status: 'working' }]; });
  assert.deepEqual(folds(c).map((f) => markOf(f, 'waiting')), [null, '1'], 'the newest request of the agent that waits');
  assert.match(sentence(folds(c)[1]), / · 1 waiting for permission$/);
  c.A.state.agents = [{ id: 'a-1', status: 'working' }, { id: 'a-2', status: 'working' }];
  c.P.agentsRefresh();
  assert.deepEqual(folds(c).map((f) => markOf(f, 'waiting')), [null, null], 'answered');
  assert.doesNotMatch(sentence(folds(c)[1]), /waiting/);
  c.A.state.agents[1].status = 'attention';
  const again = agent('roof-fix', 'a-2', 'attention');
  c.add(again);
  assert.equal(markOf(folds(c)[1], 'waiting'), '1', 'a new request counts once for its agent');
  same(c.list.querySelectorAll('.waiting').filter((n) => n.classList.contains('row')).map((n) => n.dataset.id), [again.id]);
});

test('the groups are not painted again while the same requests wait', () => {
  const c = chat([agent('lamp-fix', 'a-1', 'attention')], ({ A }) => { A.state.agents = [{ id: 'a-1', status: 'attention' }]; });
  const sum = folds(c)[0].querySelector('.fold-sum');
  sum.title = 'untouched';
  c.A.state.agents = [{ id: 'a-1', status: 'attention', lastMessage: 'x' }, { id: 'a-2', status: 'working' }];
  c.P.agentsRefresh();
  assert.equal(sum.title, 'untouched');
});

test('failures and exits are always marked', () => {
  const c = chat([agent('a', 'a-1', 'error'), agent('b', 'a-2', 'exited'), event('[Project report] garden (failure): x'), agent('c', 'a-3')]);
  assert.equal(markOf(folds(c)[0], 'failed'), '3');
  assert.match(sentence(folds(c)[0]), / · 3 failed or exited$/);
  assert.equal(c.list.querySelectorAll('.failed').filter((n) => n.classList.contains('row')).length, 3, 'and so are their rows');
});

test('the line of a group never says unread and has no tick, whatever the list holds', () => {
  const e = [quiet('One.'), step('Read'), quiet('Two.'), pm('Real.')];
  const c = chat(e);
  c.unread({ id: e[0].id }, { id: e[2].id }, { id: e[3].id });
  assert.equal(markOf(folds(c)[0], 'unread'), null);
  assert.doesNotMatch(sentence(folds(c)[0]), /unread/);
  assert.equal(folds(c)[0].querySelector('.fold-tick'), null);
  assert.equal(c.P.rowFor(e[2].id).classList.contains('bubble'), true, 'a quiet reply is seen when its bubble is, not its one line');
  assert.equal(c.P.rowFor(e[2].id).dataset.id, e[2].id);
  assert.equal(c.P.rowFor(e[3].id).classList.contains('row'), true);
});

test('in a doc\'s chat the rows between two messages on show are one group; hidden rows do not split or count', () => {
  const at = (docId) => ({ docId });
  const e = [owner('Doc one.', at('d1')), agent('lamp-fix', 'a-1', 'finished', '', at('d1')), quiet('For two.', at('d2')), owner('Doc two.', at('d2')),
    agent('kiln', 'a-3', 'error', '', at('d2')), step('Read', at('d1')), pm('Reply one.', at('d1')), step('Bash', at('d2'))];
  const c = chat(e);
  const apart = [e[0].id, ids(e[1], e[2]), e[3].id, ids(e[4], e[5]), e[6].id, [e[7].id]];
  same(drawn(c), apart);
  c.unread({ id: e[2].id });
  c.P.setScope('d1', false);
  same(drawn(c), [e[0].id, ids(e[1], e[5]), e[6].id], 'one group across the hidden message');
  const group = folds(c).find((f) => !f.classList.contains('scope-hidden'));
  assert.equal(sentence(group), `1 agent update, 1 step · lamp-fix · ${time(c, e[5])}`, 'only the rows on show count');
  assert.equal(folds(c).filter((f) => f.classList.contains('scope-hidden')).length, 1, 'a group with nothing on show is hidden');
  const live = step('Edit', at('d1')); const other = pm('Elsewhere.', at('d2')); const live2 = step('Grep', at('d1'));
  c.add(live); c.add(other); c.add(live2);
  same(drawn(c), [e[0].id, ids(e[1], e[5]), e[6].id, ids(live, live2)], 'live rows too');
  c.P.setScope('d1', true);
  same(drawn(c), [...apart.slice(0, 5), ids(e[7], live), other.id, [live2.id]], 'Show all chat splits them again');
  c.P.setScope(null, false);
  same(drawn(c, true), [...apart.slice(0, 5), ids(e[7], live), other.id, [live2.id]]);
});

test('the day above a group in a doc\'s chat is the day of its first row on show', () => {
  const c = chat([tool(daysAgo(1), 'Read', { docId: 'd2' }), tool(daysAgo(0, 9), 'Edit', { docId: 'd1' })]);
  c.P.setScope('d1', false);
  const labels = c.list.querySelectorAll('.day-divider').filter((d) => !d.classList.contains('scope-hidden')).map((d) => d.textContent);
  same(labels, ['Today']);
});

test('what is open stays open: new rows, a redraw, a doc\'s chat; closing closes it for good', () => {
  const e = [agent('lamp-fix', 'a-1', 'finished', 'Done.', { docId: 'd1' }), step('Read', { docId: 'd1' }), pm('Real.', { docId: 'd1' }), step('Bash', { docId: 'd1' })];
  const c = chat(e);
  const row0 = () => c.list.querySelectorAll('.row').find((n) => n.dataset.id === e[0].id);
  const line = () => row0().querySelector('.fold-line');
  folds(c)[0].querySelector('.fold-sum').click();
  line().click();
  assert.deepEqual(folds(c).map(isOpen), [true, false]);
  assert.equal(row0().classList.contains('open'), true);
  assert.equal(line().getAttribute('aria-expanded'), 'true');
  c.P.renderAll();
  assert.deepEqual(folds(c).map(isOpen), [true, false], 'after a redraw');
  assert.equal(row0().classList.contains('open') && line().getAttribute('aria-expanded') === 'true', true, 'the item too');
  c.P.setScope('d1', false);
  assert.deepEqual(folds(c).map(isOpen), [true, false], 'in a doc\'s chat');
  folds(c)[1].querySelector('.fold-sum').click();
  c.add(step('Edit', { docId: 'd1' }));
  assert.deepEqual(folds(c).map(isOpen), [true, true], 'a new row joins an open group');
  folds(c)[0].querySelector('.fold-sum').click();
  c.P.renderAll();
  assert.deepEqual(folds(c).map(isOpen), [false, true], 'closed stays closed');
  assert.equal(folds(chat(e)).some(isOpen), false, 'a new page starts with everything closed');
});

test('a jump to a folded reply opens its group and the reply', () => {
  const e = [step('Read'), quiet('Here.'), pm('Real.')];
  const c = chat(e);
  assert.equal(c.P.reveal(e[1].id), true);
  assert.equal(isOpen(folds(c)[0]), true);
  const nodes = folds(c)[0].querySelector('.fold-body').children;
  assert.deepEqual(nodes.map((n) => n.classList.contains('open')), [false, true]);
  assert.equal(nodes[1].classList.contains('flash'), true);
});

test('a name is put in as text', () => {
  const c = chat([agent('<img src=x>', 'a-1')]);
  assert.equal(folds(c)[0].querySelector('.fold-names').textContent, '<img src=x>');
  assert.equal(folds(c)[0].querySelector('.fold-label').textContent, '<img src=x> finished its turn');
});

test('a guest\'s routine row keeps the guest\'s name on its line', () => {
  const c = chat([step('Read', { guest: 'Ann' })]);
  assert.match(folds(c)[0].querySelector('.fold-line').textContent, /guest: Ann/);
});
