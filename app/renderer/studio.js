'use strict';
// Anvil renderer: the Studio modes. A switcher in the top bar, right after the wordmark: Home · Game Studio · Studios v.
// Studios is a dropdown that holds Doc, Web, Image, 3D, Views, App and CAD (each a .mode-tab[data-mode] in its menu).
// Views is the live Iteration Viewer (iterations.js): it fills the workspace and has no PM chat beside it.
// Game Studio (studio-game.js) works on game projects in stages; like Views it has no PM chat beside it: its right pane lists
// the projects and the selected project's PM slot.
// Home is the tab bar and its views (#main), as always. Every other mode hides #main and shows the Studio workspace (#studio):
// a toolbar row, a left pane (Page, History, Commands), the center and a folded Media strip at the bottom. The Project Manager
// chat docks beside the workspace through A.docChat (the same PM view and conversation a doc shows, moved, never a second one).
// Wide it is a column on the right; on a phone (820 px and less) it is docChat's sheet, and the mode is picked from a <select> at
// the top of the drawer (the top bar has no switcher there, so it stays as it was). The select's Studios group is an <optgroup>.
// The mode is kept per device (A.local 'studio.mode') and comes back on load.
// While a Studio mode is on, the Home tab on show is put to rest (its view deactivated), so a doc there does not take the chat
// back. A tab the owner asks for (tabs.js T.activate) brings Home back first, through A.studio.leave().
// A mode that is built registers its own handler (A.studio.register; Web mode is studio-web.js): it fills the toolbar, the
// center, the left pane and the Media strip. A mode with no handler shows the center card saying when it comes.
// The PM's ui_set_pane and set_mode reach every open page over the websocket (app.js: studio.ui and studio.mode).
(function (A) {
  const MODES = [
    { id: 'home', name: 'Home' },
    { id: 'game', name: 'Game Studio' },
    { id: 'doc', name: 'Doc' },
    { id: 'web', name: 'Web' },
    { id: 'image', name: 'Image' },
    { id: '3d', name: '3D' },
    { id: 'views', name: 'Views' },
    { id: 'app', name: 'App' },
    { id: 'cad', name: 'CAD' },
  ];
  // App and CAD are placeholders for good (as in Studio); the others are built in later steps.
  const LATER = new Set(['app', 'cad']);
  const byId = new Map(MODES.map((m) => [m.id, m]));
  // The modes in the Studios dropdown (the others sit on the bar: Home and Game Studio).
  const GROUP = new Set(['doc', 'web', 'image', '3d', 'views', 'app', 'cad']);
  // The modes whose screen has no PM chat beside it: Views, and Game Studio (its right pane is the project list and PM slot).
  const NO_CHAT = new Set(['views', 'game']);

  let mode = 'home';
  let tabs = [], selects = [], main = null, studio = null, body = null;
  // The Studios dropdown: its button, its menu, and whether the menu is open.
  let studiosBtn = null, studiosMenu = null, menuOpen = false;
  // The handlers of the modes that are built, by mode id, and the one on show.
  const handlers = new Map();
  let current = null;
  // The left pane's tab that is on (page, history, commands), and whether a phone has the pane open.
  let pane = 'page';

  // The text in the center card for a Studio mode.
  const placeholder = (m) => (LATER.has(m.id) ? `${m.name} mode is coming later.` : `${m.name} mode arrives in a later step.`);
  // The menu's items: the Studios modes, in the menu's order.
  const menuItems = () => tabs.filter((t) => t.closest('#studios-menu'));

  // Marks the mode on the switcher: the tab that is on, the Studios button (named after its mode when one of its modes is on)
  // and the select's value. A menu item is a menuitemradio, so it is marked with aria-checked.
  function paint() {
    for (const t of tabs) {
      const on = t.dataset.mode === mode;
      if (t.closest('#studios-menu')) t.setAttribute('aria-checked', on ? 'true' : 'false');
      else {
        t.setAttribute('aria-selected', on ? 'true' : 'false');
        t.tabIndex = on ? 0 : -1;
      }
    }
    if (studiosBtn) {
      const inGroup = GROUP.has(mode);
      studiosBtn.classList.toggle('on', inGroup);
      studiosBtn.textContent = inGroup ? `Studios: ${byId.get(mode).name}` : 'Studios';
    }
    for (const s of selects) s.value = mode;
    document.documentElement.dataset.mode = mode;
  }

  // ---- the Studios dropdown ----------------------------------------------------------------------

  // Opens the menu, and with focusItem the item that is on (or the first) takes the focus.
  function openMenu(focusItem) {
    if (!studiosMenu) return;
    menuOpen = true;
    studiosMenu.classList.remove('hidden');
    studiosBtn.setAttribute('aria-expanded', 'true');
    if (focusItem) {
      const items = menuItems();
      const on = items.find((t) => t.dataset.mode === mode) || items[0];
      if (on) on.focus();
    }
  }
  // Closes the menu; refocus sends the focus back to the Studios button.
  function closeMenu(refocus) {
    if (!studiosMenu || !menuOpen) return;
    menuOpen = false;
    studiosMenu.classList.add('hidden');
    studiosBtn.setAttribute('aria-expanded', 'false');
    if (refocus) studiosBtn.focus();
  }

  // Fills the workspace for a Studio mode: the name in the toolbar, then the mode's handler, or the center card for a mode that
  // is not built yet. The handler on show before is told to leave first.
  function fill(m) {
    A.$('#studio-mode-name').textContent = m.name;
    const h = handlers.get(m.id) || null;
    if (current && current !== h) current.leave();
    current = h;
    A.$('#studio').dataset.mode = m.id;
    // The left pane's first tab is the mode's own (Page in Web mode, Image in Image mode, Outline in Game Studio).
    A.$('.studio-left-tab[data-pane="page"]').textContent = (h && h.pageLabel) || 'Page';
    A.$('.studio-card').classList.toggle('hidden', !!h);
    if (!h) {
      A.$('#studio-tools').textContent = '';
      A.$('#studio-card-title').textContent = m.name;
      A.$('#studio-card-text').textContent = placeholder(m);
    } else h.enter();
    renderLeft();
    renderMedia();
  }

  // The left pane's panel: what the mode's handler puts there for the tab that is on, or a line saying there is nothing yet.
  function renderLeft() {
    const panel = A.$('#studio-left-panel');
    if (current && current.left) current.left(pane, panel);
    else panel.textContent = 'Nothing here yet.';
  }

  // The Media strip's body: the mode's own (its assets, Upload and + Link), or a line saying what will be there.
  function renderMedia() {
    const mbody = A.$('#studio-media-body');
    if (current && current.media) current.media(mbody);
    else mbody.textContent = 'Pictures and links for this workspace will show here.';
  }

  // Puts the Home tab on show to rest and docks the chat beside the workspace. Called on the way in, and again whenever a tab
  // comes on show behind the workspace (the restore after the first snapshot, or a neighbour after a close), since a doc's
  // view takes the chat for itself when it is shown and a website or agent tab hides the PM view.
  // A chat that is already in place (in the workspace and on show) is left as it is.
  function dock() {
    const m = A.tabs.map.get(A.tabs.activeId);
    if (m && m.view.deactivate) m.view.deactivate();
    // The Views and Game Studio modes have no PM chat: a chat in the workspace goes back to the PM tab, and none is docked.
    if (NO_CHAT.has(mode)) {
      A.docChat.release(body);
      return;
    }
    const pm = document.getElementById('view-pm');
    if (pm && body.contains(pm) && !pm.classList.contains('hidden')) return;
    A.docChat.attach(body, null);
  }

  // Goes to a Studio mode. From Home the workspace comes on screen first, so the chat column is sized to its width.
  function enter(id) {
    const from = mode;
    mode = id;
    A.local.set('studio.mode', id);
    paint();
    fill(byId.get(id));
    if (from === 'home') {
      main.classList.add('hidden');
      studio.classList.remove('hidden');
    } else if (!NO_CHAT.has(from) && !NO_CHAT.has(id)) return;
    // Coming from or going to Views or Game Studio, the chat is docked (or taken out) again; between two other modes it stays.
    dock();
    A.tabs.reportView();
  }

  // Back to Home without showing a tab: the chat leaves the workspace and #main comes back. The caller shows a tab, which puts
  // the chat beside a doc again, or shows the PM view in its own tab.
  function leave() {
    if (mode === 'home') return;
    if (current) current.leave();
    current = null;
    mode = 'home';
    A.local.set('studio.mode', 'home');
    paint();
    studio.classList.add('hidden');
    main.classList.remove('hidden');
    A.docChat.release(body);
    A.tabs.reportView();
  }

  // An older server has no Iteration Viewer: the Views entry (its menu item and its drawer option) goes, and Views is left if on.
  function hideViews() {
    tabs = tabs.filter((t) => {
      if (t.dataset.mode !== 'views') return true;
      t.remove();
      return false;
    });
    for (const s of selects) {
      const o = s.querySelector('option[value="views"]');
      if (o) o.remove();
    }
    if (mode === 'views') setMode('home');
  }

  function setMode(id) {
    if (!byId.has(id) || id === mode) return;
    if (id !== 'home') { enter(id); return; }
    leave();
    // The tab that was on show before comes back as it was (a doc with its chat beside it).
    A.tabs.activate(A.tabs.activeId);
  }

  // A menu item's keys: the arrows move through the items (Home and End go to the ends), Escape closes the menu. Nothing is
  // picked by an arrow here; Enter or Space (a click) picks.
  function onMenuKey(e) {
    const items = menuItems();
    const i = items.indexOf(e.target);
    if (e.key === 'Escape') { e.preventDefault(); closeMenu(true); return; }
    let next = null;
    if (e.key === 'ArrowDown') next = (i + 1) % items.length;
    else if (e.key === 'ArrowUp') next = (i + items.length - 1) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    if (next === null || i < 0) return;
    e.preventDefault();
    items[next].focus();
  }

  // The arrow keys move along the bar (Home, Game Studio, Studios) and pick Home and Game Studio; the Studios button only takes
  // the focus (Down opens its menu). Home and End go to the ends. Escape closes an open menu.
  function onKey(e) {
    if (e.key === 'Escape' && menuOpen) { e.preventDefault(); closeMenu(true); return; }
    const ring = [...A.$('#mode-tabs').children];
    const i = ring.indexOf(e.target);
    if (i < 0) return;
    if (e.key === 'ArrowDown' && e.target === studiosBtn) { e.preventDefault(); openMenu(true); return; }
    let next = null;
    if (e.key === 'ArrowRight') next = (i + 1) % ring.length;
    else if (e.key === 'ArrowLeft') next = (i + ring.length - 1) % ring.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = ring.length - 1;
    if (next === null) return;
    e.preventDefault();
    ring[next].focus();
    if (ring[next].dataset.mode) setMode(ring[next].dataset.mode);
  }

  // The left pane's tabs (Page, History, Commands) pick what its panel shows. On a phone the panel is folded away so the center
  // has the screen: a tap on a tab opens it over the top of the center, and a tap on the tab that is on folds it again.
  function initLeft() {
    const left = [...document.querySelectorAll('.studio-left-tab')];
    const aside = A.$('.studio-left');
    for (const t of left) {
      t.addEventListener('click', () => {
        if (narrowMq.matches) aside.classList.toggle('open', !(aside.classList.contains('open') && pane === t.dataset.pane));
        pane = t.dataset.pane;
        for (const o of left) o.setAttribute('aria-selected', o === t ? 'true' : 'false');
        renderLeft();
      });
    }
  }
  const narrowMq = window.matchMedia('(max-width: 820px)');

  // Opens or folds the Media strip.
  function setMedia(open) {
    A.$('#studio-media-body').classList.toggle('hidden', !open);
    A.$('#studio-media-head').setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  // The Media strip folds and unfolds from its header. It starts folded each time.
  function initMedia() {
    const head = A.$('#studio-media-head');
    head.addEventListener('click', () => setMedia(A.$('#studio-media-body').classList.contains('hidden')));
  }

  // The PM's ui_set_pane (studio.ui): the left pane, the Media strip or the PM chat beside the workspace, opened or closed.
  function setPane(which, open) {
    if (which === 'media') setMedia(open);
    else if (which === 'left') {
      A.$('.studio-panes').classList.toggle('left-closed', !open);
      A.$('.studio-left').classList.toggle('open', open && narrowMq.matches);
    } else if (which === 'pm' && mode !== 'home' && !NO_CHAT.has(mode)) {
      if (open) A.docChat.show();
      else A.docChat.hide();
    }
  }

  A.studio = {
    get mode() { return mode; },
    setMode,
    leave,
    setPane,

    // A built mode's handler: { enter(), leave(), left(pane, panel), media(body), selected(), pageLabel }. enter fills the toolbar and the
    // center; left and media fill the left pane's panel and the Media strip (studio.js calls them again on refreshLeft and
    // refreshMedia); selected gives the element the owner is pointing at, for the PM (tabs.js viewContext), or ''.
    register(id, handler) {
      handlers.set(id, handler);
    },
    refreshLeft() { if (current) renderLeft(); },
    refreshMedia() { if (current) renderMedia(); },
    // The left pane's tab that is on.
    get pane() { return pane; },
    selected() { return current && current.selected ? current.selected() : ''; },

    // Called from app.js after the tabs are made (the PM view has to exist before the chat can dock). The saved mode comes back.
    init() {
      main = A.$('#main');
      studio = A.$('#studio');
      body = A.$('#studio-body');
      // The select at the top of the drawer: how a phone picks the mode (the top bar's row of tabs is for a desktop).
      selects = [A.$('#drawer-mode-select')];
      // Every mode on the bar and in the Studios menu. A pick in the menu closes it.
      tabs = [...document.querySelectorAll('#mode-switch .mode-tab[data-mode]')];
      for (const t of tabs) t.addEventListener('click', () => { setMode(t.dataset.mode); if (t.closest('#studios-menu')) closeMenu(true); });
      studiosBtn = A.$('#studios-btn');
      studiosMenu = A.$('#studios-menu');
      studiosBtn.addEventListener('click', () => (menuOpen ? closeMenu(false) : openMenu(false)));
      A.$('#mode-tabs').addEventListener('keydown', onKey);
      studiosMenu.addEventListener('keydown', onMenuKey);
      // A click outside the Studios button and its menu closes the menu. So does focus leaving it.
      document.addEventListener('pointerdown', (e) => {
        if (menuOpen && !studiosMenu.contains(e.target) && !studiosBtn.contains(e.target)) closeMenu(false);
      });
      studiosMenu.addEventListener('focusout', (e) => {
        if (menuOpen && !studiosMenu.contains(e.relatedTarget) && e.relatedTarget !== studiosBtn) closeMenu(false);
      });
      initLeft();
      initMedia();
      for (const s of selects) {
        s.addEventListener('change', () => {
          setMode(s.value);
          if (s.id === 'drawer-mode-select') A.drawer.close();
        });
      }
      A.on('tabs', () => { if (mode !== 'home') dock(); });
      const saved = A.local.get('studio.mode', 'home');
      paint();
      // The Views mode needs the backend's iteration routes. An older server has none, so its entry goes (see hideViews).
      const probed = A.iterations ? A.iterations.probe() : Promise.resolve(false);
      if (saved !== 'home' && byId.has(saved) && saved !== 'views') enter(saved);
      probed.then((ok) => {
        if (!ok) hideViews();
        else if (saved === 'views' && mode === 'home') enter('views');
      });
    },
  };
})(window.A);
