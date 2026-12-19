'use strict';
// Tests for app/context-menu.js: the right-click menu's items for each kind of click. Pure function, no Electron.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { contextMenuItems } = require('../app/context-menu.js');

const NO_FLAGS = { canCut: false, canCopy: false, canPaste: false, canSelectAll: false };
const ALL_FLAGS = { canCut: true, canCopy: true, canPaste: true, canSelectAll: true };

// Checks the list never starts or ends with a separator and never has two in a row.
function assertTidySeparators(items) {
  if (items.length === 0) return;
  assert.ok(!items[0].separator, 'no leading separator');
  assert.ok(!items[items.length - 1].separator, 'no trailing separator');
  for (let i = 1; i < items.length; i++) {
    assert.ok(!(items[i].separator && items[i - 1].separator), 'no doubled separator');
  }
}

test('editable field: cut, copy, paste, separator, select all, enabled from editFlags', () => {
  const items = contextMenuItems({ isEditable: true, editFlags: ALL_FLAGS });
  assert.deepStrictEqual(items, [
    { label: 'Cut', role: 'cut', enabled: true },
    { label: 'Copy', role: 'copy', enabled: true },
    { label: 'Paste', role: 'paste', enabled: true },
    { separator: true },
    { label: 'Select All', role: 'selectAll', enabled: true },
  ]);
});

test('editable field: items are shown but disabled when the flags say no', () => {
  const items = contextMenuItems({ isEditable: true, editFlags: { canCut: false, canCopy: true, canPaste: false, canSelectAll: false } });
  assert.equal(items.find((i) => i.role === 'cut').enabled, false);
  assert.equal(items.find((i) => i.role === 'copy').enabled, true);
  assert.equal(items.find((i) => i.role === 'paste').enabled, false);
  assert.equal(items.find((i) => i.role === 'selectAll').enabled, false);
  assert.equal(items.length, 5);
});

test('editable field with no flags at all still lists every item, all disabled', () => {
  const items = contextMenuItems({ isEditable: true, editFlags: NO_FLAGS });
  const real = items.filter((i) => !i.separator);
  assert.equal(real.length, 4);
  assert.ok(real.every((i) => i.enabled === false));
});

test('selected text on a page: copy and select all only, no cut or paste', () => {
  const items = contextMenuItems({ isEditable: false, selectionText: 'hello', editFlags: ALL_FLAGS });
  assert.deepStrictEqual(items, [
    { label: 'Copy', role: 'copy', enabled: true },
    { label: 'Select All', role: 'selectAll', enabled: true },
  ]);
  assert.ok(!items.some((i) => i.role === 'cut' || i.role === 'paste'));
});

test('selected text on a page: copy follows canCopy', () => {
  const items = contextMenuItems({ isEditable: false, selectionText: 'hello', editFlags: NO_FLAGS });
  assert.equal(items[0].enabled, false);
  assert.equal(items[1].enabled, false);
});

test('image: copy image and save image with their action names', () => {
  const items = contextMenuItems({ mediaType: 'image', srcURL: 'https://example.com/a.png' });
  assert.deepStrictEqual(items, [
    { label: 'Copy Image', action: 'copyImage', enabled: true },
    { label: 'Save Image', action: 'saveImage', enabled: true },
  ]);
});

test('image without a source address shows no image items', () => {
  assert.deepStrictEqual(contextMenuItems({ mediaType: 'image', srcURL: '' }), []);
});

test('link: copy link only', () => {
  const items = contextMenuItems({ linkURL: 'https://example.com/page' });
  assert.deepStrictEqual(items, [{ label: 'Copy Link', action: 'copyLink', enabled: true }]);
});

test('image and link together: a separator between the two groups', () => {
  const items = contextMenuItems({ mediaType: 'image', srcURL: 'https://example.com/a.png', linkURL: 'https://example.com/' });
  assert.deepStrictEqual(items, [
    { label: 'Copy Image', action: 'copyImage', enabled: true },
    { label: 'Save Image', action: 'saveImage', enabled: true },
    { separator: true },
    { label: 'Copy Link', action: 'copyLink', enabled: true },
  ]);
});

test('selected text and a link together: a separator between the two groups', () => {
  const items = contextMenuItems({ isEditable: false, selectionText: 'hi', linkURL: 'https://example.com/', editFlags: ALL_FLAGS });
  assert.equal(items[items.length - 2].separator, true);
  assert.equal(items[items.length - 1].action, 'copyLink');
});

test('nothing to show returns an empty list', () => {
  assert.deepStrictEqual(contextMenuItems({ isEditable: false, mediaType: 'none', selectionText: '', linkURL: '' }), []);
  assert.deepStrictEqual(contextMenuItems({}), []);
  assert.deepStrictEqual(contextMenuItems(undefined), []);
});

test('selection with an empty selectionText returns an empty list', () => {
  assert.deepStrictEqual(contextMenuItems({ isEditable: false, selectionText: '', editFlags: ALL_FLAGS }), []);
});

test('no leading or trailing separators, and no doubled separators, for any mix', () => {
  const cases = [
    { isEditable: true, editFlags: ALL_FLAGS },
    { isEditable: false, selectionText: 'x', editFlags: ALL_FLAGS },
    { mediaType: 'image', srcURL: 'https://e.com/a.png' },
    { linkURL: 'https://e.com/' },
    { mediaType: 'image', srcURL: 'https://e.com/a.png', linkURL: 'https://e.com/' },
    { isEditable: true, editFlags: NO_FLAGS, mediaType: 'image', srcURL: 'https://e.com/a.png', linkURL: 'https://e.com/' },
    {},
  ];
  for (const params of cases) assertTidySeparators(contextMenuItems(params));
});
