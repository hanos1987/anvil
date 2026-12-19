'use strict';
// Anvil renderer: Game Studio (registered with studio.js as mode 'game'). A game works in stages: Blockout, Assets, Animation,
// Look, Audio, Performance and Ship. Only Blockout works now: it is the document every game starts from (sections and items,
// each with a short stable address like blockout/enemies/strawling). The other stages show a card, and a stage's own handler
// comes in with A.gameStudio.registerStage(id, handler).
// The layout: a stage bar and the center (the Blockout doc) on the left, and the right pane: the list of game projects, the
// + New game form and the selected project's PM slot. Everything is scoped to the selected project: its doc, its stage, its PM.
// Its PM is a slot for now (A.gameStudio.mountPm(slot, game) builds it; a real PM chat replaces that function later).
// The pure parts (the stage list, addresses, the outline, the merge of a refreshed game with unsaved edits) have no DOM: they load
// in the page, in the sandbox worker and in node (test/game-studio-ui.test.js), like imagecode-lib.js.
// The server: GET/POST /api/studio/games... (server/studio/routes.mjs, docs/game-studio.md). Every change arrives on the websocket
// as studio.game ({ game, rev, list }); a refreshed game is merged without touching a field the owner is typing in.
(function (root, factory) {
  const api = factory(root.A || null);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AnvilGameStudio = api;
})(typeof window !== 'undefined' ? window : globalThis, function (A) {
  'use strict';

  const DOC = 'blockout';
  // The stages, in the order they run. A stage with no handler shows its card.
  const STAGES = [
    { id: 'blockout', name: 'Blockout' },
    { id: 'assets', name: 'Assets' },
    { id: 'animation', name: 'Animation' },
    { id: 'look', name: 'Look' },
    { id: 'audio', name: 'Audio' },
    { id: 'performance', name: 'Performance' },
    { id: 'ship', name: 'Ship' },
  ];
  const STAGE_IDS = STAGES.map((s) => s.id);
  // Only these stages work in this build; the rest are placeholders.
  const READY = new Set(['blockout']);
  const STATUSES = [
    { id: 'todo', name: 'To do' },
    { id: 'draft', name: 'Draft' },
    { id: 'done', name: 'Done' },
  ];
  // The PM's game tools (bin/anvil-mcp), listed in the left pane's Commands tab.
  const TOOLS = [
    { name: 'game_where', does: 'Finds where a new thing goes: the best spot, nearby items and their addresses.' },
    { name: 'game_get', does: 'Reads one address: an item, or a section\'s list of items.' },
    { name: 'game_set', does: 'Adds or changes the item at an address.' },
    { name: 'game_new', does: 'Starts a game from the Blockout template.' },
    { name: 'game_tell', does: 'Sends a short message to a game\'s PM, or to the main PM.' },
    { name: 'game_inbox', does: 'Reads the latest messages for one game.' },
  ];
  const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
  // The Preview pane's address, as setPreview() gave it ('' for the placeholder).
  let previewUrl = '';
  // Below this width the right pane is a sheet and the Preview pane starts folded (matches the page's phone breakpoint).
  const NARROW = '(max-width: 820px)';

  // The stage handlers by stage id: { render(container, game) }. Set by registerStage (a later stage's file).
  const stageHandlers = new Map();

  // ---- pure helpers --------------------------------------------------------------------------

  // The Preview pane's address: an absolute http(s) address or a path on this server ('/...'). Anything else (javascript:, data:,
  // a protocol-relative '//host') is refused, and the pane shows its placeholder instead. '' means none.
  function previewSrc(url) {
    const u = String(url || '').trim();
    if (/^https?:\/\/[^\s]+$/i.test(u)) return u;
    if (/^\/(?!\/)[^\s]*$/.test(u)) return u;
    return '';
  }

  const stageName = (id) => (STAGES.find((s) => s.id === id) || { name: String(id || '') }).name;
  const isStage = (id) => STAGE_IDS.includes(id);
  const sectionAddr = (section) => `${DOC}/${section}`;
  const itemAddr = (section, item) => `${DOC}/${section}/${item}`;

  // Splits an address: { doc, section, item } (item is null for a section), or null when it is not one of ours.
  function parseAddr(addr) {
    const parts = String(addr || '').split('/');
    if (parts[0] !== DOC || parts.length < 2 || parts.length > 3) return null;
    if (!parts.slice(1).every((p) => SLUG.test(p))) return null;
    return { doc: DOC, section: parts[1], item: parts[2] || null };
  }

  // The exit checks: checks/<stage>/<id>, kept on the game as checks[stage] = [{ id, title, status, text }]. A check is done when its
  // status is 'done'; text is the evidence (what was seen), optional.
  const checkAddr = (stage, id) => `checks/${stage}/${id}`;
  function parseCheckAddr(addr) {
    const p = String(addr || '').split('/');
    if (p[0] !== 'checks' || p.length !== 3 || !isStage(p[1]) || !SLUG.test(p[2])) return null;
    return { stage: p[1], id: p[2] };
  }
  const checksOf = (game, stage) => (game && game.checks && game.checks[stage]) || [];
  function findCheck(game, addr) {
    const a = parseCheckAddr(addr);
    return a ? checksOf(game, a.stage).find((c) => c.id === a.id) || null : null;
  }
  // Sets the status or the evidence of the check at an address, in place. Returns false when there is no such check.
  function setCheckFields(game, addr, fields) {
    const c = findCheck(game, addr);
    if (!c) return false;
    for (const k of ['status', 'text']) if (fields && fields[k] !== undefined) c[k] = fields[k];
    return true;
  }
  // How many of a stage's checks are done, and how many there are.
  const checkCount = (game, stage) => {
    const list = checksOf(game, stage);
    return { done: list.filter((c) => c.status === 'done').length, total: list.length };
  };

  // A new item's id: item-<time in base 36>, with -2, -3 ... added while it is taken in its section.
  function newItemId(existing, now) {
    const taken = new Set(existing || []);
    const base = `item-${Math.floor(now).toString(36).slice(-6)}`;
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    return id;
  }

  // The number of items in a game, over all its sections.
  const countItems = (game) => (game && game.sections ? game.sections.reduce((n, s) => n + (s.items || []).length, 0) : 0);

  // The left pane's outline: one row per section, with its address and item count.
  const outline = (game) => (game && game.sections ? game.sections.map((s) => ({
    id: s.id, title: s.title, addr: sectionAddr(s.id), count: (s.items || []).length,
  })) : []);

  // The item an address names in a game (null when there is none).
  function findItem(game, addr) {
    const a = parseAddr(addr);
    if (!game || !a || !a.item) return null;
    const s = (game.sections || []).find((x) => x.id === a.section);
    return (s && (s.items || []).find((i) => i.id === a.item)) || null;
  }

  // The fields of an item the doc edits. Anything else is ignored.
  const EDITABLE = ['title', 'text', 'status'];

  // Sets the edited fields of the item at an address, in place. Returns false when the item is not there.
  function setItemFields(game, addr, fields) {
    const it = findItem(game, addr);
    if (!it) return false;
    for (const k of EDITABLE) if (fields && fields[k] !== undefined) it[k] = fields[k];
    return true;
  }

  // Adds a new item to a section, in place.
  function addItemTo(game, section, item) {
    const s = (game.sections || []).find((x) => x.id === section);
    if (!s) return false;
    s.items = [...(s.items || []), item];
    return true;
  }

  // Takes an item out, in place. Returns false when it was not there.
  function removeItemFrom(game, addr) {
    const a = parseAddr(addr);
    const s = a && (game.sections || []).find((x) => x.id === a.section);
    if (!s || !a.item) return false;
    const before = (s.items || []).length;
    s.items = (s.items || []).filter((i) => i.id !== a.item);
    return s.items.length !== before;
  }

  // Unsaved edits: a map of address -> { field: value }. withEdit records one (a new map; the old one is not changed).
  function withEdit(dirty, addr, field, value) {
    return { ...(dirty || {}), [addr]: { ...((dirty || {})[addr] || {}), [field]: value } };
  }

  // Drops the edits that were saved: a field is dropped when its edit still has the value that was saved (an edit typed after the
  // save started stays). An address with no edits left is dropped.
  function clearSaved(dirty, addr, saved) {
    const out = { ...(dirty || {}) };
    if (!out[addr]) return out;
    const mine = { ...out[addr] };
    for (const k of Object.keys(saved || {})) if (mine[k] === saved[k]) delete mine[k];
    if (Object.keys(mine).length) out[addr] = mine;
    else delete out[addr];
    return out;
  }

  // A refreshed game from the server with the unsaved edits laid over it, so a field the owner is typing in keeps what he typed.
  // It returns a new object; the game it is given is not changed.
  function mergeGame(incoming, dirty) {
    if (!incoming) return null;
    const d = dirty || {};
    const checks = incoming.checks && Object.fromEntries(Object.entries(incoming.checks).map(([stage, list]) => [stage, (list || []).map((c) => {
      const over = d[checkAddr(stage, c.id)];
      return over ? { ...c, ...over } : c;
    })]));
    return {
      ...incoming,
      checks: checks || incoming.checks,
      sections: (incoming.sections || []).map((s) => ({
        ...s,
        items: (s.items || []).map((it) => {
          const over = d[itemAddr(s.id, it.id)];
          return over ? { ...it, ...over } : it;
        }),
      })),
    };
  }

  // The PM's state for the slot. A project's PM has no session yet ("none"): the slot says so.
  const pmStateText = (state) => ({ none: 'Not running yet' })[state] || (state ? String(state) : 'Not running yet');
  // Who sent a message, as the slot shows it.
  const fromLabel = (from) => (from === 'main' ? 'Main PM' : "This game's PM");

  const api = {
    STAGES, STAGE_IDS, READY, STATUSES, TOOLS,
    stageName, isStage, sectionAddr, itemAddr, parseAddr, newItemId, countItems, outline,
    previewSrc, checkAddr, parseCheckAddr, checksOf, findCheck, setCheckFields, checkCount,
    findItem, setItemFields, addItemTo, removeItemFrom, withEdit, clearSaved, mergeGame,
    pmStateText, fromLabel,
    // A stage's handler, for a later stage: render(container, game) fills the center while that stage is on show.
    registerStage(id, handler) {
      if (!isStage(id) || !handler || typeof handler.render !== 'function') throw new Error(`bad stage: ${id}`);
      stageHandlers.set(id, handler);
      if (api.refreshStage) api.refreshStage();
    },
    // The PM slot's builder: mountPm(slotEl, game) fills the slot and may return { refresh(game) }. A real PM chat replaces it.
    mountPm: null,
  };
  if (A) mount(A);
  return api;

  // ---- the page ------------------------------------------------------------------------------

  function mount(A) {
    const els = {};
    const narrowMq = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(NARROW) : null;
    let list = [];                     // the project list: { id, name, stage, rev, updated, items }
    let currentId = null;              // the project on show (kept in A.local 'game.current')
    let game = null;                   // its full game as the server last sent it
    let rev = 0;                       // game.rev, as loaded or as the last save answered
    let dirty = {};                    // unsaved edits of the game on show
    let on = false;                    // Game Studio is on show
    let loadSeq = 0;                   // a newer load of a game wins over an older one still on the way
    let pmSlot = null;                 // { id, handle } for the PM slot's current project
    const openChecks = new Set();      // the Blockout checks whose evidence box is open

    const url = (gid, tail) => `/api/studio/games/${A.enc(gid)}${tail ? '/' + tail : ''}`;

    // ---- the layout (built once, on the first enter) ----

    function build() {
      if (els.work) return;
      els.work = A.$('#game-work');
      els.name = A.el('input', { class: 'input game-name', type: 'text', maxlength: 80, placeholder: 'Game name', 'aria-label': 'Game name', onchange: renameGame });
      els.stageBtns = STAGES.map((s) => A.el('button', {
        class: 'game-stage', type: 'button', role: 'tab', 'aria-selected': 'false', tabindex: '-1', dataset: { stage: s.id },
        onclick: () => setStage(s.id),
      }, s.name));
      els.stages = A.el('div', { class: 'game-stages', role: 'tablist', 'aria-label': 'Stages' }, els.stageBtns);
      // On a phone the projects list is a sheet, opened from this button (the CSS hides the button on a desktop).
      els.projectsBtn = A.el('button', { class: 'game-projects-btn', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'game-right', onclick: () => setSheet(!els.right.classList.contains('sheet-open')) }, 'Projects');
      els.head = A.el('div', { class: 'game-head' }, els.name, els.projectsBtn, els.stages);

      els.docHead = A.el('div', { class: 'game-doc-head' },
        A.el('h2', { class: 'game-doc-title', text: 'Blockout' }),
        A.el('p', { class: 'game-doc-hint', text: 'Everything the game needs before you build it, one line at a time. Leave what you don\'t know blank. It goes on the list of things we don\'t know yet.' }));
      // The Preview pane: where the game runs in the browser. Stage 1 has the gray-box placeholder; the playable build goes in the
      // frame through setPreview(url). Sandboxed to scripts only, and never same-origin, as Web mode's preview is.
      els.previewEmpty = A.el('p', { class: 'game-preview-empty', text: 'Nothing to play yet. When the plain-shapes version is ready, it runs here.' });
      els.preview = A.el('iframe', { id: 'game-preview', class: 'game-preview-frame hidden', sandbox: 'allow-scripts', referrerpolicy: 'no-referrer', title: 'Game preview' });
      els.previewBody = A.el('div', { class: 'game-preview-body', id: 'game-preview-body' }, els.previewEmpty, els.preview);
      els.previewHead = A.el('button', { class: 'game-preview-head', type: 'button', 'aria-expanded': 'true', 'aria-controls': 'game-preview-body',
        onclick: () => setPreviewOpen(els.previewBody.classList.contains('hidden')) },
      A.el('span', { class: 'game-preview-title', text: 'Preview' }), A.el('span', { class: 'game-preview-state', text: 'Gray box' }));
      els.previewCard = A.el('section', { class: 'game-preview', 'aria-label': 'Game preview' }, els.previewHead, els.previewBody);
      // The Blockout's exit checks: a compact list under the doc's head (tick = done, Note = evidence text).
      els.checkList = A.el('ul', { class: 'game-check-list', 'aria-label': 'Blockout checks' });
      els.checks = A.el('section', { class: 'game-checks', 'aria-label': 'Before you move on' },
        A.el('h3', { class: 'game-checks-title', text: 'Before you move on' }), els.checkList);
      els.doc = A.el('div', { class: 'game-doc' }, els.docHead, els.previewCard, els.checks);
      els.stageView = A.el('div', { class: 'game-stage-view hidden' });
      els.stageCard = A.el('div', { class: 'game-card hidden' },
        A.el('h2', { class: 'game-card-title' }), A.el('p', { class: 'game-card-text' }), A.el('ul', { class: 'game-check-ro' }));
      els.empty = A.el('div', { class: 'game-card hidden' },
        A.el('h2', { class: 'game-card-title', text: 'No game yet' }),
        A.el('p', { class: 'game-card-text', text: 'Start one from the Blockout template. It is a list of what to decide before you build.' }),
        A.el('button', { class: 'game-new-btn', type: 'button', onclick: () => els.newName.focus() }, '+ New game'));
      els.loading = A.el('p', { class: 'game-loading hidden', text: 'Loading…' });
      els.main = A.el('div', { class: 'game-main' }, els.loading, els.empty, els.doc, els.stageView, els.stageCard);

      els.projects = A.el('ul', { id: 'game-projects', class: 'game-projects', 'aria-label': 'Game projects' });
      els.newName = A.el('input', { class: 'input game-new-name', id: 'game-new-name', type: 'text', maxlength: 80, placeholder: 'Name a new game', 'aria-label': 'New game name' });
      els.newBtn = A.el('button', { class: 'game-new-btn', id: 'game-new-btn', type: 'submit' }, '+ New game');
      els.newForm = A.el('form', { class: 'game-new', onsubmit: (e) => { e.preventDefault(); newGame(); } }, els.newName, els.newBtn);
      els.slot = A.el('div', { id: 'game-pm-slot', class: 'game-pm-slot' });
      els.sheetClose = A.el('button', { class: 'game-sheet-close', type: 'button', onclick: () => setSheet(false) }, 'Close');
      els.right = A.el('aside', { id: 'game-right', class: 'game-right', 'aria-label': 'Game projects' },
        A.el('div', { class: 'game-right-head' }, A.el('h3', { class: 'game-right-title', text: 'Games' }), els.sheetClose),
        els.projects, els.newForm, els.slot);
      setPreviewOpen(!(narrowMq && narrowMq.matches));

      els.body = A.el('div', { class: 'game-body' }, els.main, els.right);
      els.work.append(els.head, els.body);
    }

    // The phone's sheet with the projects: open or closed (the desktop shows the list always; the class does nothing there).
    function setSheet(open) {
      els.right.classList.toggle('sheet-open', open);
      els.projectsBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    }

    // The Preview card folds and unfolds from its head. It starts folded on a phone.
    function setPreviewOpen(open) {
      els.previewBody.classList.toggle('hidden', !open);
      els.previewHead.setAttribute('aria-expanded', open ? 'true' : 'false');
    }

    // Shows the address in the frame, or the placeholder when there is none (or it is refused by previewSrc).
    function applyPreview() {
      const src = previewSrc(previewUrl);
      if (src) {
        els.preview.src = src;
        els.preview.classList.remove('hidden');
        els.previewEmpty.classList.add('hidden');
      } else {
        els.preview.removeAttribute('src');
        els.preview.classList.add('hidden');
        els.previewEmpty.classList.remove('hidden');
      }
    }

    // ---- the project list and the selected project ----

    // The right pane's list: one row per project (name, stage chip, item count). The selected one is marked.
    function renderList() {
      A.clear(els.projects);
      if (!list.length) {
        els.projects.append(A.el('li', { class: 'game-proj-none', text: 'No games yet.' }));
        return;
      }
      for (const g of list) {
        const sel = g.id === currentId;
        els.projects.append(A.el('li', { class: 'game-proj-row' },
          A.el('button', { class: 'game-proj', type: 'button', dataset: { game: g.id }, 'aria-current': sel ? 'true' : undefined, onclick: () => { setSheet(false); pick(g.id, true); } },
            A.el('span', { class: 'game-proj-name', text: g.name }),
            A.el('span', { class: 'game-proj-meta' },
              A.el('span', { class: 'game-chip', text: stageName(g.stage) }),
              A.el('span', { class: 'game-proj-count', text: `${g.items || 0} items` })))));
      }
    }

    // Keeps the selected project's row in the list in step with the game on show (its name, stage and item count).
    function syncEntry() {
      const e = list.find((x) => x.id === currentId);
      if (e && game) Object.assign(e, { name: game.name, stage: game.stage, items: countItems(game), rev });
      renderList();
    }

    async function loadList() {
      const r = await A.get('/api/studio/games');
      list = (r && r.games) || [];
      renderList();
      return r || {};
    }

    // Shows the project list and the last project chosen on this device (or the server's, or the first one).
    async function loadAll() {
      const r = await loadList();
      const ids = list.map((g) => g.id);
      const want = [A.local.get('game.current', null), r.current, ids[0]].find((id) => id && ids.includes(id)) || null;
      if (want) await pick(want, want !== r.current);
      else {
        currentId = null;
        game = null;
        paintAll();
      }
    }

    // Selects a project: its id is kept on this device, the server is told (persist), and its game is loaded. Nothing of the
    // project on show is kept while the next one loads, so no edit can land in the wrong project.
    async function pick(id, persist) {
      if (!id) return;
      currentId = id;
      A.local.set('game.current', id);
      game = null;
      dirty = {};
      pmSlot = null;
      renderList();
      paintAll();
      if (persist) A.post('/api/studio/games/current', { id }).catch(() => {});
      await loadGame(id);
    }

    async function loadGame(id) {
      const seq = ++loadSeq;
      try {
        const r = await A.get(url(id));
        if (seq !== loadSeq || id !== currentId) return;
        game = r.game || r;
        rev = game.rev || 0;
        paintAll();
      } catch (e) {
        if (id === currentId) {
          A.toast('error', `Couldn't load the game: ${e.message}`);
          game = null;
          paintAll();
        }
      }
    }

    async function newGame() {
      const name = els.newName.value.trim();
      if (!name) { els.newName.focus(); return; }
      try {
        const r = await A.post('/api/studio/games', { name });
        els.newName.value = '';
        setSheet(false);
        await loadList();
        await pick(r.game.id, false);
      } catch (e) {
        A.toast('error', `Couldn't make the game: ${e.message}`);
      }
    }

    async function renameGame() {
      const name = els.name.value.trim();
      if (!game || !name || name === game.name) { els.name.value = game ? game.name : ''; return; }
      const gid = currentId;
      try {
        const r = await A.post(url(gid, 'rename'), { name });
        if (gid === currentId && game) {
          game.name = name;
          if (r && r.rev > rev) rev = r.rev;
          syncEntry();
          paintAll();
        }
      } catch (e) {
        A.toast('error', `Couldn't save the name: ${e.message}`);
        els.name.value = game.name;
      }
    }

    // ---- the stage bar ----

    async function setStage(id) {
      if (!game || !isStage(id) || id === game.stage) return;
      const gid = currentId;
      game.stage = id;
      syncEntry();
      paintAll();
      try {
        const r = await A.post(url(gid, 'stage'), { stage: id });
        if (gid === currentId && r && r.rev > rev) rev = r.rev;
      } catch (e) {
        A.toast('error', `Couldn't change the stage: ${e.message}`);
        loadGame(gid);
      }
    }

    // Shows the stage on show: the Blockout doc, a stage's own handler, or the card that says it comes later.
    function renderStage() {
      const st = game ? game.stage : null;
      const handler = st ? stageHandlers.get(st) : null;
      const blockout = st === 'blockout';
      els.loading.classList.toggle('hidden', !!game || !currentId);
      els.empty.classList.toggle('hidden', !!game || !!currentId);
      els.doc.classList.toggle('hidden', !game || !blockout);
      els.stageView.classList.toggle('hidden', !game || blockout || !handler);
      els.stageCard.classList.toggle('hidden', !game || blockout || !!handler);
      if (game && !blockout && handler) {
        A.clear(els.stageView);
        handler.render(els.stageView, game);
      } else if (game && !blockout) {
        const name = stageName(st);
        els.stageCard.querySelector('.game-card-title').textContent = name;
        els.stageCard.querySelector('.game-card-text').textContent = `${name} isn't built yet. Here's what it will check:`;
        const ro = els.stageCard.querySelector('.game-check-ro');
        const cnt = checkCount(game, st);
        A.clear(ro);
        for (const c of checksOf(game, st)) {
          ro.append(A.el('li', { class: `game-check-ro-row${c.status === 'done' ? ' done' : ''}` },
            A.el('span', { class: 'game-check-mark', 'aria-hidden': 'true', text: c.status === 'done' ? '✓' : '○' }),
            A.el('span', { class: 'game-check-ro-title', text: c.title || c.id }),
            c.text ? A.el('span', { class: 'game-check-ro-text', text: c.text }) : null));
        }
        els.stageCard.querySelector('.game-check-ro-count')?.remove();
        if (cnt.total) ro.before(A.el('p', { class: 'game-check-ro-count', text: `${cnt.done} of ${cnt.total} checks done` }));
      }
      for (const b of els.stageBtns) {
        const on = !!game && b.dataset.stage === game.stage;
        b.setAttribute('aria-selected', on ? 'true' : 'false');
        b.tabIndex = on ? 0 : -1;
        b.disabled = !game;
      }
      if (els.name !== document.activeElement) els.name.value = game ? game.name : '';
      els.name.disabled = !game;
    }

    // ---- the Blockout doc ----

    // Shows the doc: each section keeps its element while it lives, so a field the owner is typing in is never rebuilt under him.
    function paintDoc() {
      if (!els.doc) return;
      const view = game ? mergeGame(game, dirty) : null;
      const secs = view ? view.sections : [];
      const want = new Set(secs.map((s) => s.id));
      for (const el of [...els.doc.querySelectorAll(':scope > .game-sec')]) {
        if (!want.has(el.dataset.sec)) el.remove();
      }
      let prev = els.checks;
      for (const s of secs) {
        let el = els.doc.querySelector(`:scope > .game-sec[data-sec="${s.id}"]`);
        if (!el) el = buildSection(s);
        if (prev.nextSibling !== el) prev.after(el);
        paintSection(el, s);
        prev = el;
      }
      paintChecks();
    }

    // The Blockout's checks. A row keeps its element while it lives (a note being typed is never rebuilt under the owner).
    function paintChecks() {
      const list = game ? checksOf(game, 'blockout') : [];
      const want = new Set(list.map((c) => c.id));
      for (const li of [...els.checkList.children]) if (!want.has(li.dataset.check)) li.remove();
      let prev = null;
      for (const c of list) {
        let li = [...els.checkList.children].find((x) => x.dataset.check === c.id);
        if (!li) li = buildCheck(c.id);
        if ((prev ? prev.nextSibling : els.checkList.firstChild) !== li) { if (prev) prev.after(li); else els.checkList.prepend(li); }
        paintCheck(li, c);
        prev = li;
      }
      const cnt = checkCount(game, 'blockout');
      els.checks.querySelector('.game-checks-title').textContent = `Before you move on · ${cnt.done} of ${cnt.total}`;
    }

    function buildCheck(id) {
      const addr = checkAddr('blockout', id);
      return A.el('li', { class: 'game-check', dataset: { check: id } },
        A.el('div', { class: 'game-check-row' },
          A.el('input', { class: 'game-check-box', type: 'checkbox', 'aria-label': 'Done', onchange: (e) => commitCheck(addr, { status: e.currentTarget.checked ? 'done' : 'todo' }) }),
          A.el('span', { class: 'game-check-name' }),
          A.el('button', { class: 'game-check-open', type: 'button', onclick: () => { if (openChecks.has(id)) openChecks.delete(id); else openChecks.add(id); paintChecks(); } }, 'Note')),
        A.el('textarea', { class: 'game-check-text', rows: 2, placeholder: 'What you saw, in a line (optional)', 'aria-label': 'What you saw',
          dataset: { field: 'text' }, oninput: (e) => { autosize(e.currentTarget); edit(addr, 'text', e.currentTarget.value); },
          onchange: (e) => commitCheck(addr, { text: e.currentTarget.value }) }));
    }

    function paintCheck(li, c) {
      li.querySelector('.game-check-box').checked = c.status === 'done';
      li.querySelector('.game-check-name').textContent = c.title || c.id;
      li.dataset.status = c.status || 'todo';
      const text = li.querySelector('[data-field="text"]');
      setField(text, c.text || '');
      li.classList.toggle('open', openChecks.has(c.id) || !!c.text);
      autosize(text);
    }

    // Saves one check (status or evidence) and shows it: the local copy takes the value, as an item's does.
    async function commitCheck(addr, fields) {
      if (!game) return;
      const gid = currentId;
      try {
        const r = await A.post(url(gid, 'set'), { address: addr, ...fields });
        if (gid !== currentId || !game) return;
        setCheckFields(game, addr, fields);
        if (r && r.rev > rev) rev = r.rev;
        dirty = clearSaved(dirty, addr, fields);
        paintAll();
      } catch (e) {
        A.toast('error', `Not saved: ${e.message}`);
      }
    }

    function buildSection(s) {
      return A.el('section', { class: 'game-sec', dataset: { sec: s.id }, 'aria-label': s.title },
        A.el('h3', { class: 'game-sec-title', text: s.title }),
        A.el('p', { class: 'game-sec-hint', text: s.hint || '' }),
        A.el('ul', { class: 'game-items' }),
        A.el('button', { class: 'game-add', type: 'button', dataset: { sec: s.id }, onclick: () => addItem(s.id) }, '+ Add item'));
    }

    function paintSection(el, s) {
      const ul = el.querySelector('.game-items');
      const want = new Set(s.items.map((i) => i.id));
      for (const li of [...ul.children]) if (!want.has(li.dataset.item)) li.remove();
      let prev = null;
      for (const it of s.items) {
        const addr = itemAddr(s.id, it.id);
        let li = [...ul.children].find((x) => x.dataset.item === it.id);
        if (!li) li = buildItem(s.id, it.id, addr);
        if ((prev ? prev.nextSibling : ul.firstChild) !== li) { if (prev) prev.after(li); else ul.prepend(li); }
        paintItem(li, it, s.id);
        prev = li;
      }
    }

    // An item's row: title, status and remove on top; its address in small text; its text below. Each field saves on change
    // (blur or pick) and is held as an unsaved edit while it is typed.
    function buildItem(sec, id, addr) {
      const title = A.el('input', { class: 'input game-item-title', type: 'text', maxlength: 80, placeholder: 'Untitled', 'aria-label': 'Item title',
        dataset: { field: 'title' }, oninput: (e) => edit(addr, 'title', e.currentTarget.value), onchange: (e) => commit(addr, { title: e.currentTarget.value }) });
      const status = A.el('select', { class: 'game-item-status', 'aria-label': 'Status', dataset: { field: 'status' },
        onchange: (e) => commit(addr, { status: e.currentTarget.value }) },
      STATUSES.map((s) => A.el('option', { value: s.id, text: s.name })));
      const text = A.el('textarea', { class: 'game-item-text', rows: 2, 'aria-label': 'Text', dataset: { field: 'text' },
        oninput: (e) => { autosize(e.currentTarget); edit(addr, 'text', e.currentTarget.value); },
        onchange: (e) => commit(addr, { text: e.currentTarget.value }) });
      const remove = A.el('button', { class: 'game-item-remove', type: 'button', title: 'Remove this item', 'aria-label': 'Remove this item', onclick: () => removeItem(addr) }, '×');
      return A.el('li', { class: 'game-item', dataset: { item: id, addr } },
        A.el('div', { class: 'game-item-top' }, title, status, remove),
        A.el('span', { class: 'game-item-addr', text: addr }),
        text);
    }

    // Sets an item's row from the merged game. A field that has the focus is left alone (the owner is typing in it).
    function paintItem(li, it, sec) {
      setField(li.querySelector('[data-field="title"]'), it.title || '');
      setField(li.querySelector('[data-field="status"]'), it.status || 'todo');
      const text = li.querySelector('[data-field="text"]');
      setField(text, it.text || '');
      text.placeholder = it.hint || 'A line or two. Skip it until you know the answer.';
      li.dataset.status = it.status || 'todo';
      autosize(text);
    }
    const setField = (el, v) => {
      if (document.activeElement === el || el.value === v) return;
      el.value = v;
    };
    const autosize = (ta) => { ta.style.height = 'auto'; ta.style.height = `${ta.scrollHeight}px`; };

    function edit(addr, field, value) {
      dirty = withEdit(dirty, addr, field, value);
    }

    // Saves changed fields of one item. The answer's rev is kept; the local copy takes the values, so nothing is shown twice.
    async function commit(addr, fields) {
      if (!game) return;
      const gid = currentId;
      try {
        const r = await A.post(url(gid, 'set'), { address: addr, ...fields });
        if (gid !== currentId || !game) return;
        setItemFields(game, addr, fields);
        if (r && r.rev > rev) rev = r.rev;
        dirty = clearSaved(dirty, addr, fields);
        syncEntry();
        paintDoc();
        A.studio.refreshLeft();
      } catch (e) {
        A.toast('error', `Not saved: ${e.message}`);
      }
    }

    // A new item in a section, with a stable id (the address is its id, so it never changes when its title does).
    async function addItem(sec) {
      if (!game) return;
      const s = game.sections.find((x) => x.id === sec);
      if (!s) return;
      const id = newItemId(s.items.map((i) => i.id), Date.now());
      const addr = itemAddr(sec, id);
      const gid = currentId;
      try {
        const r = await A.post(url(gid, 'set'), { address: addr, title: 'New item', status: 'todo' });
        if (gid !== currentId || !game) return;
        if (r && r.rev > rev) rev = r.rev;
        addItemTo(game, sec, { id, title: 'New item', text: '', status: 'todo', hint: '' });
        syncEntry();
        paintDoc();
        A.studio.refreshLeft();
        const title = els.doc.querySelector(`[data-addr="${addr}"] [data-field="title"]`);
        if (title) { title.focus(); title.select(); }
      } catch (e) {
        A.toast('error', `Couldn't add the item: ${e.message}`);
      }
    }

    async function removeItem(addr) {
      if (!game) return;
      if (!(await A.confirm('Remove this item?', addr, 'Remove'))) return;
      const gid = currentId;
      try {
        const r = await A.post(url(gid, 'remove'), { address: addr });
        if (gid !== currentId || !game) return;
        removeItemFrom(game, addr);
        if (r && r.rev > rev) rev = r.rev;
        dirty = { ...dirty };
        delete dirty[addr];
        syncEntry();
        paintDoc();
        A.studio.refreshLeft();
      } catch (e) {
        A.toast('error', `Couldn't remove the item: ${e.message}`);
      }
    }

    // ---- the PM slot ----

    // The slot for the project on show: its PM (built by mountPm, or refreshed) and nothing else. Mounting again is for a
    // different project only, so the brief's open state stays when the messages change.
    function renderSlot() {
      const slot = els.slot;
      if (!game) {
        // A project that is loading keeps the slot as it is; no project at all says so.
        if (currentId) return;
        A.clear(slot);
        slot.removeAttribute('data-game');
        slot.removeAttribute('data-pm-key');
        slot.append(A.el('p', { class: 'game-pm-none', text: 'Pick a game to see its PM.' }));
        pmSlot = null;
        return;
      }
      slot.dataset.game = game.id;
      slot.dataset.pmKey = (game.pm && game.pm.key) || `gpm:${game.id}`;
      if (pmSlot && pmSlot.id === game.id && pmSlot.handle && pmSlot.handle.refresh) {
        pmSlot.handle.refresh(game);
        return;
      }
      A.clear(slot);
      const handle = api.mountPm(slot, game) || null;
      pmSlot = { id: game.id, handle };
    }

    // The default PM slot: the project's name, its PM's state, the starting brief (collapsed) and the messages between the PMs.
    // There is no chat input: a real PM session replaces this by setting A.gameStudio.mountPm (see docs/game-studio.md).
    function defaultMountPm(slot, g) {
      const name = A.el('span', { class: 'game-pm-name', text: g.name });
      const state = A.el('span', { class: 'game-pm-state', text: pmStateText(g.pm && g.pm.state) });
      const brief = A.el('pre', { class: 'game-pm-brief', text: 'Loading what the PM knows…' });
      const log = A.el('ul', { class: 'game-pm-log', 'aria-label': 'Messages between the PMs' });
      slot.append(
        A.el('div', { class: 'game-pm-head' }, A.el('span', { class: 'game-pm-kicker', text: "This game's PM" }), name),
        A.el('p', { class: 'game-pm-line' }, state),
        A.el('details', { class: 'game-pm-details' }, A.el('summary', { text: 'What the PM starts with' }), brief),
        A.el('div', { class: 'game-pm-sub', text: 'Messages with the main PM' }),
        log,
        A.el('p', { class: 'game-pm-note', text: 'Each game has its own PM. Live chat with it comes in a later step. For now, the messages between the main PM and this game show up here.' }));
      const gid = g.id;
      A.get(url(gid, 'brief')).then((r) => { if (gid === currentId) brief.textContent = r.text || ''; },
        () => { brief.textContent = "Couldn't load it."; });
      const loadLog = () => A.get(url(gid, 'msgs?n=10')).then((r) => {
        if (gid !== currentId) return;
        renderLog(log, (r && r.msgs) || []);
      }, () => {});
      loadLog();
      return {
        refresh(next) {
          name.textContent = next.name;
          state.textContent = pmStateText(next.pm && next.pm.state);
          loadLog();
        },
      };
    }

    function renderLog(ul, msgs) {
      A.clear(ul);
      if (!msgs.length) { ul.append(A.el('li', { class: 'game-pm-msg-none', text: 'No messages yet.' })); return; }
      for (const m of [...msgs].sort((a, b) => a.n - b.n)) {
        ul.append(A.el('li', { class: 'game-pm-msg' },
          A.el('span', { class: 'game-pm-from', text: fromLabel(m.from) }),
          A.el('span', { class: 'game-pm-time', text: A.fmtTime ? A.fmtTime(m.ts) : '' }),
          A.el('span', { class: 'game-pm-text', text: m.text || '' })));
      }
    }

    // ---- painting ----

    function paintAll() {
      if (!els.work) return;
      renderList();
      renderStage();
      paintDoc();
      renderSlot();
      A.studio.refreshLeft();
    }

    // ---- the websocket and the left pane ----

    // studio.game: a change to a project. The list is fetched when it changed; the game on show is fetched when its rev moved
    // (the merge keeps what the owner is typing). The PM slot's messages are refreshed too.
    function onGameMsg(m) {
      if (!m || typeof m !== 'object' || !els.work) return;
      if (m.list) loadList().catch(() => {});
      if (!currentId || m.game !== currentId) return;
      if (m.rev > rev) loadGame(currentId);
      else if (pmSlot && pmSlot.handle && pmSlot.handle.refresh && game) pmSlot.handle.refresh(game);
    }

    // The left pane: the outline (a click scrolls the doc to the section), the history, and the PM's commands.
    function left(which, panel) {
      A.clear(panel);
      if (which === 'history') {
        panel.append(A.el('p', { class: 'game-left-note', text: 'Each item saves when you leave its field.' }));
        return;
      }
      if (which === 'commands') {
        panel.append(A.el('p', { class: 'game-left-note', text: 'Your PM can use these. Each one reads or writes one address.' }));
        panel.append(A.el('ul', { class: 'game-cmds' }, TOOLS.map((t) => A.el('li', { class: 'game-cmd' },
          A.el('code', { text: t.name }), A.el('span', { text: t.does })))));
        return;
      }
      if (!game) {
        panel.append(A.el('p', { class: 'game-left-note', text: 'No game yet.' }));
        return;
      }
      for (const row of outline(game)) {
        panel.append(A.el('button', { class: 'game-outline-row', type: 'button', onclick: () => jump(row.id) },
          A.el('span', { class: 'game-outline-title', text: row.title }),
          A.el('span', { class: 'game-outline-addr', text: `${row.addr} · ${row.count}` })));
      }
    }

    // Scrolls the doc to a section, and folds the left pane on a phone (where it opens over the center).
    function jump(sec) {
      const el = els.doc.querySelector(`:scope > .game-sec[data-sec="${sec}"]`);
      if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
      const aside = A.$('.studio-left');
      if (aside) aside.classList.remove('open');
    }

    // The item the owner is typing in, as an address, for the PM (studio.js selected()); '' when none.
    function selected() {
      const row = document.activeElement && document.activeElement.closest ? document.activeElement.closest('.game-item') : null;
      return row && els.doc && els.doc.contains(row) ? row.dataset.addr : '';
    }

    A.on('studio.game', onGameMsg);
    A.on('snapshot', () => { if (on) loadAll().catch(() => {}); });

    A.studio.register('game', {
      pageLabel: 'Outline',
      enter() {
        build();
        on = true;
        els.work.classList.remove('hidden');
        A.clear(A.$('#studio-tools'));
        loadAll().catch((e) => A.toast('error', `Game Studio didn't load: ${e.message}`));
      },
      leave() {
        on = false;
        if (els.work) els.work.classList.add('hidden');
      },
      left,
      media: (body) => { body.textContent = "Assets aren't built yet. They come with the Assets stage."; },
      selected,
    });

    api.refreshStage = () => { if (on && game) renderStage(); };
    // The address the Preview pane runs (the playable build, later). '' puts the placeholder back.
    api.setPreview = (url) => {
      previewUrl = typeof url === 'string' ? url : '';
      if (els.preview) applyPreview();
    };
    api.mountPm = defaultMountPm;
    A.gameStudio = api;
  }
});
