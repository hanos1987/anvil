'use strict';
// Tests for the lazy media players (app/renderer/media.js) and the shared on-screen helper (A.onScreen in util.js): a player
// fetches nothing until it comes near the screen or Play is pressed, a row that is only drawn (and then scrolled to the bottom
// in the same task) is judged where it ends up, an element that a redraw left behind is dropped, and without
// IntersectionObserver the old behaviour stays. util.js and media.js run in a node:vm context on a stub DOM; a fake
// IntersectionObserver records what is watched, and the test fires it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RENDERER = path.join(__dirname, '..', 'app', 'renderer');
const read = (f) => fs.readFileSync(path.join(RENDERER, f), 'utf8');

// A small element: attributes, listeners and children are kept, the rest does nothing.
function makeEl(tag) {
  const el = {
    tag, attrs: {}, listeners: {}, children: [], className: '', textContent: '', dataset: {}, style: {},
    isConnected: false, paused: true, ended: false, muted: false, volume: 1, currentTime: 0, duration: NaN, played: 0,
    nodeType: 1, innerHTML: '',
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    removeAttribute(k) { delete this.attrs[k]; },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    append(...kids) { this.children.push(...kids); },
    replaceChildren(...kids) { this.children = kids; },
    replaceWith() {}, remove() {}, focus() {}, pause() {}, load() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    play() { el.played += 1; return Promise.resolve(); },
  };
  return el;
}

// True for an element that has the class (text nodes have none).
const hasClass = (cls) => (n) => typeof n.className === 'string' && n.className.split(' ').includes(cls);

// The first element under node that passes pred, depth first.
function find(node, pred) {
  if (pred(node)) return node;
  for (const kid of node.children || []) {
    const hit = find(kid, pred);
    if (hit) return hit;
  }
  return null;
}

/** The renderer on a stub page. withIO: whether the page has IntersectionObserver. now: the clock Date.now reads (ms). */
function load({ withIO = true, now = { t: 0 } } = {}) {
  const observers = [];   // every IntersectionObserver made, with the elements it watches
  class FakeIO {
    constructor(cb) { this.cb = cb; this.watching = new Set(); this.unobserved = []; observers.push(this); }
    observe(el) { this.watching.add(el); }
    unobserve(el) { this.watching.delete(el); this.unobserved.push(el); }
  }
  const timers = [];
  const document = {
    createElement: (tag) => makeEl(tag),
    createElementNS: (ns, tag) => makeEl(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
  };
  class ClockDate extends Date { static now() { return now.t; } }
  const ctx = {
    window: { requestIdleCallback: undefined },
    document,
    Date: ClockDate,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    console,
  };
  if (withIO) { ctx.window.IntersectionObserver = FakeIO; ctx.IntersectionObserver = FakeIO; }
  ctx.window.A = {};
  vm.createContext(ctx);
  vm.runInContext(read('util.js'), ctx);
  const A = ctx.window.A;
  A.url = 'http://127.0.0.1:1';
  A.token = 'tok';
  A.enc = encodeURIComponent;
  A.files = { size: () => '1 KB', attach: () => {} };
  vm.runInContext(read('media.js'), ctx);
  // Runs the timers that were set (the sweep), in order, and clears them.
  const runTimers = () => { for (const fn of timers.splice(0)) fn(); };
  return { A, observers, timers, runTimers, now };
}

const AUDIO = { id: 'f-audio', name: 'song.mp3', bytes: 1000 };
const VIDEO = { id: 'f-video', name: 'clip.mp4', bytes: 2000 };
const rawOf = (id) => `http://127.0.0.1:1/api/pm/files/${encodeURIComponent(id)}/raw?token=tok`;

test('a player waits: no source and preload none until it comes on screen', () => {
  const s = load();
  const wrap = s.A.media.player(AUDIO);
  const media = find(wrap, (n) => n.tag === 'audio');
  assert.equal(media.getAttribute('preload'), 'none');
  assert.equal(media.getAttribute('src'), null, 'no address set, so no request');
  assert.equal(s.observers.length, 1);
  assert.equal(s.observers[0].watching.has(wrap), true, 'the player is watched');
});

test('a player that is off screen stays idle; on screen it gets its source and metadata preload', () => {
  const s = load();
  const wrap = s.A.media.player(AUDIO);
  const io = s.observers[0];
  io.cb([{ target: wrap, isIntersecting: false }]);
  const media = find(wrap, (n) => n.tag === 'audio');
  assert.equal(media.getAttribute('src'), null);
  io.cb([{ target: wrap, isIntersecting: true }]);
  assert.equal(media.getAttribute('src'), rawOf(AUDIO.id));
  assert.equal(media.getAttribute('preload'), 'metadata');
  assert.deepEqual(io.unobserved, [wrap], 'it is not watched any more');
});

test('Play before the player is on screen sets the source and plays at once', () => {
  const s = load();
  const wrap = s.A.media.player(VIDEO);
  const media = find(wrap, (n) => n.tag === 'video');
  const big = find(wrap, hasClass('media-big'));
  assert.equal(media.getAttribute('src'), null);
  for (const fn of big.listeners.click || []) fn();
  assert.equal(media.getAttribute('src'), rawOf(VIDEO.id));
  assert.equal(media.played, 1, 'play was called once');
  // The later on-screen report does not set it again.
  s.observers[0].cb([{ target: wrap, isIntersecting: true }]);
  assert.equal(media.getAttribute('src'), rawOf(VIDEO.id));
});

test('the play button works the same way for audio', () => {
  const s = load();
  const wrap = s.A.media.player(AUDIO);
  const media = find(wrap, (n) => n.tag === 'audio');
  const play = find(wrap, hasClass('media-play'));
  for (const fn of play.listeners.click || []) fn();
  assert.equal(media.getAttribute('src'), rawOf(AUDIO.id));
  assert.equal(media.played, 1);
});

// Fires one of the element's events.
const fire = (el, type) => { for (const fn of el.listeners[type] || []) fn(); };

test('a broken connection loads the video again and goes on at the same second; the fourth break swaps the player', () => {
  const s = load();
  const wrap = s.A.media.player(VIDEO);
  const media = find(wrap, (n) => n.tag === 'video');
  let swapped = 0;
  let loads = 0;
  wrap.replaceWith = () => { swapped += 1; };
  media.load = () => { loads += 1; media.currentTime = 0; };
  fire(find(wrap, hasClass('media-big')), 'click');
  s.timers.length = 0;
  for (let i = 1; i <= 3; i++) {
    media.currentTime = 12;
    media.error = { code: 2 };
    fire(media, 'error');
    s.runTimers();
    fire(media, 'loadedmetadata');
    assert.equal(loads, i);
    assert.equal(media.currentTime, 12, 'back where it was');
    assert.equal(media.played, 1 + i, 'and playing again');
  }
  assert.equal(swapped, 0);
  fire(media, 'error');
  assert.equal(swapped, 1);
});

test('a pause while the video waits to load again is kept: it comes back paused', () => {
  const s = load();
  const wrap = s.A.media.player(VIDEO);
  const media = find(wrap, (n) => n.tag === 'video');
  media.load = () => {};
  const big = find(wrap, hasClass('media-big'));
  fire(big, 'click');
  assert.equal(media.played, 1);
  s.timers.length = 0;
  media.paused = false;      // a break leaves the element unpaused
  media.error = { code: 2 };
  fire(media, 'error');
  fire(big, 'click');        // the owner pauses during the wait
  s.runTimers();
  assert.equal(media.played, 1, 'nothing plays on its own');
});

test('a file that does not decode swaps at once; one that is not supported gets one more load', () => {
  for (const [code, want] of [[3, 0], [4, 1]]) {
    const s = load();
    const wrap = s.A.media.player(VIDEO);
    const media = find(wrap, (n) => n.tag === 'video');
    let swapped = 0;
    let loads = 0;
    wrap.replaceWith = () => { swapped += 1; };
    media.load = () => { loads += 1; };
    media.error = { code };
    s.timers.length = 0;
    fire(media, 'error');
    s.runTimers();
    if (want) fire(media, 'error');
    assert.equal(loads, want, 'code ' + code);
    assert.equal(swapped, 1, 'code ' + code);
    assert.equal(media.played, 0, 'nothing plays on its own');
  }
});

test('without IntersectionObserver the source is set at once, as before', () => {
  const s = load({ withIO: false });
  const wrap = s.A.media.player(AUDIO);
  const media = find(wrap, (n) => n.tag === 'audio');
  assert.equal(media.getAttribute('preload'), 'metadata');
  assert.equal(media.getAttribute('src'), rawOf(AUDIO.id));
  assert.equal(s.observers.length, 0);
});

test('A.onScreen: a row seen twice fires once; the callback gets nothing after it fired', () => {
  const s = load();
  const row = makeEl('div');
  let fired = 0;
  s.A.onScreen(row, () => { fired += 1; });
  const io = s.observers[0];
  io.cb([{ target: row, isIntersecting: true }]);
  io.cb([{ target: row, isIntersecting: true }]);
  assert.equal(fired, 1);
});

test('A.onScreen: a row that is drawn and then scrolled is judged where it ends up, not where it was drawn', () => {
  // The chat is drawn with its rows at the top and then scrolled to the bottom in the same task. The observer reports once,
  // after that task, so only the rows at the bottom report as on screen.
  const s = load();
  const rows = [makeEl('div'), makeEl('div'), makeEl('div')];
  const seen = [];
  rows.forEach((r, i) => s.A.onScreen(r, () => seen.push(i)));
  const io = s.observers[0];
  io.cb([{ target: rows[0], isIntersecting: false }, { target: rows[1], isIntersecting: false }, { target: rows[2], isIntersecting: true }]);
  assert.deepEqual(seen, [2]);
  assert.equal(io.watching.has(rows[0]), true, 'the rows at the top still wait for the scroll');
});

test('A.onScreen: an element a redraw left behind is dropped by the sweep, and nothing keeps the timer going', () => {
  const s = load({ now: { t: 0 } });
  const old = s.A.media.player(AUDIO);        // never attached: a redraw dropped it
  const io = s.observers[0];
  s.now.t = 1500;
  const fresh = s.A.media.player(VIDEO);
  fresh.isConnected = true;                    // on the page
  s.runTimers();
  assert.equal(io.watching.has(old), false, 'the old element is no longer watched');
  assert.equal(io.watching.has(fresh), true, 'the one on the page still waits');
  assert.deepEqual(s.timers, [], 'no sweep is left waiting for nothing');
});

test('A.onScreen: a young element that is not on the page yet is kept for a while', () => {
  const s = load({ now: { t: 0 } });
  const row = makeEl('div');                   // not connected, and only just registered
  s.A.onScreen(row, () => {});
  const io = s.observers[0];
  s.runTimers();                               // the first sweep, at once: the element is still young
  assert.equal(io.watching.has(row), true);
  assert.equal(s.timers.length, 1, 'one more look is scheduled');
  s.now.t = 1200;
  s.runTimers();
  assert.equal(io.watching.has(row), false, 'dropped on the later look');
});
