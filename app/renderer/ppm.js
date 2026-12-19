'use strict';
// Anvil renderer: the project PMs of the Demo City pilot (server/ppm.js). A project PM exists for each project in
// pm.projectPmProjects, and only while pm.projectPms is on: with it off nothing here shows. This file keeps what the app knows
// of each one: its state (asleep, waking, idle, thinking) and its rows (the pm.entry events tagged pm: 'ppm:<project>'). The
// chat itself is pm.js, which shows one PM's rows at a time (A.pm.setSource). The tab is in tabs.js, and the status chip on a
// project's row in the drawer is in agents.js.
(function (A) {
  const PPM = (A.ppm = {});
  const PREFIX = 'ppm:';
  // The rows kept for each project's chat (the newest ones), as pm.js keeps the main PM's.
  const ROWS_MAX = 600;
  // Project name -> { state, model, lastActive }, from ppm.status events and GET /api/ppm.
  const statuses = new Map();
  // Project name -> its rows in order.
  const rowsOf = new Map();
  // The words each state has in the app: the chip, the tab title and the header.
  const WORDS = { asleep: 'asleep', waking: 'waking', idle: 'awake', thinking: 'working' };
  // The state dot each state has on a tab (the classes of app.css: s-stopped is faint, s-starting green, s-working green).
  const DOTS = { asleep: 'stopped', waking: 'starting', idle: 'idle', thinking: 'working' };

  // The chat key of a project PM ('ppm:<project>'), and the project a key names (null for any other key).
  PPM.keyOf = (project) => PREFIX + project;
  PPM.projectOf = (key) => {
    if (typeof key !== 'string' || !key.startsWith(PREFIX) || key.length === PREFIX.length) return null;
    return key.slice(PREFIX.length);
  };
  const pilotSettings = () => (A.state.settings && A.state.settings.pm) || {};
  // The projects that have a project PM now: the pilot is on and the project is listed. Empty when the pilot is off.
  PPM.projects = () => {
    const pm = pilotSettings();
    if (pm.projectPms !== true || !Array.isArray(pm.projectPmProjects)) return [];
    return pm.projectPmProjects.filter((p) => typeof p === 'string' && p !== '');
  };
  PPM.listed = (project) => PPM.projects().includes(project);
  // The key when it names a project PM that is listed now, else null (a chat that no longer exists counts as none).
  PPM.liveKey = (key) => {
    const project = PPM.projectOf(key);
    return project !== null && PPM.listed(project) ? key : null;
  };
  // The project PM whose rows a doc's chat shows: the doc's project (its tree's), when that project is listed and doc trees go
  // to its PM (pm.projectPmDocTrees). Null for every other doc.
  PPM.keyOfDoc = (docId) => {
    if (pilotSettings().projectPmDocTrees === false) return null;
    const doc = (A.state.docs || []).find((d) => d.id === docId);
    const project = doc && typeof doc.project === 'string' ? doc.project : null;
    return project && PPM.listed(project) ? PPM.keyOf(project) : null;
  };

  // The state of a project PM: { status, model, queue }, in the shape the header reads (pm.js P.status). A project PM that
  // has not reported yet is asleep.
  PPM.statusOf = (key) => {
    const st = statuses.get(PPM.projectOf(key)) || { state: 'asleep', model: null };
    return { status: st.state, model: st.model, queue: 0 };
  };
  // The dot class of a project's tab, and the word for its state.
  PPM.dotOf = (project) => DOTS[(statuses.get(project) || {}).state] || DOTS.asleep;
  PPM.wordOf = (project) => WORDS[(statuses.get(project) || {}).state] || WORDS.asleep;

  // Takes a ppm.status event's status, { project, state, model, lastActive }. Every listener (the tab dot, the chip, the
  // header) hears it as ppm.status.
  PPM.setStatus = (s) => {
    if (!s || typeof s.project !== 'string') return;
    statuses.set(s.project, { state: s.state || 'asleep', model: s.model || null, lastActive: s.lastActive || null });
    A.emit('ppm.status', s);
  };
  // Reads the states of the listed project PMs (GET /api/ppm). A failed read keeps what is known; the events bring the rest.
  PPM.load = async () => {
    if (!PPM.projects().length) return;
    try {
      const list = await A.get('/api/ppm');
      for (const s of Array.isArray(list) ? list : []) PPM.setStatus(s);
    } catch { /* the ppm.status events bring the states */ }
  };

  // The rows of a project PM's chat, in order. Empty until one arrives.
  PPM.rows = (key) => rowsOf.get(PPM.projectOf(key)) || [];
  // Reads a project PM's saved rows (GET /api/ppm/<project>/transcript, the newest 500) when its chat comes on show, and merges in
  // the rows not here yet, by id, in time order. Resolves true when a row was added, so the chat on show draws it again. A failed
  // read adds nothing (the live rows still come).
  PPM.loadTranscript = async (project) => {
    if (!PPM.listed(project)) return false;
    let got;
    try {
      got = await A.get(`/api/ppm/${A.enc(project)}/transcript`);
    } catch { return false; }
    const list = rowsOf.get(project) || [];
    const have = new Set(list.map((e) => e.id));
    const fresh = (Array.isArray(got && got.entries) ? got.entries : []).filter((e) => e && typeof e.id === 'string' && !have.has(e.id));
    if (!fresh.length) return false;
    const byTime = (a, b) => ((a.ts || '') < (b.ts || '') ? -1 : (a.ts || '') > (b.ts || '') ? 1 : 0);
    rowsOf.set(project, [...fresh, ...list].sort(byTime).slice(-ROWS_MAX));
    return true;
  };
  // Keeps one row (a pm.entry with pm set). True when it is new, so the chat on show should draw it.
  PPM.addRow = (entry) => {
    const project = PPM.projectOf(entry && entry.pm);
    if (project === null) return false;
    const list = rowsOf.get(project) || [];
    if (list.some((e) => e.id === entry.id)) return false;
    list.push(entry);
    if (list.length > ROWS_MAX) list.splice(0, list.length - ROWS_MAX);
    rowsOf.set(project, list);
    return true;
  };

  // The status chip on a project's row in the drawer: asleep, awake, working or waking. A click opens the project PM's tab.
  // Null when the project has no project PM now.
  PPM.chip = (project) => {
    if (!PPM.listed(project)) return null;
    const word = PPM.wordOf(project);
    const b = A.el('button', { class: 'ppm-chip s-' + word, type: 'button', title: `${project} PM is ${word}. Click to open its chat.`, 'aria-label': `${project} PM: ${word}` },
      A.el('i', { class: 'dot s-' + DOTS[(statuses.get(project) || {}).state || 'asleep'] }), A.el('span', { class: 'ppm-chip-text', text: word }));
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      A.tabs.openPpm(project);
      if (A.drawer) A.drawer.close();
    });
    return b;
  };

  // The view of a project PM's tab. The chat is the PM view in pm.js (one element, shared with the PM tab): this view says
  // which PM's rows it shows while it is on show, and gives the rows back when it leaves. Its own element stays hidden.
  PPM.view = (entry) => {
    const key = PPM.keyOf(entry.project);
    const el = A.el('div', { class: 'view ppm-view hidden', dataset: { project: entry.project } });
    return {
      el,
      activate() {
        el.classList.add('hidden');
        A.pm.setSource(key);
        A.pm.showHere();
      },
      deactivate() { A.pm.leaveSource(key); },
      update() {},
      destroy() { A.pm.leaveSource(key); },
    };
  };

  A.on('snapshot', PPM.load);
  A.on('settings', PPM.load);
})(window.A);
