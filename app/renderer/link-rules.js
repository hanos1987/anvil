'use strict';
// Anvil link rules: decides which addresses count as web links and finds the plain web addresses inside a piece of text.
// It works in two places: the renderer loads it as a plain script (window.AnvilLinkRules), and the main process and the
// tests load it with require(). Only http and https addresses ever pass, so nothing else is ever opened.
(function (root) {
  // The three answers for a link click: 'ask' shows the popup, 'tab' opens the Anvil website tab, 'browser' the default browser.
  const LINK_CHOICES = ['ask', 'tab', 'browser'];
  const DEFAULT_LINK_CHOICE = 'ask';

  // Characters that end a plain web address in text. Quotes and the brace-like characters are never part of a link here.
  const URL_RUN = /https?:\/\/[^\s<>"`'{}|\\]+/g;
  // Punctuation that is usually the sentence's, not the link's, when it comes last.
  const TRAILING_PUNCTUATION = '.,;:!?';
  const CLOSERS = { ')': '(', ']': '[' };

  // True only for a string that parses as a URL with an http or https scheme and a host name.
  // Everything else (javascript:, file:, data:, mailto:, ftp:, bare text, empty, non-strings) is false. Never throws.
  function isWebUrl(s) {
    if (typeof s !== 'string') return false;
    try {
      const u = new URL(s);
      return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== '';
    } catch {
      return false;
    }
  }

  // Counts how many times a character appears in a string.
  function countOf(text, ch) {
    return text.split(ch).length - 1;
  }

  // Removes the trailing punctuation a sentence puts after a link. A closing bracket goes only when it has no opening partner in the link.
  function trimLink(raw) {
    let url = raw;
    for (;;) {
      const last = url.slice(-1);
      if (TRAILING_PUNCTUATION.includes(last)) {
        url = url.slice(0, -1);
      } else if (CLOSERS[last] && countOf(url, last) > countOf(url, CLOSERS[last])) {
        url = url.slice(0, -1);
      } else {
        return url;
      }
    }
  }

  // Finds the plain web addresses in a text. Returns [{ start, end, url }], where start is the first character and end is just past the last one,
  // both counted in the original text. Returns [] for anything that is not a string.
  function findUrls(text) {
    if (typeof text !== 'string') return [];
    const found = [];
    for (const m of text.matchAll(URL_RUN)) {
      const url = trimLink(m[0]);
      if (!isWebUrl(url)) continue;
      found.push({ start: m.index, end: m.index + url.length, url });
    }
    return found;
  }

  // True when v is one of LINK_CHOICES ('ask', 'tab' or 'browser').
  function isLinkChoice(v) {
    return LINK_CHOICES.includes(v);
  }

  const api = { isWebUrl, findUrls, LINK_CHOICES, DEFAULT_LINK_CHOICE, isLinkChoice };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AnvilLinkRules = api;
})(typeof window !== 'undefined' ? window : globalThis);
