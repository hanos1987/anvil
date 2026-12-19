'use strict';
// Anvil renderer: the menu for a shared doc. Electron has no menu of its own for the page, so this one is the menu for
// right-click and long-press, in the browser too. A.docMenu.show(x, y, items, opts) draws it at a point and keeps it inside
// the window. The items come from docview.js: { act, label, disabled, onPick } buttons, { row: [...] } rows of colour dots
// and { sep: true } lines. Escape, a click outside, a scroll or a resize closes it; the arrow keys move between items.
(function (A) {
  let menu = null;     // the menu on screen, if any
  let restore = null;  // what to run when the menu closes with Escape (put the focus back on the editor)

  // Takes the menu off the screen and stops listening for the things that close it. refocus runs the restore step.
  function close(refocus) {
    if (!menu) return;
    const back = restore;
    menu.remove();
    menu = null;
    restore = null;
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onResize);
    if (refocus && back) back();
  }

  // A click or a tap outside the menu closes it. The click that opened it is not outside (the menu is not open yet).
  function onDown(e) {
    if (menu && !menu.contains(e.target)) close(false);
  }
  // Escape closes it and puts the focus back. Up and Down move between the items, Tab closes it.
  function onKey(e) {
    if (!menu) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === 'Tab') {
      close(true);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      move(e.key === 'ArrowDown' ? 1 : -1);
    }
  }
  // The page scrolling (not the menu itself) closes the menu, since the point it was opened at has moved.
  function onScroll(e) {
    if (menu && !menu.contains(e.target)) close(false);
  }
  function onResize() {
    close(false);
  }

  // Focus goes to the next or previous enabled item. From no item, Down starts at the first and Up at the last.
  function move(dir) {
    const items = [...menu.querySelectorAll('[role="menuitem"]:not([disabled])')];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement);
    const next = i < 0 ? (dir > 0 ? 0 : items.length - 1) : (i + dir + items.length) % items.length;
    items[next].focus();
  }

  // Moves the menu so it sits at the point, pulled in from the window's edges and up when it would run off the bottom.
  function place(x, y) {
    const w = menu.offsetWidth;
    const h = menu.offsetHeight;
    const left = Math.max(8, Math.min(x, window.innerWidth - w - 8));
    const top = y + h > window.innerHeight - 8 ? Math.max(8, window.innerHeight - h - 8) : Math.max(8, y);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }

  // Makes an item button run its action after the menu closes. The mouse-down is kept from taking the focus, so the editor
  // keeps its selection while the item is picked.
  function wire(b, it) {
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('click', () => {
      close(false);
      if (it.onPick) it.onPick();
    });
    return b;
  }

  // One item: a button with its words.
  function button(it) {
    const b = A.el('button', { class: 'doc-menu-item', type: 'button', role: 'menuitem', dataset: { act: it.act } },
      A.el('span', { class: 'doc-menu-text', text: it.label }));
    b.disabled = !!it.disabled;
    return wire(b, it);
  }

  // One colour dot of a row (the highlight colours). It has no words on it; its name is the label.
  function dot(it) {
    const b = A.el('button', {
      class: 'doc-menu-dot', type: 'button', role: 'menuitem', dataset: { act: it.act, color: it.colour },
      'aria-label': it.label, title: it.label, style: { background: it.colour },
    });
    return wire(b, it);
  }

  // Builds the menu from the items and shows it at the point. opts: { label, restore }.
  A.docMenu = {
    show(x, y, items, opts) {
      close(false);
      const o = opts || {};
      menu = A.el('div', { class: 'doc-menu', role: 'menu', 'aria-label': o.label || 'Menu' });
      restore = o.restore || null;
      for (const it of items) {
        if (it.sep) {
          menu.append(A.el('div', { class: 'doc-menu-sep', role: 'separator' }));
        } else if (it.row) {
          menu.append(A.el('div', { class: 'doc-menu-row', role: 'group', 'aria-label': it.label || 'Choose a colour' },
            it.label ? A.el('span', { class: 'doc-menu-label', text: it.label }) : null,
            it.row.map(dot)));
        } else {
          menu.append(button(it));
        }
      }
      document.body.append(menu);
      place(x, y);
      document.addEventListener('pointerdown', onDown, true);
      document.addEventListener('keydown', onKey, true);
      document.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', onResize);
      const first = menu.querySelector('[role="menuitem"]:not([disabled])');
      if (first) first.focus({ preventScroll: true });
    },
    close: () => close(false),
    isOpen: () => !!menu,
  };
})(window.A);
