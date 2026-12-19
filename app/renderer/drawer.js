'use strict';
// Anvil renderer: the drawer. It holds the project list, the to-dos and the agents, and slides in from the left,
// under the top bar, over the tabs and the chat. The menu button opens and closes it, and it starts closed on every
// launch. A tap on the dimmed backdrop, Escape, a click on an agent or a doc (its tab opens) or a dialog opening closes it.
// Picking a project does not close it: the drawer then shows that project's to-dos and agents. Folding a group
// does not close it either. A.drawer exposes open, close, toggle and isOpen.
(function (A) {
  let shown = false;

  // Opens or closes the drawer, and keeps the menu button, the backdrop, aria-hidden and the class on #app in step.
  // Closing while focus is inside the drawer moves focus to the menu button, because a hidden drawer cannot hold focus.
  function set(on) {
    shown = on;
    const drawer = A.$('#drawer');
    if (!on && drawer.contains(document.activeElement)) A.$('#btn-menu').focus();
    A.$('#app').classList.toggle('drawer-open', on);
    drawer.setAttribute('aria-hidden', String(!on));
    A.$('#btn-menu').setAttribute('aria-expanded', String(on));
    A.$('#drawer-backdrop').classList.toggle('hidden', !on);
  }

  A.drawer = {
    open: () => set(true),
    close: () => set(false),
    toggle: () => set(!shown),
    isOpen: () => shown,
  };

  document.addEventListener('DOMContentLoaded', () => {
    const menu = A.$('#btn-menu');
    menu.append(A.icon('menu', 22));
    menu.addEventListener('click', () => set(!shown));
    A.$('#drawer-backdrop').addEventListener('click', () => set(false));
    // A click on an agent card opens its tab (agents.js does that), and the drawer has done its job. Clicks on
    // the project rows and the fold chevrons do not come here, so they leave the drawer open.
    A.$('#agent-list').addEventListener('click', (e) => { if (e.target.closest('.agent-card')) set(false); });
    // A click on a doc row opens its tab (docs.js does that), so the drawer closes too. A trash click does the same, and its dialog closes it anyway.
    A.$('#doc-list').addEventListener('click', (e) => { if (e.target.closest('.doc-card')) set(false); });
    // A dialog opens on top of the page; close the drawer first so it never sits above a dialog.
    const modals = A.$('#modal-root');
    new MutationObserver(() => { if (shown && modals.children.length) set(false); }).observe(modals, { childList: true });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && shown) set(false); });
    set(false);
  });
})(window.A);
