'use strict';
// The PM chat on a small stub of the DOM, for the tests of what app/renderer/pm.js draws (pm-day-divider.test.js and
// pm-folds.test.js). buildChat() runs the real util.js, owner-role.js and pm.js in a node:vm context, with a clock the test sets.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RENDERER = path.join(__dirname, '..', 'app', 'renderer');

// ---- a clock the page can see -----------------------------------------------------------------
// The page reads the time through Date.now() and new Date() (dayLabel's default now). FakeDate lets a test set "now".
const RealDate = Date;
let clock = null;   // the Date the page sees as now, or null for the real time
/** Sets the time the page sees (a Date). */
const setClock = (date) => { clock = date; };
class FakeDate extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(clock ? clock.getTime() : RealDate.now()); }
  static now() { return clock ? clock.getTime() : RealDate.now(); }
}

// ---- a small stub of the DOM --------------------------------------------------------------------
// Elements keep their children in order, with classes, dataset and attributes. Selectors support what the page uses: an
// optional tag, classes, a leading ':scope > ', and an attribute in brackets (ignored: no stub has one). Anything else
// throws, so a new selector in pm.js shows up here. Nothing has a size, so the scrolling is tested in the browser tests.
let focused = null;   // the element with the focus
class FakeEl {
  constructor(tag) {
    this.tag = String(tag).toLowerCase();
    this.nodeType = 1;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.attrs = new Map();
    this.style = {};
    this.handlers = {};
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
      this.insert(typeof n === 'string' ? textNode(n) : n, this.children.length);
    }
  }
  prepend(node) { this.insert(node, 0); }
  insertBefore(node, ref) {
    if (node.parentNode) node.parentNode.removeChild(node);
    const at = this.children.indexOf(ref);
    if (at < 0) throw new Error('insertBefore: the element to go before is not in this one');
    this.insert(node, at);
  }
  contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; }
  closest(sel) { for (let n = this; n; n = n.parentNode) if (n.matches(sel)) return n; return null; }
  getBoundingClientRect() { return { top: 0, bottom: 0, height: 0 }; }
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
  addEventListener(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); }
  removeEventListener() {}
  click() { for (const fn of this.handlers.click || []) fn({ target: this }); }
  focus() { focused = this; }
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

const textNode = (text) => { const t = new FakeEl('#text'); t.nodeType = 3; t._text = String(text); return t; };

/** A page's chat on the stub: util.js, then pm.js, in one node:vm context. The chat is built, so P.renderAll can run. */
function buildChat() {
  const timers = [];
  focused = null;
  const document = {
    createElement: (tag) => new FakeEl(tag),
    createElementNS: (ns, tag) => new FakeEl(tag),
    createTextNode: textNode,
    addEventListener() {}, removeEventListener() {},
    getElementById: () => null,
    get activeElement() { return focused; },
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
    modelPicker: { attach: node => ({ node, refresh() {} }), levels: () => [], variant: () => null },
    state: { settings: { voice: {}, pm: {} }, pm: { status: 'idle' }, unread: { items: [] }, pins: { items: [] }, transcript: [], docs: [] },
    on() {}, post: async () => {}, toast() {}, clientId: 'test',
    voice: { ui: {} }, images: {}, files: { size: () => '', attach: () => {} }, media: { kindOf: () => null }, tabs: {}, docChat: null,
    markdown: () => new FakeEl('div'),
  });
  vm.runInContext(fs.readFileSync(path.join(RENDERER, 'owner-role.js'), 'utf8'), ctx); // the owner's rows (A.isOwnerRole)
  vm.runInContext(fs.readFileSync(path.join(RENDERER, 'pm.js'), 'utf8'), ctx);
  const P = A.pm;
  const root = P.build();
  return { A, P, root, list: root.querySelector('.transcript'), timers };
}

// ---- rows ---------------------------------------------------------------------------------------
// An ISO time at the given hour, on the day n days before the fake today (setClock comes first).
const daysAgo = (n, hour = 12) => new RealDate(clock.getFullYear(), clock.getMonth(), clock.getDate() - n, hour).toISOString();
let seq = 0;
const row = (ts, extra) => ({ id: 'r' + (++seq), ts, role: 'system', text: 'row ' + seq, ...(extra || {}) });
const tool = (ts, name, extra) => ({ id: 't' + (++seq), ts, role: 'tool', text: name, tool: { name, input: {} }, ...(extra || {}) });

module.exports = { FakeEl, buildChat, setClock, daysAgo, row, tool };
