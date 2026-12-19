'use strict';
// Enter in the chat boxes (app/renderer/util.js: A.touchInput and A.enterSends). On a desktop Enter sends and Shift+Enter makes a
// new line. On a phone or tablet Enter makes a new line, and only the Send button sends. util.js runs in a node:vm context with a
// stub window and navigator, so each device (a coarse pointer, a mobile user agent, the mobile flag, a narrow desktop window) is
// set here, and the answer is read again at each key press. The phone and desktop keys are also checked in a browser, in
// test/e2e/web.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RENDERER = path.join(__dirname, '..', 'app', 'renderer');
const read = (name) => fs.readFileSync(path.join(RENDERER, name), 'utf8');

const DESKTOP_CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const DESKTOP_ELECTRON = DESKTOP_CHROME + ' Electron/38.8.6 Anvil/0.1.0';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const IPAD = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

// The device the page sees. env is changed by a test between key presses; the stub reads it each time it is asked.
function load(env = {}) {
  const dev = { ua: DESKTOP_CHROME, mobileFlag: undefined, coarse: false, width: 1280, ...env };
  const win = {
    innerWidth: dev.width,
    matchMedia: (q) => {
      let matches = false;
      if (q === '(pointer: coarse)') matches = dev.coarse;
      else if (q === '(max-width: 820px)') matches = dev.width <= 820;
      return { matches, media: q, addEventListener() {}, removeEventListener() {} };
    },
  };
  const nav = {};
  Object.defineProperty(nav, 'userAgent', { get: () => dev.ua });
  Object.defineProperty(nav, 'userAgentData', { get: () => (dev.mobileFlag === undefined ? undefined : { mobile: dev.mobileFlag }) });
  win.navigator = nav;
  const ctx = { window: win, document: {}, console, setTimeout, clearTimeout };
  vm.createContext(ctx);
  vm.runInContext(read('util.js'), ctx);
  return { A: ctx.window.A, dev };
}

// A key press as the chat box sees it. Only the fields the handler reads are set.
const key = (k, extra = {}) => ({ key: k, shiftKey: false, isComposing: false, ...extra });

test('a desktop browser: Enter sends, Shift+Enter does not, and an IME that is composing does not send', () => {
  const { A } = load({ ua: DESKTOP_CHROME });
  assert.equal(A.touchInput(), false, 'a desktop is not a touch device');
  assert.equal(A.enterSends(key('Enter')), true, 'Enter sends');
  assert.equal(A.enterSends(key('Enter', { shiftKey: true })), false, 'Shift+Enter is a new line');
  assert.equal(A.enterSends(key('Enter', { isComposing: true })), false, 'Enter while an IME composes is left to the IME');
  assert.equal(A.enterSends(key('a')), false, 'other keys do not send');
  assert.equal(A.enterSends(key('Escape')), false, 'Escape does not send');
});

test('the Electron desktop app is a desktop: Enter sends', () => {
  const { A } = load({ ua: DESKTOP_ELECTRON });
  assert.equal(A.touchInput(), false);
  assert.equal(A.enterSends(key('Enter')), true);
});

test('a narrow desktop window keeps the desktop keys: the width is not asked, so Enter still sends', () => {
  const { A } = load({ ua: DESKTOP_CHROME, width: 390 });
  assert.equal(A.touchInput(), false, 'a 390 px window with a mouse is not a phone');
  assert.equal(A.enterSends(key('Enter')), true);
  assert.equal(A.enterSends(key('Enter', { shiftKey: true })), false);
});

test('a phone whose browser names a mobile user agent: Enter makes a new line and nothing sends', () => {
  for (const ua of [IPHONE, ANDROID, IPAD]) {
    const { A } = load({ ua, width: 390, coarse: true });
    assert.equal(A.touchInput(), true, 'touch: ' + ua.slice(0, 30));
    assert.equal(A.enterSends(key('Enter')), false, 'Enter is a new line: ' + ua.slice(0, 30));
    assert.equal(A.enterSends(key('Enter', { shiftKey: true })), false);
  }
});

test('a browser that reports itself as mobile in navigator.userAgentData is a touch device', () => {
  const { A } = load({ ua: DESKTOP_CHROME, mobileFlag: true });
  assert.equal(A.touchInput(), true);
  assert.equal(A.enterSends(key('Enter')), false);
});

test('a coarse main pointer alone (a touch screen with a desktop user agent) is a touch device', () => {
  const { A } = load({ ua: DESKTOP_CHROME, coarse: true });
  assert.equal(A.touchInput(), true);
  assert.equal(A.enterSends(key('Enter')), false);
});

test('the answer is read at each key press: a device that changes is right on the next press', () => {
  const { A, dev } = load({ ua: DESKTOP_CHROME });
  assert.equal(A.enterSends(key('Enter')), true, 'first press: desktop');
  dev.coarse = true;
  assert.equal(A.enterSends(key('Enter')), false, 'the pointer became coarse: no send');
  dev.coarse = false;
  assert.equal(A.enterSends(key('Enter')), true, 'back to a mouse: sends again');
});

test('the chat boxes use the shared helper, and their own old Enter test is gone', () => {
  // Each composer that sends on Enter calls A.enterSends, so one rule covers them all.
  const counts = { 'pm.js': 1, 'docview.js': 2, 'terminals.js': 1 };
  for (const [file, n] of Object.entries(counts)) {
    const src = read(file);
    assert.equal(src.split('A.enterSends(e)').length - 1, n, file + ' calls A.enterSends(e) ' + n + ' time(s)');
    assert.ok(!/e\.key === 'Enter' && !e\.shiftKey/.test(src), file + ' still has a plain Enter test');
  }
});
