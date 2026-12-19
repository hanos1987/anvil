'use strict';
// Tests for the day dividers in the PM chat (app/renderer/pm.js). P.dayKey and P.dayLabel are checked directly. The dividers
// that P.renderAll, P.entry and P.setScope draw are checked on a small stub of the DOM: the real util.js and pm.js run in a
// node:vm context, so the order of the dividers, the tool-run rule, the doc scope and the midnight relabel are all tested on
// the real code. How the line and the name look is checked in test/e2e/ui.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RENDERER = path.join(__dirname, '..', 'app', 'renderer');

// ---- a clock the page can see -----------------------------------------------------------------
// The page reads the time through Date.now() and new Date() (dayLabel's default now). FakeDate lets a test set "now".
const RealDate = Date;
let clock = null;   // the Date the page sees as now, or null for the real time
class FakeDate extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(clock ? clock.getTime() : RealDate.now()); }
  static now() { return clock ? clock.getTime() : RealDate.now(); }
}

// ---- a small stub of the DOM --------------------------------------------------------------------
// Elements keep their children in order, with classes, dataset and attributes. Selectors support what the page uses: an
// optional tag, classes, a leading ':scope > ', and an attribute in brackets (ignored: no stub has one). Anything else
// throws, so a new selector in pm.js shows up here.
class FakeEl {
  constructor(tag) {
    this.tag = String(tag).toLowerCase();
    this.nodeType = 1;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.attrs = new Map();
    this.style = {};
    this.title = '';
    this.value = '';
    this.disabled = false;
    this._classes = new Set();
    this._text = '';
    this.classList = {
      add: (...c) => c.forEach((x) => this._classes.add(x)),
      remove: (...c) => c.forEach((x) => this._classes.delete(x)),
      contains: (c) => this._classes.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !this._classes.has(c) : !!force;
        if (on) this._classes.add(c); else this._classes.delete(c);
        return on;
      },
    };
  }
  get className() { return [...this._classes].join(' '); }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get firstChild() { return this.children[0] || null; }
  get nextElementSibling() {
    if (!this.parentNode) return null;
    return this.parentNode.children[this.parentNode.children.indexOf(this) + 1] || null;
  }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { for (const c of this.children) c.parentNode = null; this.children = []; this._text = String(v); }
  // Adds nodes at the end, each taken out of the parent it was in.
  append(...nodes) {
    for (const n of nodes.flat()) {
      if (n === null || n === undefined || n === false) continue;
      this.insert(n, this.children.length);
    }
  }
  prepend(node) { this.insert(node, 0); }
  insert(node, at) {
    if (node.parentNode) node.parentNode.removeChild(node);
    this.children.splice(at, 0, node);
    node.parentNode = this;
  }
  removeChild(node) {
    this.children = this.children.filter((c) => c !== node);
    node.parentNode = null;
    return node;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  addEventListener() {}
  removeEventListener() {}
  focus() {}
  scrollTo() {}
  matches(sel) {
    if (this.nodeType !== 1) return false;
    const compound = sel.replace(/\[[^\]]*\]/g, '').trim();
    const m = /^([a-z][a-z0-9]*)?((?:\.[\w-]+)*)$/i.exec(compound);
    if (!m) throw new Error('the DOM stub does not support the selector ' + sel);
    if (m[1] && this.tag !== m[1].toLowerCase()) return false;
    return m[2].split('.').filter(Boolean).every((c) => this._classes.has(c));
  }
  // Steps through the tree: a '>' is a child step, a space a descendant step. A leading ':scope' is this element.
  querySelectorAll(sel) {
    const tokens = sel.replace(/^:scope\s*/, '').trim().match(/>|[^\s>]+/g) || [];
    const descendants = (el) => { const out = []; const walk = (x) => { for (const c of x.children) { out.push(c); walk(c); } }; walk(el); return out; };
    let found = [this];
    let child = false;
    for (const tok of tokens) {
      if (tok === '>') { child = true; continue; }
      const next = [];
      for (const el of found) {
        for (const c of child ? el.children : descendants(el)) if (c.matches(tok) && !next.includes(c)) next.push(c);
      }
      found = next;
      child = false;
    }
    return found;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

/** A page's chat on the stub: util.js, then pm.js, in one node:vm context. The chat is built, so P.renderAll can run. */
function buildChat() {
  const timers = [];
  const document = {
    createElement: (tag) => new FakeEl(tag),
    createElementNS: (ns, tag) => new FakeEl(tag),
    createTextNode: (text) => { const t = new FakeEl('#text'); t.nodeType = 3; t._text = String(text); return t; },
    addEventListener() {}, removeEventListener() {},
    getElementById: () => null,
    activeElement: null,
  };
  const window = { A: {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
  const ctx = {
    window, document, Date: FakeDate, console,
    ResizeObserver: class { observe() {} },
    setInterval: (fn) => { timers.push(fn); return timers.length; },
    clearInterval() {},
    setTimeout: () => 0, clearTimeout() {},
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(RENDERER, 'util.js'), 'utf8'), ctx);
  const A = window.A;
  Object.assign(A, {
    PM_MODELS: [],
    state: { settings: { voice: {}, pm: {} }, pm: { status: 'idle' }, unread: { items: [] }, pins: { items: [] }, transcript: [], docs: [] },
    on() {}, post: async () => {}, toast() {}, clientId: 'test',
    voice: { ui: {} }, images: {}, files: { size: () => '' }, media: { kindOf: () => null }, tabs: {}, docChat: null,
    markdown: () => new FakeEl('div'),
  });
  vm.runInContext(fs.readFileSync(path.join(RENDERER, 'owner-role.js'), 'utf8'), ctx); // the owner's rows (A.isOwnerRole)
  vm.runInContext(fs.readFileSync(path.join(RENDERER, 'pm.js'), 'utf8'), ctx);
  const P = A.pm;
  const root = P.build();
  return { A, P, list: root.querySelector('.transcript'), timers };
}

// ---- rows ---------------------------------------------------------------------------------------
// An ISO time at the given hour, on the day n days before the fake today (the clock must be set first).
const daysAgo = (n, hour = 12) => new RealDate(clock.getFullYear(), clock.getMonth(), clock.getDate() - n, hour).toISOString();
let seq = 0;
const row = (ts, extra) => ({ id: 'r' + (++seq), ts, role: 'system', text: 'row ' + seq, ...(extra || {}) });
const tool = (ts, name, extra) => ({ id: 't' + (++seq), ts, role: 'tool', text: name, tool: { name, input: {} }, ...(extra || {}) });

/** The drawn rows in order: "D:<label>" for a divider, "G" for a tool run, "R" for any other row. The typing row is "T". */
function shape(list) {
  return list.children.map((c) => {
    if (c.classList.contains('day-divider')) return 'D:' + c.querySelector('.day-label').textContent;
    if (c.classList.contains('tool-group')) return 'G';
    if (c.classList.contains('typing-row')) return 'T';
    if (c.classList.contains('scope-hint')) return '';
    return 'R';
  }).filter(Boolean);
}
const dividerEls = (list) => list.children.filter((c) => c.classList.contains('day-divider'));
const labels = (list) => dividerEls(list).map((d) => d.querySelector('.day-label').textContent);
const hiddenFlags = (list) => dividerEls(list).map((d) => d.classList.contains('scope-hidden'));

// ---- the pure helpers ---------------------------------------------------------------------------

test('dayKey is the local calendar day as YYYY-MM-DD, and null for no valid time', () => {
  const { P } = buildChat();
  assert.equal(P.dayKey(new Date(2026, 0, 5, 23, 59).getTime()), '2026-01-05', 'a local time just before midnight');
  assert.equal(P.dayKey(new Date(2026, 10, 7, 0, 0).getTime()), '2026-11-07', 'midnight belongs to its own day');
  assert.equal(P.dayKey(new Date(2026, 10, 7, 9).toISOString()), '2026-11-07', 'an ISO time gives the same local day');
  assert.equal(P.dayKey(undefined), null, 'no time');
  assert.equal(P.dayKey(null), null, 'a null time is not the epoch');
  assert.equal(P.dayKey(''), null, 'an empty time');
  assert.equal(P.dayKey('not a time'), null, 'a time that does not parse');
});

test('dayLabel: Today, Yesterday, then the weekday and date; the year only when it is another year', () => {
  const { P } = buildChat();
  const now = new Date(2026, 10, 7, 15, 30);
  assert.equal(P.dayLabel(new Date(2026, 10, 7, 0, 0), now), 'Today', 'midnight this morning is today');
  assert.equal(P.dayLabel(new Date(2026, 10, 7, 15, 29), now), 'Today', 'a minute before now is today');
  assert.equal(P.dayLabel(new Date(2026, 10, 6, 23, 59, 59), now), 'Yesterday', 'the last second of yesterday');
  assert.equal(P.dayLabel(new Date(2026, 10, 6, 0, 0), now), 'Yesterday', 'the start of yesterday');
  assert.equal(P.dayLabel(new Date(2026, 10, 5, 23, 59), now), 'Thu, Nov 5', 'two days back is named by its date');
  assert.equal(P.dayLabel(new Date(2025, 10, 7, 12), now), 'Fri, Nov 7, 2025', 'another year adds the year');
  assert.equal(P.dayLabel(new Date(2026, 0, 2, 12), now), 'Fri, Jan 2', 'an earlier day this year has no year');
});

test('dayLabel: midnight, the year end and a clock change count by the calendar day', () => {
  const { P } = buildChat();
  const newYear = new Date(2027, 0, 1, 0, 30);
  assert.equal(P.dayLabel(new Date(2026, 11, 31, 23, 0), newYear), 'Yesterday', 'the last hour of the old year is yesterday');
  assert.equal(P.dayLabel(new Date(2026, 11, 30, 12), newYear), 'Wed, Dec 30, 2026', 'two days back shows its year');
  assert.equal(P.dayLabel(new Date(2026, 2, 7, 12), new Date(2026, 2, 8, 12)), 'Yesterday', 'the day before a clock change');
});

test('dayLabel: no valid time is an empty label; an ISO string and ms both work', () => {
  const { P } = buildChat();
  const now = new Date(2026, 10, 7, 15, 30);
  assert.equal(P.dayLabel(undefined, now), '', 'no time');
  assert.equal(P.dayLabel(null, now), '', 'a null time');
  assert.equal(P.dayLabel('nope', now), '', 'a time that does not parse');
  assert.equal(P.dayLabel(new Date(2026, 10, 6, 9).toISOString(), now), 'Yesterday', 'an ISO string');
  assert.equal(P.dayLabel(new Date(2026, 10, 7, 9).getTime(), now.getTime()), 'Today', 'ms for both arguments');
});

// ---- the drawn dividers ---------------------------------------------------------------------------

test('a divider goes above the first row and above each row that starts a new day; none inside a day', () => {
  clock = new Date(2026, 10, 7, 15, 30);
  const { P, list, A } = buildChat();
  A.state.transcript = [row(daysAgo(2)), row(daysAgo(2, 20)), row(daysAgo(1)), row(daysAgo(0, 8)), row(daysAgo(0, 9))];
  P.renderAll();
  assert.deepEqual(shape(list), ['D:Thu, Nov 5', 'R', 'R', 'D:Yesterday', 'R', 'D:Today', 'R', 'R']);
  assert.deepEqual(labels(list), ['Thu, Nov 5', 'Yesterday', 'Today']);
});

test('the first timed row gets a divider; rows with no valid time get none and do not start a day', () => {
  clock = new Date(2026, 10, 7, 15, 30);
  const { P, list, A } = buildChat();
  A.state.transcript = [row(undefined), row('garbage'), row(daysAgo(0, 9)), row(daysAgo(0, 10))];
  P.renderAll();
  assert.deepEqual(shape(list), ['R', 'R', 'D:Today', 'R', 'R'], 'the untimed rows come first and get nothing');
  A.state.transcript = [row(daysAgo(0, 9)), row(undefined), row(daysAgo(0, 10))];
  P.renderAll();
  assert.deepEqual(shape(list), ['D:Today', 'R', 'R', 'R'], 'an untimed row inside a day does not split it');
  A.state.transcript = [row(daysAgo(1)), row(undefined), row(daysAgo(0, 9))];
  P.renderAll();
  assert.deepEqual(shape(list), ['D:Yesterday', 'R', 'R', 'D:Today', 'R']);
});

test('a live reply on a new day gets its divider above it, and a reply on the same day gets none', () => {
  clock = new Date(2026, 10, 7, 15, 30);
  const { P, list, A, timers } = buildChat();
  A.state.transcript = [row(daysAgo(1))];
  P.renderAll();
  assert.deepEqual(shape(list), ['D:Yesterday', 'R']);
  // The clock moves past midnight: the chat is told, and the new day's first reply comes in.
  clock = new Date(2026, 10, 8, 0, 5);
  timers[0]();
  assert.deepEqual(labels(list), ['Fri, Nov 6'], 'the old day is worded again once the day has changed');
  const first = row(new Date(2026, 10, 8, 0, 4).toISOString());
  A.state.transcript.push(first);
  P.entry(first);
  assert.deepEqual(shape(list), ['D:Fri, Nov 6', 'R', 'D:Today', 'R']);
  const same = row(new Date(2026, 10, 8, 0, 4).toISOString());
  A.state.transcript.push(same);
  P.entry(same);
  assert.deepEqual(shape(list), ['D:Fri, Nov 6', 'R', 'D:Today', 'R', 'R'], 'the same day: no second divider');
});

test('a tool run that starts a new day gets its divider above the run; a chip on a later day does not split the run', () => {
  clock = new Date(2026, 10, 7, 15, 30);
  const { P, list, A } = buildChat();
  A.state.transcript = [row(daysAgo(2)), tool(daysAgo(1, 8), 'list_projects'), tool(daysAgo(1, 8), 'list_agents')];
  P.renderAll();
  assert.deepEqual(shape(list), ['D:Thu, Nov 5', 'R', 'D:Yesterday', 'G'], 'the divider is above the run, not inside it');
  // A chip that comes a day later joins the open run: still one run, with no divider inside it.
  const joined = tool(daysAgo(0, 9), 'Read');
  A.state.transcript.push(joined);
  P.entry(joined);
  assert.deepEqual(shape(list), ['D:Thu, Nov 5', 'R', 'D:Yesterday', 'G'], 'the run is not split');
  assert.equal(list.children.at(-1).querySelector('.tool-body').children.length, 3, 'all three chips are in the one run');
  // A reply after the run starts the next day: its divider comes above that reply, not above the run.
  const reply = row(daysAgo(0, 9));
  A.state.transcript.push(reply);
  P.entry(reply);
  assert.deepEqual(shape(list), ['D:Thu, Nov 5', 'R', 'D:Yesterday', 'G', 'D:Today', 'R']);
});

test('a doc scope hides a divider only when every row under it, down to the next divider, is hidden', () => {
  clock = new Date(2026, 10, 7, 15, 30);
  const { P, list, A } = buildChat();
  A.state.transcript = [
    row(daysAgo(2), { docId: 'doc1' }),
    row(daysAgo(1), { docId: 'doc2' }), row(daysAgo(1), { docId: '' }),
    tool(daysAgo(0, 8), 'Read', { docId: 'doc2' }), tool(daysAgo(0, 8), 'Edit', { docId: 'doc2' }),
    row(daysAgo(0, 9), { docId: 'doc1' }),
  ];
  P.renderAll();
  assert.deepEqual(hiddenFlags(list), [false, false, false], 'no scope: every divider shows');
  P.setScope('doc1', false);
  assert.deepEqual(hiddenFlags(list), [false, true, false], 'Yesterday holds only other rows, so it hides; the other two show');
  P.setScope('doc2', false);
  assert.deepEqual(hiddenFlags(list), [true, false, false], 'doc2: the first day hides; the yesterday and today ones show');
  P.setScope(null, false);
  assert.deepEqual(hiddenFlags(list), [false, false, false], 'the PM tab shows every divider again');
});

test('the typing bubble is not a row: a day whose rows are all hidden stays hidden with the dots under it', () => {
  clock = new Date(2026, 10, 7, 15, 30);
  const { P, list, A } = buildChat();
  A.state.transcript = [row(daysAgo(0, 9), { docId: 'doc2' })];
  P.renderAll();
  A.state.pm = { status: 'thinking' };
  P.status();
  assert.equal(list.children.at(-1).classList.contains('typing-row'), true, 'the typing row is drawn under the rows');
  P.setScope('doc1', false);
  assert.deepEqual(hiddenFlags(list), [true]);
  assert.deepEqual(shape(list), ['D:Today', 'R', 'T'], 'the hidden row stays in the list, hidden by its class; the typing row is still last');
  P.setScope(null, false);
});

test('midnight passing rewords the dividers: Today becomes Yesterday, and older days show their date', () => {
  clock = new Date(2026, 10, 7, 15, 30);
  const { P, list, A, timers } = buildChat();
  A.state.transcript = [row(daysAgo(2)), row(daysAgo(1)), row(daysAgo(0, 9))];
  P.renderAll();
  assert.deepEqual(labels(list), ['Thu, Nov 5', 'Yesterday', 'Today']);
  assert.deepEqual(dividerEls(list).map((d) => d.classList.contains('today')), [false, false, true], 'only Today has the stronger line');
  assert.equal(timers.length, 1, 'one timer checks the day');
  clock = new Date(2026, 10, 8, 0, 10);
  timers[0]();
  assert.deepEqual(labels(list), ['Thu, Nov 5', 'Fri, Nov 6', 'Yesterday'], 'each divider is worded again for the new day');
  assert.deepEqual(dividerEls(list).map((d) => d.classList.contains('today')), [false, false, false]);
  timers[0]();
  assert.deepEqual(labels(list), ['Thu, Nov 5', 'Fri, Nov 6', 'Yesterday'], 'a second check on the same day changes nothing');
});
