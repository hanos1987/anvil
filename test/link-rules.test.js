'use strict';
// Link rules tests: which addresses count as web links, and how plain web addresses are found in text.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isWebUrl, findUrls, LINK_CHOICES, DEFAULT_LINK_CHOICE, isLinkChoice } = require('../app/renderer/link-rules.js');

test('isWebUrl accepts http and https addresses', () => {
  assert.equal(isWebUrl('https://example.com'), true);
  assert.equal(isWebUrl('http://example.com/path?x=1#frag'), true);
});

test('isWebUrl rejects every other scheme and anything that is not a web address', () => {
  for (const s of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi', 'mailto:a@b.test', 'ftp://x.test/a', '', null, undefined, 42, 'example.com', 'https://']) {
    assert.equal(isWebUrl(s), false, String(s));
  }
});

test('findUrls finds two URLs with positions and strips the trailing period and comma', () => {
  const text = 'see https://a.test/x, and http://b.test/y.';
  const found = findUrls(text);
  assert.deepEqual(found, [
    { start: 4, end: 4 + 'https://a.test/x'.length, url: 'https://a.test/x' },
    { start: text.indexOf('http://b'), end: text.length - 1, url: 'http://b.test/y' },
  ]);
  for (const f of found) assert.equal(text.slice(f.start, f.end), f.url);
});

test('findUrls returns nothing for empty text and for non-strings', () => {
  assert.deepEqual(findUrls(''), []);
  assert.deepEqual(findUrls(null), []);
  assert.deepEqual(findUrls(undefined), []);
  assert.deepEqual(findUrls(['https://a.test']), []);
});

test('findUrls ignores javascript: and other non-web schemes', () => {
  assert.deepEqual(findUrls('javascript:alert(1)'), []);
  assert.deepEqual(findUrls('open file:///etc/passwd or mailto:a@b.test'), []);
});

test('findUrls keeps a query string and a fragment', () => {
  const text = 'read https://a.test/p?q=1&r=2#top now';
  const [only] = findUrls(text);
  assert.equal(only.url, 'https://a.test/p?q=1&r=2#top');
  assert.equal(text.slice(only.start, only.end), only.url);
});

test('findUrls stops at quotes, angle brackets and brace-like characters', () => {
  assert.deepEqual(findUrls('"https://a.test/x"').map((f) => f.url), ['https://a.test/x']);
  assert.deepEqual(findUrls('<https://a.test/y>').map((f) => f.url), ['https://a.test/y']);
  assert.deepEqual(findUrls('{https://a.test/z}').map((f) => f.url), ['https://a.test/z']);
});

test('findUrls keeps a closing bracket that has its opening partner and drops one that does not', () => {
  assert.deepEqual(findUrls('(see https://en.test/Wiki_(x))').map((f) => f.url), ['https://en.test/Wiki_(x)']);
  assert.deepEqual(findUrls('(see https://a.test/x)').map((f) => f.url), ['https://a.test/x']);
});

test('LINK_CHOICES, DEFAULT_LINK_CHOICE and isLinkChoice', () => {
  assert.deepEqual(LINK_CHOICES, ['ask', 'tab', 'browser']);
  assert.equal(DEFAULT_LINK_CHOICE, 'ask');
  for (const v of LINK_CHOICES) assert.equal(isLinkChoice(v), true, v);
  for (const v of ['', 'bogus', null, undefined, 3]) assert.equal(isLinkChoice(v), false, String(v));
});
