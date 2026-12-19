'use strict';
// Anvil renderer: the tab strip and the views behind it. The Project Manager tab is always first and cannot be
// closed. Every other tab has a kind (T.kinds): an agent, a website (webtab.js), a shared doc (docview.js) or a Linux app
// (not built yet).
// Closing an agent's tab never stops the agent. The + at the end of the strip opens a small menu for new tabs.
// The view on show is reported to the server (T.reportView, POST /api/view), so a picture the PM shows while the owner is on a doc
// tab goes into that doc's chat.
(function (A) {
  const T = (A.tabs = { activeId: 'pm', map: new Map(), webSeq: 0, lastWeb: null });
  let bar, views, pmView, plusBtn, menu;
  // This device's own saved list (read at start-up), and true while a remote list is being applied (nothing is sent then).
  let localSaved = [], applying = false;

  const agentOf = (id) => A.state.agents.find((a) => a.id === id);
  // The host name of a web address, which is what its tab shows. The text itself when it is not an address.
  const hostOf = (url) => { try { return new URL(url).hostname || url; } catch { return url; } };

  // ---- kinds of tab ----------------------------------------------------------------------------
  // Each kind says what its tab is called, which icon it wears (null: a status dot) and how its view is made.
  // A view is { el, activate(), deactivate(), update(), destroy() }, plus applyFont(size) where text can change size.
  T.kinds = {
    agent: {
      label: (e) => (agentOf(e.id) || {}).name || e.id,
      status: (e) => (agentOf(e.id) || {}).status,
      icon: null,
      view: (e) => A.agentView(agentOf(e.id), T),
    },
    web: {
      label: (e) => hostOf(e.url),
      status: () => null,
      icon: 'globe',
      view: (e) => A.webView(e, T),
    },
    // A shared doc (docview.js). Its tab is named after the page on show (Main, or a sub-page), and closes when the doc is
    // deleted (see the docs listener). The entry keeps the sub-page it shows as page (a doc id); no page means Main.
    doc: {
      label: (e) => A.docs.titleOf(e.page || e.id),
      status: () => null,
      icon: 'file',
      view: (e) => A.docView(e, T),
    },
    // A project PM's chat (Demo City pilot, ppm.js): its name is "<project> PM", its dot is the PM's state, and its view shows the
    // chat of that PM. Saved with the other tabs (kind 'ppm', with its project); a tab whose project is not in the pilot is closed.
    ppm: {
      label: (e) => `${e.project} PM`,
      status: (e) => A.ppm.dotOf(e.project),
      icon: null,
      view: (e) => A.ppm.view(e),
    },
    // A Linux app running in a container: the place for it, not built yet.
    //
    // The contract it is meant to meet: A.dockerView({ id, image, title }) shows a Linux GUI app that runs in a Docker
    // container on the home PC, streamed to this page (noVNC or xpra, through the gateway). It returns a view with the
    // same shape as the others: { el, activate, deactivate, update, destroy }. Its tab would be saved like a web tab,
    // as { kind: 'docker', id: 'docker-<n>', image, title }, and come back after a reload. There is no backend for it
    // yet, so opening one only shows a toast.
    docker: {
      label: (e) => e.title || 'Linux app',
      status: () => null,
      icon: 'box',
      view: null,
      open: () => A.toast('info', 'Linux app tabs are coming soon.'),
    },
  };

  // One tab button: a status dot (or an icon for a website or a Linux app), the name, a blue unread dot when unread is set
  // (see T.paintUnread) and, when it can close, a x. The Project Manager tab is the only one that cannot close.
  function tabEl(id, label, { status = 'idle', icon = null, closable = false, closeTitle = 'Close tab', unread = false } = {}) {
    const mark = icon ? A.icon(icon, 14) : A.el('i', { class: 'dot s-' + status });
    const name = A.el('span', { class: 'tab-name', text: label });
    const dot = unread ? A.el('i', { class: 'unread-tab-dot hidden', title: 'Unread messages', 'aria-hidden': 'true' }) : null;
    const el = A.el('div', { class: 'tab', role: 'tab', tabindex: '0', dataset: { id } }, mark, name, dot);
    if (closable) {
      const x = A.el('button', { class: 'tab-x', title: closeTitle, 'aria-label': 'Close tab' }, A.icon('x'));
      x.addEventListener('click', (e) => { e.stopPropagation(); T.close(id); });
      el.append(x);
    }
    el.addEventListener('click', () => T.activate(id));
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); T.activate(id); } });
    el.addEventListener('auxclick', (e) => { if (e.button === 1 && closable) T.close(id); });
    return { el, dot: icon ? null : mark, name, unread: dot };
  }

  // Puts a new tab in the strip, just before the + button.
  const place = (el) => plusBtn.before(el);

  T.init = () => {
    bar = A.$('#tabbar');
    views = A.$('#views');
    plusBtn = A.$('#btn-new-tab');
    menu = A.$('#newtab-menu');
    pmView = A.pm.build();
    views.append(pmView);
    // The tabs saved on this device are read before the first save below would overwrite them. The server's copy is read
    // by savedTabs() once the first snapshot has come.
    localSaved = A.local.get('openTabs', []);
    const lastActive = A.local.get('activeTab', 'pm');
    const t = tabEl('pm', 'Project Manager', { status: 'idle', unread: true });
    t.el.id = 'tab-pm';
    T.pmTab = t;
    place(t.el);
    T.map.set('pm', { id: 'pm', kind: 'pm', entry: null, tab: t, view: { el: pmView, activate: A.pm.activate, deactivate() {}, update() {} } });
    reveal('pm');
    initMenu();

    A.on('agent.update', (a) => T.agentChanged(a));
    A.on('agent.removed', ({ id }) => T.close(id));
    // This window gets focus, or shows again: its view is sent again (even when unchanged), so this device is the one the server keeps.
    window.addEventListener('focus', () => T.reportView(true));
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') T.reportView(true); });
    A.on('pm.status', () => { A.setDot(T.pmTab.dot, A.state.pm.status === 'thinking' ? 'working' : A.state.pm.status === 'down' ? 'error' : 'idle'); });
    A.on('pm.unread', () => T.paintUnread());
    A.on('settings', () => {
      const size = (A.state.settings.ui || {}).terminalFontSize || 14;
      for (const m of T.map.values()) if (m.view.applyFont) m.view.applyFont(size);
      closeUnlistedPpm();
    });
    // A project PM's state (its tab's dot). The header of its chat listens to the same event in pm.js.
    A.on('ppm.status', (s) => {
      const m = s && T.map.get(A.ppm.keyOf(s.project));
      if (m && m.kind === 'ppm') A.setDot(m.tab.dot, A.ppm.dotOf(s.project));
    });
    // The open tabs changed on another device (or this one, as an echo of our own save, which is skipped). Not before the
    // first snapshot, which brings the tabs in the first place.
    A.on('tabs.list', (list) => {
      if (!T.restored || !Array.isArray(list)) return;
      const clean = cleanTabs(list);
      if (JSON.stringify(clean) !== T.lastSynced) T.applyRemote(clean);
    });
    A.on('snapshot', () => {
      // Agent tabs whose agent no longer exists are closed. Website tabs have no agent to check.
      for (const [id, m] of [...T.map]) if (m.kind === 'agent' && !agentOf(id)) T.close(id);
      closeUnlistedPpm();
      for (const [id, m] of [...T.map]) if (m.kind === 'doc') syncDocTab(id, m);
      if (!T.restored) {
        T.restored = true;
        // Tabs open before a restart, or on another device, come back in their old order. Agent tabs only when the agent still
        // exists. The restore is quiet and the list is sent once at the end, so a half-built list is never sent.
        const saved = savedTabs();
        applying = true;
        try {
          for (const e of saved) {
            if (e.kind === 'web') restoreWeb(e);
            else if (e.kind === 'doc') { if (A.docs.exists(e.id)) T.openDoc(e.id, true, e.page); }
            else if (e.kind === 'ppm') { if (A.ppm.listed(e.project)) T.openPpm(e.project, true); }
            else if (agentOf(e.id)) T.open(e.id, true);
          }
        } finally { applying = false; }
        // The server's copy is the baseline when it has one, so an unchanged list is not sent back. Without one (a first
        // visit, or an old server) the list this device has is sent, which copies its tabs up.
        T.lastSynced = Array.isArray(A.state.tabs) ? JSON.stringify(saved) : null;
        if (T.map.has(lastActive)) reveal(lastActive);
        else persist();
      }
      for (const a of A.state.agents) T.agentChanged(a);
      T.paintUnread();
    });

    document.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      // The tab keys act on the tab bar, so not while a Studio mode hides it (Ctrl+W would close a tab out of sight).
      if (inStudio()) return;
      if (e.key === 'w' && T.activeId !== 'pm') { e.preventDefault(); T.close(T.activeId); }
      else if (e.key === 'Tab') {
        e.preventDefault();
        const ids = [...T.map.keys()];
        const i = ids.indexOf(T.activeId);
        T.activate(ids[(i + (e.shiftKey ? ids.length - 1 : 1)) % ids.length]);
      } else if (/^[1-9]$/.test(e.key) && !e.shiftKey) {
        const id = [...T.map.keys()][Number(e.key) - 1];
        if (id) { e.preventDefault(); T.activate(id); }
      }
    });
  };

  A.setDot = (dot, status) => { dot.className = 'dot s-' + status; };

  // ---- saving the open tabs --------------------------------------------------------------------
  // The list in localStorage: one entry per tab, { kind: 'agent', id }, { kind: 'web', id, url } or { kind: 'doc', id, page? }
  // (page: the sub-page a doc tab shows). The same list is also kept on the server (PUT /api/tabs), so every device shows the
  // same tabs. The active tab is not: it stays on this device.
  function persist() {
    const list = [...T.map.values()].filter((m) => m.entry).map((m) => m.entry);
    A.local.set('openTabs', list);
    A.local.set('activeTab', T.activeId);
    // Not before the first snapshot (the server's copy is still to be read), and not while a remote list is being applied.
    const json = JSON.stringify(list);
    if (!T.restored || applying || json === T.lastSynced) return;
    T.lastSynced = json;
    // An old server has no such route and the save fails: the list is still kept on this device, so the error is ignored.
    A.put('/api/tabs', { tabs: list }).catch(() => {});
  }
  // The saved tabs: the server's copy when the first snapshot brought one, else this device's list from before.
  function savedTabs() {
    return cleanTabs(Array.isArray(A.state.tabs) ? A.state.tabs : localSaved);
  }
  // Keeps the entries that can be opened. Older versions saved a plain list of agent ids; both forms are read. Junk is dropped.
  // A doc entry keeps its sub-page (page) when it has one that is another doc's id; Main is the entry's own id, so it has none.
  function cleanTabs(list) {
    if (!Array.isArray(list)) return [];
    return list
      .map((x) => (typeof x === 'string' ? { kind: 'agent', id: x } : x))
      .filter((e) => e && typeof e.id === 'string' && (e.kind === 'agent' || e.kind === 'doc' || (e.kind === 'web' && typeof e.url === 'string') || (e.kind === 'ppm' && typeof e.project === 'string' && e.project !== '')))
      .map((e) => (e.kind === 'doc' ? docEntry(e) : e.kind === 'ppm' ? { kind: 'ppm', id: A.ppm.keyOf(e.project), project: e.project } : e));
  }
  // The saved form of a doc entry: its doc, and the sub-page it shows when that is not the doc itself.
  function docEntry(e) {
    const out = { kind: 'doc', id: e.id };
    if (typeof e.page === 'string' && e.page !== '' && e.page !== e.id) out.page = e.page;
    return out;
  }

  // Makes the open tabs match a list from another device. Quiet: no tab is activated, so opening a tab on one device never
  // switches the other, and the list is not sent back. The tabs are then put in the list's order, after the Project Manager.
  T.applyRemote = (list) => {
    const want = cleanTabs(list);
    applying = true;
    try {
      for (const e of want) {
        const m = T.map.get(e.id);
        if (m && m.kind === e.kind) {
          // The same tab, but a website that was given another address on the other device: it takes the new one.
          if (e.kind === 'web' && m.entry.url !== e.url) { T.setWeb(e.id, e.url); m.view.go(e.url); }
          // The same doc tab, on another sub-page on the other device: this one shows that page too.
          if (e.kind === 'doc') T.setPage(e.id, e.page || e.id);
          continue;
        }
        // Web tab ids are counted on each device, so this device may have another tab under the same id: that one gives way.
        if (m) T.close(e.id);
        if (e.kind === 'agent') T.open(e.id, true);
        else if (e.kind === 'doc') { if (A.docs.exists(e.id)) T.openDoc(e.id, true, e.page); }
        else if (e.kind === 'ppm') { if (A.ppm.listed(e.project)) T.openPpm(e.project, true); }
        else restoreWeb(e);
      }
      // Tabs the list no longer has close. (Closing the active one moves to a neighbour, which is fine.)
      const keep = new Set(want.map((e) => e.id));
      for (const [id, m] of [...T.map]) if (m.entry && !keep.has(id)) T.close(id);
      for (const e of want) { const m = T.map.get(e.id); if (m) place(m.tab.el); }
      persist();
    } finally {
      applying = false;
    }
    T.lastSynced = JSON.stringify(want);
  };

  // ---- making and showing tabs -----------------------------------------------------------------
  // Makes a tab and its view from an entry, and puts both in the strip and the stack. The view stays hidden until shown.
  function addTab(entry) {
    const kind = T.kinds[entry.kind];
    const view = kind.view(entry, T);
    view.el.classList.add('hidden');
    views.append(view.el);
    const closeTitle = entry.kind === 'agent' ? 'Close tab (the agent keeps running)' : 'Close tab';
    const tab = tabEl(entry.id, kind.label(entry), { status: kind.status(entry), icon: kind.icon, closable: true, closeTitle, unread: entry.kind === 'doc' });
    // A website tab shows its full address on hover, from the start and after a reload (T.setWeb keeps it current).
    if (entry.kind === 'web') tab.el.title = entry.url;
    place(tab.el);
    const m = { id: entry.id, kind: entry.kind, entry, tab, view };
    T.map.set(entry.id, m);
    T.paintUnread();
    return m;
  }

  // ---- unread dots -----------------------------------------------------------------------------
  // A blue dot in a tab's name says a reply in it is unread: the Project Manager tab when any reply is unread, and a doc tab when
  // a reply in that doc (or in one of its sub-pages, at any depth) is. The dots follow A.state.unread (unread.js), so they clear as
  // the replies are read. Called after every change to the tabs and on each pm.unread.
  T.paintUnread = () => {
    const docs = A.unread && A.unread.docIdsWithUnread ? A.unread.docIdsWithUnread() : new Set();
    const pmOn = !!(A.unread && A.unread.hasUnread && A.unread.hasUnread());
    for (const m of T.map.values()) {
      if (!m.tab.unread) continue;
      const on = m.kind === 'pm' ? pmOn : docs.has(m.id);
      m.tab.unread.classList.toggle('hidden', !on);
    }
  };

  // Opens the tab of an agent. Quiet: add it without showing it (used when the tabs come back after a restart).
  T.open = (id, quiet) => {
    const agent = agentOf(id);
    if (!agent) return;
    if (!T.map.has(id)) {
      const m = addTab({ kind: 'agent', id });
      m.mode = agent.mode;
      m.view.update(agent);
    }
    if (!quiet) T.activate(id);
    else persist();
  };

  // Opens the chat of a project PM (its tab, 'ppm:<project>'), or shows the tab it already has. Quiet: added without showing it.
  T.openPpm = (project, quiet) => {
    const id = A.ppm.keyOf(project);
    if (!T.map.has(id)) addTab({ kind: 'ppm', id, project });
    if (!quiet) T.activate(id);
    else persist();
  };

  // A new id for a website tab that no open tab uses.
  function nextWebId() {
    let id;
    do { id = 'web-' + (++T.webSeq); } while (T.map.has(id));
    return id;
  }

  // The website tab used last: the one T.lastWeb names while it is open, else the last website tab open. Null when none is.
  function webTabUsedLast() {
    const webs = [...T.map.values()].filter((m) => m.kind === 'web');
    if (!webs.length) return null;
    return webs.find((m) => m.id === T.lastWeb) || webs[webs.length - 1];
  }

  // Opens a website and shows it. The dialog gets a new tab each time. With { reuse: true } (the links do this) the website
  // tab used last takes the address instead, or a new tab is made when none is open. Only http and https addresses load.
  T.openWeb = (url, opts) => {
    const r = A.normalizeWebUrl(url);
    if (r.error) {
      A.toast('warn', r.error);
      return;
    }
    const last = opts && opts.reuse ? webTabUsedLast() : null;
    if (last) {
      last.view.go(r.url);
      T.activate(last.id);
      return;
    }
    const m = addTab({ kind: 'web', id: nextWebId(), url: r.url });
    T.activate(m.id);
  };

  // A website tab that was open before a reload comes back with its address, under its old id when that is free.
  function restoreWeb(e) {
    const id = /^web-\d+$/.test(e.id) && !T.map.has(e.id) ? e.id : nextWebId();
    addTab({ kind: 'web', id, url: e.url });
  }

  // The sub-page id when page is a doc below the doc root (a sub-page, or one deeper down), else null. The root itself is not one.
  function subPageOf(root, page) {
    return typeof page === 'string' && page !== root && A.docs.isUnder(page, root) ? page : null;
  }

  // Opens a shared doc in its tab, or shows the tab it already has. The tab is keyed by the top-level doc of the id (its Main
  // tab), and page (a doc id) is the page it opens on: an id that is itself a sub-page opens the tab of its top-level doc on that
  // page. A tab that is open keeps the page it shows, unless a page is given. Quiet: add it without showing it (used on restore).
  T.openDoc = (id, quiet, page) => {
    const root = A.docs.topOf(id);
    const pageId = subPageOf(root, id !== root ? id : page);
    if (!T.map.has(root)) {
      const entry = { kind: 'doc', id: root };
      if (pageId) entry.page = pageId;
      addTab(entry);
    } else if (pageId) {
      T.setPage(root, pageId);
    }
    if (!quiet) T.activate(root);
    else persist();
  };

  // Shows a page of a doc's tab (pageId, a sub-page of any depth below the doc), or Main when pageId is the doc itself. The tab
  // stays the same: its name, its saved entry and its view follow. Nothing changes when the tab already shows that page. The tab
  // is not activated.
  T.setPage = (rootId, pageId) => {
    const m = T.map.get(rootId);
    if (!m || m.kind !== 'doc') return;
    // A page that is not below this doc (gone, moved to another doc, or not on this device) is not shown: the tab shows Main.
    const page = subPageOf(rootId, pageId) && A.docs.exists(pageId) ? pageId : null;
    if ((m.entry.page || null) === page) return;
    if (page) m.entry.page = page;
    else delete m.entry.page;
    m.tab.name.textContent = T.kinds.doc.label(m.entry);
    m.view.setPage(page || rootId);
    T.paintUnread();
    persist();
    T.reportView();
  };

  // Closes the project PM tabs whose project is not listed now (the pilot is off, or the project was taken off the list).
  function closeUnlistedPpm() {
    for (const [id, m] of [...T.map]) if (m.kind === 'ppm' && !A.ppm.listed(m.entry.project)) T.close(id);
  }

  // Keeps a doc tab true to the list: a doc that is gone closes its tab; a page that is gone (deleted here or elsewhere), or that
  // is no longer below the doc (moved to another doc), shows Main instead, and the tab stays. The tab takes the name of the page
  // it shows.
  function syncDocTab(id, m) {
    if (!A.docs.exists(id)) {
      T.close(id);
      return;
    }
    if (m.entry.page && !A.docs.isUnder(m.entry.page, id)) T.setPage(id, id);
    m.tab.name.textContent = T.kinds.doc.label(m.entry);
  }

  // A shared doc's tab takes the name of its page, and closes when the doc is gone.
  A.on('docs', () => {
    for (const [id, m] of [...T.map]) if (m.kind === 'doc') syncDocTab(id, m);
  });

  // Linux app tabs are not built yet: the kind only shows a toast (see the docker kind above).
  T.openDocker = () => T.kinds.docker.open();

  // The website view calls this when its address changes, so the tab name and the saved list follow it.
  T.setWeb = (id, url) => {
    const m = T.map.get(id);
    if (!m || m.kind !== 'web') return;
    m.entry.url = url;
    m.tab.name.textContent = T.kinds.web.label(m.entry);
    m.tab.el.title = url;
    persist();
  };

  // ---- what the owner is looking at, for the PM ------------------------------------------------------
  // In a Studio mode (studio.js) the Home tabs are out of sight and the chat beside the workspace is the PM's own, unscoped, so
  // the view is the Studio mode's, whatever tab Home has: { kind: 'studio', mode, selected } (selected is the element the owner picked
  // in Web mode, as one short line, when there is one).
  const inStudio = () => !!(A.studio && A.studio.mode !== 'home');
  const studioView = () => {
    const view = { kind: 'studio', mode: A.studio.mode };
    const selected = A.studio.selected && A.studio.selected();
    if (selected) view.selected = selected;
    return view;
  };
  // The tab the owner has open, sent with each message to the PM so the PM knows what "this" means: { kind: 'agent' | 'web' |
  // 'doc', label, docId for a doc }, or the Studio mode's view. Null on the Project Manager tab or with no tab. On a phone it also says device: 'phone'.
  // The server checks every field, so this only has to describe the tab.
  T.viewContext = () => {
    const m = T.map.get(T.activeId);
    let view = null;
    if (inStudio()) view = studioView();
    else if (m && m.kind === 'agent') view = { kind: 'agent', label: (agentOf(m.id) || {}).name || m.id };
    else if (m && m.kind === 'ppm') view = { kind: 'ppm', label: `${m.entry.project} PM`, project: m.entry.project };
    else if (m && m.kind === 'web') view = { kind: 'web', label: m.entry.url };
    else if (m && m.kind === 'doc') {
      // The page on show is the doc the owner is looking at: a sub-page's messages are tagged with the sub-page, so the chat shows them.
      const page = m.entry.page || m.entry.id;
      view = { kind: 'doc', label: A.docs.titleOf(page), docId: page };
    }
    if (!view) return null;
    if (/Mobi|iPhone|iPod/i.test(navigator.userAgent)) view.device = 'phone';
    return view;
  };

  // The view this device reports to the server (POST /api/view, presence.js): the Project Manager tab, an agent, a website, or a
  // doc with the sub-page on show (the doc itself on Main). Null when no tab is open.
  function viewReport() {
    if (inStudio()) return studioView();
    const m = T.map.get(T.activeId);
    if (!m) return null;
    if (m.kind === 'doc') return { kind: 'doc', docId: m.entry.page || m.entry.id };
    if (m.kind === 'ppm') return { kind: 'ppm', project: m.entry.project };
    return { kind: m.kind };
  }

  // Sends this device's view. A view that is the same as the last one sent is not sent again, unless forced (the window got
  // focus or shows again). An old server has no such route: the error is ignored.
  let viewSent = null;
  function sendView(force) {
    const view = viewReport();
    if (!view) return;
    const json = JSON.stringify(view);
    if (!force && json === viewSent) return;
    viewSent = json;
    A.post('/api/view', { view }).catch(() => {});
  }

  // Reports the view after a short wait (300 ms), so a run of changes sends only the last one. A forced report stays forced
  // when a plain one comes in during the wait.
  let viewWait = null, viewForce = false;
  T.reportView = (force) => {
    viewForce = viewForce || !!force;
    clearTimeout(viewWait);
    viewWait = setTimeout(() => {
      const f = viewForce;
      viewForce = false;
      viewWait = null;
      sendView(f);
    }, 300);
  };

  // The doc tab that waits for the editor bundle before it is shown (see T.activate), or null.
  let docWait = null;
  // Shows a tab. A doc's sheet is built only once the editor is in (docview.js), so a doc tab is shown after the bundle loads
  // (lazy.js): the tab strip shows it at once, and the tab on show stays until then. A doc tab restored in the background
  // (quiet) is not shown, so it does not wait. Where the bundle cannot load, the tab is shown anyway and its sheet says so.
  // A tab the owner (or the PM) asks for is shown in Home: in a Studio mode (studio.js) Home comes back first. The tabs shown on the
  // way (the first one, the one restored after the first snapshot, a neighbour after a close) use reveal(), which keeps the mode.
  T.activate = (id) => reveal(id, true);
  function reveal(id, asked) {
    const cur = T.map.get(id);
    if (!cur) return;
    if (cur.kind === 'doc' && !window.AnvilDocEditor && A.docs.loadEditor) {
      docWait = id;
      const show = () => { if (docWait === id) { docWait = null; showTab(id, asked); } };
      A.docs.loadEditor().then(show, show);
      return;
    }
    docWait = null;
    showTab(id, asked);
  }
  function showTab(id, asked) {
    const cur = T.map.get(id);
    if (!cur) return;
    if (asked && A.studio) A.studio.leave();
    for (const [k, m] of T.map) {
      const on = k === id;
      m.tab.el.classList.toggle('active', on);
      m.tab.el.setAttribute('aria-selected', on ? 'true' : 'false');
      m.view.el.classList.toggle('hidden', !on);
      if (!on && m.view.deactivate) m.view.deactivate();
    }
    T.activeId = id;
    if (cur.kind === 'web') T.lastWeb = id;
    cur.tab.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    cur.view.activate();
    persist();
    T.reportView();
    A.emit('tabs', id);
  }

  T.close = (id) => {
    if (id === 'pm') return;
    const m = T.map.get(id);
    if (!m) return;
    const ids = [...T.map.keys()];
    const wasActive = T.activeId === id;
    const idx = ids.indexOf(id);
    m.view.destroy();
    m.view.el.remove();
    m.tab.el.remove();
    T.map.delete(id);
    if (wasActive) reveal(ids[idx - 1] || 'pm');
    else persist();
    T.paintUnread();
    A.emit('tabs', T.activeId);
  };

  T.agentChanged = (agent) => {
    const t = T.map.get(agent.id);
    if (!t || t.kind !== 'agent') return;
    t.tab.name.textContent = agent.name;
    A.setDot(t.tab.dot, agent.status);
    if (t.mode !== agent.mode) {
      // Promoted from headless to headed: swap the view in place.
      const wasActive = T.activeId === agent.id;
      t.view.destroy();
      const view = A.agentView(agent, T);
      t.view.el.replaceWith(view.el);
      t.view = view;
      t.mode = agent.mode;
      view.el.classList.toggle('hidden', !wasActive);
      if (wasActive) view.activate();
    }
    t.view.update(agent);
  };

  // ---- the + menu: Agent terminal, Website, Document, and Linux app (coming soon) ---------------
  const menuItems = () => [...menu.querySelectorAll('[role="menuitem"]:not([aria-disabled="true"])')];
  const menuOpen = () => !menu.classList.contains('hidden');

  function menuClose() {
    if (!menuOpen()) return;
    menu.classList.add('hidden');
    plusBtn.setAttribute('aria-expanded', 'false');
  }

  // Shows the menu just under the + button, kept inside the window, with focus on its first item.
  function menuShow() {
    menu.classList.remove('hidden');
    const r = plusBtn.getBoundingClientRect();
    menu.style.top = r.bottom + 6 + 'px';
    menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px';
    plusBtn.setAttribute('aria-expanded', 'true');
    menuItems()[0].focus();
  }

  // One item of the menu: an icon, its title and a line of what it does. A disabled item is greyed out and does nothing.
  function menuItem(id, icon, title, sub, disabled) {
    return A.el('button', { class: 'nt-item', id, type: 'button', role: 'menuitem', 'aria-disabled': disabled ? 'true' : false },
      A.el('span', { class: 'nt-ico' }, A.icon(icon, 15)),
      A.el('span', { class: 'nt-txt' }, A.el('b', { text: title }), A.el('small', { text: sub })));
  }

  // The address box of the "Open a website" dialog. The dialog closes on a good address and opens the tab.
  function webDialog() {
    const input = A.el('input', { class: 'input', type: 'text', id: 'web-url', placeholder: 'example.com or https://...', autocomplete: 'off', spellcheck: 'false', inputmode: 'url' });
    const err = A.el('div', { class: 'form-error hidden' });
    const go = A.el('button', { class: 'btn primary', type: 'submit' }, 'Open');
    const form = A.el('form', { class: 'modal-body', novalidate: true },
      A.field('Address', input),
      A.el('div', { class: 'modal-actions' }, err, A.el('button', { class: 'btn', type: 'button', onclick: () => m.close() }, 'Cancel'), go));
    const m = A.modal({ title: 'Open a website', body: form });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      err.classList.add('hidden');
      const r = A.normalizeWebUrl(input.value);
      if (r.error) {
        err.textContent = r.error;
        return err.classList.remove('hidden');
      }
      m.close();
      T.openWeb(r.url);
    });
  }

  function initMenu() {
    plusBtn.append(A.icon('plus', 16));
    menu.append(
      menuItem('nt-agent', 'terminal', 'Agent terminal', 'a new Claude Code agent in a project'),
      menuItem('nt-web', 'globe', 'Website', 'open a page in a tab'),
      menuItem('nt-doc', 'file', 'Document', 'shared with the PM'),
      menuItem('nt-docker', 'box', 'Linux app', 'Docker container · coming soon', true));
    plusBtn.addEventListener('click', () => (menuOpen() ? menuClose() : menuShow()));
    menu.querySelector('#nt-agent').addEventListener('click', () => { menuClose(); A.agentsUI.newAgentDialog(); });
    menu.querySelector('#nt-web').addEventListener('click', () => { menuClose(); webDialog(); });
    menu.querySelector('#nt-doc').addEventListener('click', () => { menuClose(); A.docs.dialog(); });
    // Up and Down move between the items of the menu.
    menu.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const items = menuItems();
      e.preventDefault();
      const i = items.indexOf(document.activeElement);
      items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && menuOpen()) { menuClose(); plusBtn.focus(); } });
    document.addEventListener('click', (e) => { if (menuOpen() && !menu.contains(e.target) && !plusBtn.contains(e.target)) menuClose(); });
    bar.addEventListener('scroll', menuClose);
    window.addEventListener('resize', menuClose);
  }
})(window.A);
