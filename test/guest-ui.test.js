'use strict';

// Guest UI tests: the render helpers of app/guest/guest.js (renderNode, safeHref) run under node against a small stub of the
// DOM. What is checked is what would reach the guest's page: doc text stays text, and a link or a picture comes out only when
// it is safe. The stub has no innerHTML at all, so any attempt to use it throws.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CHAT_OFF_TEXT, renderNode, safeHref, mergeChat, retryWait, clipSeconds, friendlyText, sendOffReason } = require('../app/guest/guest.js');

const SVG_NS = 'http://www.w3.org/2000/svg';
// A shared page token of the length the server makes (20 to 64 characters).
const TOKEN = 'AAAAAAAAAAAAAAAAAAAAAAAA';

/** A text node of the stub. */
class FakeText {
  constructor(data) {
    this.nodeType = 3;
    this.data = String(data);
  }

  get textContent() {
    return this.data;
  }
}

/** An element of the stub: its children, attributes, classes and style. */
class FakeEl {
  constructor(tag) {
    this.nodeType = 1;
    this.tag = String(tag).toLowerCase();
    this.childNodes = [];
    this.attrs = new Map();
    this.style = {};
    this.disabled = false;
    this.checked = false;
    const classes = new Set();
    this.classList = {
      add: (c) => classes.add(c),
      contains: (c) => classes.has(c),
    };
  }

  appendChild(child) {
    this.childNodes.push(child);
    return child;
  }

  setAttribute(name, value) {
    this.attrs.set(name, String(value));
  }

  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }

  get textContent() {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  get innerHTML() {
    throw new Error('innerHTML is not used by the guest page');
  }

  set innerHTML(_value) {
    throw new Error('innerHTML is not used by the guest page');
  }

  /** Every element at or under this one that the test accepts, in document order. */
  findAll(pred, out = []) {
    if (pred(this)) out.push(this);
    for (const c of this.childNodes) {
      if (c instanceof FakeEl) c.findAll(pred, out);
    }
    return out;
  }
}

/** The document stub the render helpers are given. */
const fakeDoc = {
  createElement: (tag) => new FakeEl(tag),
  createElementNS: (ns, tag) => {
    const el = new FakeEl(tag);
    el.ns = ns;
    return el;
  },
  createTextNode: (s) => new FakeText(s),
};

/** A paragraph node with the given text pieces. */
function para(...pieces) {
  return { type: 'paragraph', content: pieces };
}

/** A text piece with optional marks. */
function txt(text, ...marks) {
  return { type: 'text', text, marks: marks.map((m) => (typeof m === 'string' ? { type: m } : m)) };
}

const anchorsIn = (el) => el.findAll((e) => e.tag === 'a');
const tagsIn = (el) => el.findAll(() => true).map((e) => e.tag);

test('a script in a paragraph stays text and makes no element', () => {
  const el = renderNode(para(txt('<script>alert(1)</script>')), fakeDoc);
  assert.equal(el.tag, 'p');
  assert.equal(el.textContent, '<script>alert(1)</script>');
  assert.deepEqual(tagsIn(el), ['p']);
});

test('an unknown block type shows its text, never its markup', () => {
  const el = renderNode({ type: 'mystery', content: [txt('<img src=x onerror=alert(1)>')] }, fakeDoc);
  assert.equal(el.tag, 'p');
  assert.equal(el.textContent, '<img src=x onerror=alert(1)>');
  assert.deepEqual(tagsIn(el), ['p']);
});

test('a non-object gives null', () => {
  assert.equal(renderNode(null, fakeDoc), null);
  assert.equal(renderNode('<b>x</b>', fakeDoc), null);
  assert.equal(renderNode([], fakeDoc), null);
});

test('marks wrap the text: bold, italic, strike, code and a hex highlight', () => {
  const el = renderNode(para(txt('a', 'bold', 'italic', 'strike', 'code', { type: 'highlight', attrs: { color: '#ffaa00' } })), fakeDoc);
  const mark = el.findAll((e) => e.tag === 'mark')[0];
  assert.ok(mark, 'a highlight makes a mark element');
  assert.equal(mark.style.backgroundColor, '#ffaa00');
  assert.equal(el.textContent, 'a');
  for (const tag of ['strong', 'em', 's', 'code']) assert.equal(el.findAll((e) => e.tag === tag).length, 1, tag);
});

test('a highlight colour that is not hex is dropped, and so is any attribute in it', () => {
  const el = renderNode(para(txt('x', { type: 'highlight', attrs: { color: 'red" onmouseover="alert(1)' } })), fakeDoc);
  const mark = el.findAll((e) => e.tag === 'mark')[0];
  assert.ok(mark);
  assert.equal(mark.style.backgroundColor, undefined);
  assert.equal(mark.getAttribute('onmouseover'), null);
});

test('a javascript: page link is never an anchor; its text shows muted', () => {
  const el = renderNode(para(txt('click', { type: 'pageLink', attrs: { href: 'javascript:alert(1)', name: 'x' } })), fakeDoc);
  assert.equal(anchorsIn(el).length, 0);
  assert.equal(el.textContent, 'click');
  assert.equal(el.findAll((e) => e.tag === 'span' && e.classList.contains('g-muted')).length, 1);
});

test('an owner link (the secret /v/ address) is never an anchor', () => {
  const el = renderNode(para(txt('secret', { type: 'pageLink', attrs: { href: 'https://pages.wrappit.dev/v/abcdefghijklmnopqrstuvwx' } })), fakeDoc);
  assert.equal(anchorsIn(el).length, 0);
  assert.equal(el.textContent, 'secret');
});

test('a link to another host is never an anchor', () => {
  const el = renderNode(para(txt('evil', { type: 'pageLink', attrs: { href: 'https://evil.example/' + TOKEN } })), fakeDoc);
  assert.equal(anchorsIn(el).length, 0);
});

test('a shared page link is an anchor that opens in a new tab without a referrer or opener', () => {
  const href = `https://pages.wrappit.dev/${TOKEN}/`;
  const el = renderNode(para(txt('the plan', { type: 'pageLink', attrs: { href, name: 'plan' } })), fakeDoc);
  const [a] = anchorsIn(el);
  assert.ok(a);
  assert.equal(a.getAttribute('href'), href);
  assert.equal(a.getAttribute('target'), '_blank');
  assert.equal(a.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(a.textContent, 'the plan');
});

test('a blocked page reference shows muted text and no link', () => {
  const el = renderNode(para(txt('the owner hasn’t shared this page yet', 'pageBlocked')), fakeDoc);
  assert.equal(anchorsIn(el).length, 0);
  assert.equal(el.findAll((e) => e.tag === 'span' && e.classList.contains('g-muted')).length, 1);
});

test('safeHref passes only the shared read-only page address', () => {
  assert.equal(safeHref(`https://pages.wrappit.dev/${TOKEN}`), `https://pages.wrappit.dev/${TOKEN}`);
  assert.equal(safeHref(`https://pages.wrappit.dev/${TOKEN}/`), `https://pages.wrappit.dev/${TOKEN}/`);
  const bad = [
    null, undefined, 42, {}, '',
    'javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,hi', 'vbscript:x', 'file:///etc/passwd',
    `http://pages.wrappit.dev/${TOKEN}/`,
    `https://pages.wrappit.dev.evil.example/${TOKEN}/`,
    `https://evil.example/pages.wrappit.dev/${TOKEN}`,
    `https://user@pages.wrappit.dev/${TOKEN}/`,
    `https://pages.wrappit.dev:8443/${TOKEN}/`,
    `https://pages.wrappit.dev/${TOKEN}/?x=1`,
    `https://pages.wrappit.dev/${TOKEN}/#frag`,
    'https://pages.wrappit.dev/v/' + TOKEN,
    'https://pages.wrappit.dev/short/',
    `https://pages.wrappit.dev/${TOKEN}/extra`,
    `https://pages.wrappit.dev/${'A'.repeat(65)}/`,
    `https://pages.wrappit.dev/${TOKEN}/ `,
    ` https://pages.wrappit.dev/${TOKEN}/`,
    `https://pages.wrappit.dev/${TOKEN}\n`,
    `https://pages.wrappit.dev/${'A'.repeat(200)}/`,
    `https://wrappit.dev/${TOKEN}/`,
    `https://www.wrappit.dev/${TOKEN}/`,
    `https://sub.pages.wrappit.dev/${TOKEN}/`,
  ];
  for (const v of bad) assert.equal(safeHref(v), null, String(v));
});

test('a picture gets its attributes as plain values and no src, handler or script', () => {
  const el = renderNode({
    type: 'docImage',
    attrs: { asset: 'asset-0123456789ab', alt: '" onerror="alert(1)', w: 200, h: 100 },
  }, fakeDoc);
  const img = el.findAll((e) => e.tag === 'img')[0];
  assert.ok(img);
  assert.equal(img.getAttribute('alt'), '" onerror="alert(1)');
  assert.equal(img.getAttribute('onerror'), null);
  assert.equal(img.getAttribute('src'), null, 'the page fills in the bytes itself');
  assert.equal(img.getAttribute('data-asset'), 'asset-0123456789ab');
  assert.equal(img.getAttribute('width'), '200');
  assert.equal(img.getAttribute('height'), '100');
  assert.equal(el.findAll((e) => e.tag === 'script').length, 0);
});

test('strokes draw as SVG shapes; a stroke with a bad colour is left out', () => {
  const el = renderNode({
    type: 'docImage',
    attrs: {
      asset: 'asset-0123456789ab', alt: '', w: 100, h: 50,
      strokes: [
        { k: 'pen', c: '#d64a1f', w: 0.01, p: [[0.1, 0.2], [0.3, 0.4]] },
        { k: 'pen', c: 'javascript:alert(1)', w: 0.01, p: [[0.1, 0.2]] },
        { k: 'rect', c: '#2d8fb0', w: 0.02, r: [0.1, 0.1, 0.5, 0.5] },
      ],
    },
  }, fakeDoc);
  const svg = el.findAll((e) => e.tag === 'svg')[0];
  assert.ok(svg, 'the strokes make an svg');
  assert.equal(svg.ns, SVG_NS);
  const shapes = svg.findAll((e) => e.tag !== 'svg').map((e) => e.tag);
  assert.deepEqual(shapes, ['polyline', 'rect']);
  assert.equal(svg.findAll((e) => e.getAttribute('stroke') === 'javascript:alert(1)').length, 0);
});

test('a video or a folder link shows the guest note and no player', () => {
  for (const type of ['video', 'folderLink']) {
    const el = renderNode({ type, attrs: { asset: 'asset-0123456789ab' } }, fakeDoc);
    assert.equal(el.tag, 'p');
    assert.equal(el.textContent, '[not shown to guests]');
    assert.deepEqual(tagsIn(el), ['p']);
  }
});

test('a heading takes its level from 1 to 3, and tags never come from the text', () => {
  const h = renderNode({ type: 'heading', attrs: { level: 2 }, content: [txt('<h1>Hi</h1>')] }, fakeDoc);
  assert.equal(h.tag, 'h2');
  assert.equal(h.textContent, '<h1>Hi</h1>');
  assert.equal(renderNode({ type: 'heading', attrs: { level: 9 }, content: [txt('x')] }, fakeDoc).tag, 'h3');
  assert.equal(renderNode({ type: 'heading', attrs: { level: 0 }, content: [txt('x')] }, fakeDoc).tag, 'h1');
  assert.equal(renderNode({ type: 'heading', content: [txt('x')] }, fakeDoc).tag, 'h2');
});

test('a bullet list and an ordered list keep their items as list items', () => {
  const item = (t) => ({ type: 'listItem', content: [para(txt(t))] });
  const ul = renderNode({ type: 'bulletList', content: [item('one'), item('<two>')] }, fakeDoc);
  assert.equal(ul.tag, 'ul');
  assert.equal(ul.findAll((e) => e.tag === 'li').length, 2);
  assert.equal(ul.textContent, 'one<two>');
  const ol = renderNode({ type: 'orderedList', content: [item('a')] }, fakeDoc);
  assert.equal(ol.tag, 'ol');
});

test('a task list shows a disabled checkbox with the ticked state', () => {
  const el = renderNode({
    type: 'taskList',
    content: [
      { type: 'taskItem', attrs: { checked: true }, content: [para(txt('done'))] },
      { type: 'taskItem', attrs: { checked: false }, content: [para(txt('todo'))] },
    ],
  }, fakeDoc);
  const boxes = el.findAll((e) => e.tag === 'input');
  assert.equal(boxes.length, 2);
  for (const b of boxes) {
    assert.equal(b.getAttribute('type'), 'checkbox');
    assert.equal(b.disabled, true);
  }
  assert.equal(boxes[0].checked, true);
  assert.equal(boxes[1].checked, false);
  assert.equal(el.textContent, 'donetodo');
});

test('a table makes cells, and a header cell is a th', () => {
  const el = renderNode({
    type: 'table',
    content: [
      { type: 'tableRow', content: [{ type: 'tableHeader', content: [para(txt('h'))] }] },
      { type: 'tableRow', content: [{ type: 'tableCell', content: [para(txt('<b>c</b>'))] }] },
    ],
  }, fakeDoc);
  assert.equal(el.findAll((e) => e.tag === 'th').length, 1);
  assert.equal(el.findAll((e) => e.tag === 'td').length, 1);
  assert.equal(el.findAll((e) => e.tag === 'td')[0].textContent, '<b>c</b>');
  assert.equal(el.findAll((e) => e.tag === 'b').length, 0);
});

test('a code block keeps its text as text inside pre and code', () => {
  const el = renderNode({ type: 'codeBlock', content: [{ type: 'text', text: 'if (a < b) { x(); }' }] }, fakeDoc);
  assert.equal(el.tag, 'pre');
  assert.equal(el.findAll((e) => e.tag === 'code').length, 1);
  assert.equal(el.textContent, 'if (a < b) { x(); }');
});

test('a rule and a quote render; the quote holds its paragraphs', () => {
  assert.equal(renderNode({ type: 'horizontalRule' }, fakeDoc).tag, 'hr');
  const q = renderNode({ type: 'blockquote', content: [para(txt('quoted'))] }, fakeDoc);
  assert.equal(q.tag, 'blockquote');
  assert.equal(q.findAll((e) => e.tag === 'p').length, 1);
});

test('a hard break inside a paragraph is a br', () => {
  const el = renderNode({ type: 'paragraph', content: [txt('a'), { type: 'hardBreak' }, txt('b')] }, fakeDoc);
  assert.equal(el.findAll((e) => e.tag === 'br').length, 1);
  assert.equal(el.textContent, 'ab');
});

test('the module exports only the helpers it promises', () => {
  const mod = require('../app/guest/guest.js');
  assert.deepEqual(Object.keys(mod).sort(), [
    'CHAT_OFF_TEXT', 'clipSeconds', 'friendlyText', 'mergeChat', 'renderNode', 'retryWait', 'safeHref', 'sendOffReason',
  ]);
});

test('the chat-off sentence is the one the server sends', () => {
  assert.equal(CHAT_OFF_TEXT, 'Chat is off. The owner can turn it on. You can still leave a sticky note with the Note button.');
});

test('sendOffReason: nothing to say for an empty or a normal note, else the one reason, in plain words', () => {
  const base = { len: 10, max: 1000, waitSecs: 0, paused: false, stopped: false };
  assert.equal(sendOffReason(base), '');
  assert.equal(sendOffReason({ ...base, len: 0 }), '');
  assert.match(sendOffReason({ ...base, len: 1001 }), /^This note is over 1000 characters\. Shorten it to send\.$/);
  assert.match(sendOffReason({ ...base, waitSecs: 5 }), /^Notes are coming in too fast\. Send comes back in 5 seconds\.$/);
  assert.match(sendOffReason({ ...base, waitSecs: 120 }), /in 2 minutes\.$/);
  assert.match(sendOffReason({ ...base, paused: true }), /^The owner has paused your access for now\./);
  assert.match(sendOffReason({ ...base, stopped: true }), /^This invite link has expired or was revoked\. Ask the owner for a new link\.$/);
  // The ended link wins over everything else; a pause wins over a long note.
  assert.match(sendOffReason({ ...base, stopped: true, paused: true, len: 2000 }), /expired/);
  assert.match(sendOffReason({ ...base, paused: true, len: 2000 }), /paused/);
});

test('retryWait takes the JSON body retryAfter first, then the Retry-After header, then 5', () => {
  assert.equal(retryWait({ body: { retryAfter: 42.2 }, retryAfter: 9 }), 43);
  assert.equal(retryWait({ body: { message: 'x' }, retryAfter: 9 }), 9);
  assert.equal(retryWait({ body: null, retryAfter: 0 }), 5);
  assert.equal(retryWait({ body: { retryAfter: -3 }, retryAfter: 0 }), 5);
  assert.equal(retryWait({}), 5);
});

test('clipSeconds counts a dictation clip down from 60 to 0 and never below', () => {
  const start = 1_000_000;
  assert.equal(clipSeconds(start, start, 60000), 60);
  assert.equal(clipSeconds(start, start + 1, 60000), 60);
  assert.equal(clipSeconds(start, start + 1000, 60000), 59);
  assert.equal(clipSeconds(start, start + 59500, 60000), 1);
  assert.equal(clipSeconds(start, start + 60000, 60000), 0);
  assert.equal(clipSeconds(start, start + 90000, 60000), 0);
});

test('mergeChat adds only messages it has not seen, in number order, and keeps the last number', () => {
  const m = (n, role = 'guest') => ({ n, role, text: 't' + n, ts: '2026-11-06T00:00:00Z' });
  let s = { list: [], last: 0 };
  s = mergeChat(s, [m(2), m(1)]);
  assert.deepEqual(s.list.map((x) => x.n), [1, 2]);
  assert.equal(s.last, 2);
  s = mergeChat(s, [m(2), m(3, 'pm')]);
  assert.deepEqual(s.list.map((x) => x.n), [1, 2, 3]);
  assert.equal(s.last, 3);
  assert.equal(s.list[2].role, 'pm');
  s = mergeChat(s, []);
  assert.equal(s.list.length, 3);
});

test('mergeChat keeps the newest 100 messages and does not change the state it was given', () => {
  const incoming = [];
  for (let n = 1; n <= 130; n += 1) incoming.push({ n, role: 'guest', text: 'x' });
  const before = { list: [], last: 0 };
  const after = mergeChat(before, incoming);
  assert.equal(after.list.length, 100);
  assert.equal(after.list[0].n, 31);
  assert.equal(after.last, 130);
  assert.deepEqual(before, { list: [], last: 0 });
});

test('mergeChat skips anything that is not a numbered message', () => {
  const s = mergeChat({ list: [], last: 0 }, [null, 'x', { text: 'no number' }, { n: 'a' }, { n: 1, text: 'ok' }]);
  assert.deepEqual(s.list, [{ n: 1, text: 'ok' }]);
  assert.equal(mergeChat({ list: [], last: 0 }, 'not a list').last, 0);
});

test('friendlyText shows the server message as it is, else the fallback', () => {
  assert.equal(friendlyText({ body: { error: 'x', message: 'Slow down <b>now</b>.' } }, 'fallback'), 'Slow down <b>now</b>.');
  assert.equal(friendlyText({ body: { message: '' } }, 'fallback'), 'fallback');
  assert.equal(friendlyText({ body: null }, 'fallback'), 'fallback');
  assert.equal(friendlyText(undefined, 'fallback'), 'fallback');
});
