'use strict';
// Anvil desktop: what the right-click menu shows. This file has no Electron in it on purpose: it turns Electron's
// context-menu params into a plain list of items, and main.js builds the real menu from that list. That keeps the
// rules testable without a running window.

// Each group is a set of related items. Groups are joined with a separator, and a group is never empty,
// so the list never starts or ends with a separator.
function contextMenuItems(params) {
  const p = params || {};
  const flags = p.editFlags || {};
  const groups = [];

  if (p.isEditable) {
    // A text field: the clipboard group, then Select All.
    groups.push([
      { label: 'Cut', role: 'cut', enabled: !!flags.canCut },
      { label: 'Copy', role: 'copy', enabled: !!flags.canCopy },
      { label: 'Paste', role: 'paste', enabled: !!flags.canPaste },
    ]);
    groups.push([{ label: 'Select All', role: 'selectAll', enabled: !!flags.canSelectAll }]);
  } else if (p.selectionText) {
    // Selected text on a page: only copying makes sense, never cutting or pasting.
    groups.push([
      { label: 'Copy', role: 'copy', enabled: !!flags.canCopy },
      { label: 'Select All', role: 'selectAll', enabled: !!flags.canSelectAll },
    ]);
  }

  // An image: copy the picture itself, or save it from its source address.
  if (p.mediaType === 'image' && p.srcURL) {
    groups.push([
      { label: 'Copy Image', action: 'copyImage', enabled: true },
      { label: 'Save Image', action: 'saveImage', enabled: true },
    ]);
  }

  // A link: copy its address.
  if (p.linkURL) groups.push([{ label: 'Copy Link', action: 'copyLink', enabled: true }]);

  const items = [];
  groups.forEach((group, i) => {
    if (i > 0) items.push({ separator: true });
    items.push(...group);
  });
  return items;
}

module.exports = { contextMenuItems };
