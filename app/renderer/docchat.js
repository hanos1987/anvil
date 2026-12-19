'use strict';
// Anvil renderer: the Project Manager chat beside a shared doc. The doc tab shows the PM view itself (the same element the PM
// tab shows, moved here, so it is the same conversation). Wide: a column on the right of the doc, as wide as the owner set it, that
// he can drag wider or narrower, or fold to a tab on the edge. Narrow (820 px and less): a sheet up from the bottom, opened
// with a round button. A.docChat.attach(body, docId) puts the chat in a doc's body, release(body) takes it back to the PM tab's
// place, and show() brings it on screen (false when no doc has it, so the caller can switch to the PM tab instead).
// The chat is scoped to the doc it is in: only that doc's rows show, unless the owner turns on Show all chat (kept per viewer).
// Above the PM view sits the Links and images area (doclinks.js), for the same doc.
(function (A) {
  const MIN_W = 300;        // the narrowest the chat column gets
  const DOC_MIN_W = 420;    // the doc keeps at least this much width beside the column
  const DEFAULT_W = 380;
  const STEP = 16;          // how far an arrow key moves the divider
  const narrowMq = window.matchMedia('(max-width: 820px)');

  let panel = null, rail = null, divider = null, hideBtn = null, slot = null;  // made once, on the first attach
  let owner = null;         // the doc body the chat is in, or null
  let saved = DEFAULT_W;    // the width the owner chose (kept even where the window is too small for it)
  let width = DEFAULT_W;    // the width in use: the saved one, clamped to the doc body
  let collapsed = false;    // wide: the column is folded to the rail (saved)
  let sheetOpen = false;    // narrow: the sheet is up (not saved)
  let drag = null;          // the divider drag in progress, if any
  let docId = null;         // the doc the chat is in, or null
  let showAll = A.local.get('docChat.showAll', false) === true;  // Show all chat: every row shows, not only this doc's
  let showAllBtn = null;    // the Show all chat toggle in the head

  // A number from storage, or the default when the stored value is not one.
  const num = (v, d) => (typeof v === 'number' && isFinite(v) ? v : d);

  // The width the column may have in a body: at least MIN_W, and the doc keeps DOC_MIN_W beside it.
  function maxWidth(body) {
    return Math.max(MIN_W, body.clientWidth - DOC_MIN_W);
  }
  function clamp(w, body) {
    return Math.min(maxWidth(body), Math.max(MIN_W, Math.round(w)));
  }

  // Makes the panel, its divider, head, hide button, slot and rail. Done once, on the first attach.
  function build() {
    saved = num(A.local.get('docChat.width', DEFAULT_W), DEFAULT_W);
    collapsed = A.local.get('docChat.collapsed', false) === true;

    slot = A.el('div', { class: 'doc-chat-slot' });
    hideBtn = A.el('button', { class: 'icon-btn doc-chat-hide', type: 'button', title: 'Hide chat', 'aria-label': 'Hide chat' }, A.icon('chevron', 16));
    showAllBtn = A.el('button', { class: 'toggle-btn tiny doc-chat-all', type: 'button', 'aria-pressed': showAll ? 'true' : 'false',
      title: "Show every message in the chat, not only this doc's" }, 'Show all chat');
    showAllBtn.addEventListener('click', () => setShowAll(!showAll));
    divider = A.el('div', { class: 'doc-chat-divider', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': 'Resize the chat', 'aria-valuemin': String(MIN_W), tabindex: '0' });
    const inner = A.el('div', { class: 'doc-chat-inner' },
      A.el('div', { class: 'doc-chat-head' }, A.el('span', { class: 'side-title', text: 'Project Manager' }), showAllBtn, hideBtn),
      A.doclinks.build(),
      slot);
    panel = A.el('aside', { class: 'doc-chat', role: 'complementary', 'aria-label': 'Project Manager chat' }, divider, inner);
    rail = A.el('button', { class: 'doc-chat-rail', type: 'button', 'aria-label': 'Show the Project Manager chat', 'aria-expanded': 'false' },
      A.icon('comment', 16), A.el('span', { class: 'doc-chat-rail-text', text: 'Project Manager' }));

    hideBtn.addEventListener('click', hide);
    rail.addEventListener('click', () => show());
    // A message or a reply tagged to this doc (or the owner's own) may bring a picture, a link or a folder: the area is fetched again.
    A.on('pm.entry', (entry) => { if (owner && docId && entry.docId === docId && !entry.guest) A.doclinks.refresh(); });

    // Dragging the divider: the column follows the pointer, and the new width is kept on release.
    divider.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || narrowMq.matches || !owner) return;
      e.preventDefault();
      drag = { x: e.clientX, w: width, moved: false };
      divider.classList.add('dragging');
      divider.setPointerCapture(e.pointerId);
    });
    divider.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const next = clamp(drag.w + (drag.x - e.clientX), owner);
      drag.moved = drag.moved || next !== width;
      setWidth(next, false);
    });
    const endDrag = () => {
      if (!drag) return;
      if (drag.moved) keep(width);
      drag = null;
      divider.classList.remove('dragging');
    };
    divider.addEventListener('pointerup', endDrag);
    divider.addEventListener('pointercancel', endDrag);
    // The arrow keys move the divider by a step; Home and End go to the narrowest and the widest.
    divider.addEventListener('keydown', (e) => {
      if (narrowMq.matches || !owner) return;
      let next = null;
      if (e.key === 'ArrowLeft') next = width + STEP;
      else if (e.key === 'ArrowRight') next = width - STEP;
      else if (e.key === 'Home') next = MIN_W;
      else if (e.key === 'End') next = maxWidth(owner);
      if (next === null) return;
      e.preventDefault();
      setWidth(clamp(next, owner), true);
    });

    window.addEventListener('resize', refit);
    narrowMq.addEventListener('change', refit);
  }

  // Show all chat on or off: every row shows (or only this doc's again). Kept for this viewer.
  function setShowAll(on) {
    showAll = on;
    A.local.set('docChat.showAll', on);
    showAllBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    A.pm.setScope(docId, showAll);
  }

  // Keeps a width the owner chose, for the next time the owner opens the chat.
  function keep(w) {
    saved = w;
    A.local.set('docChat.width', w);
  }

  // Sets the width in use. With keep, it is also the saved one.
  function setWidth(w, save) {
    width = w;
    if (save) keep(w);
    apply();
  }

  // Puts the state on the panel, the rail and the divider: the width, folded or sheet, and the values the screen reader reads.
  function apply() {
    panel.style.setProperty('--chat-w', width + 'px');
    panel.dataset.collapsed = collapsed ? 'true' : 'false';
    panel.dataset.sheet = sheetOpen ? 'open' : 'closed';
    const shown = narrowMq.matches ? sheetOpen : !collapsed;
    rail.setAttribute('aria-expanded', shown ? 'true' : 'false');
    divider.setAttribute('aria-valuenow', String(width));
    divider.setAttribute('aria-valuemax', String(maxWidth(owner)));
  }

  // The width is worked out again from the saved one when the window or the doc's width changes. The saved one stays.
  function refit() {
    if (!owner) return;
    width = clamp(saved, owner);
    apply();
  }

  // The transcript goes to its newest message when the chat comes on screen. (Moving the view out of the tab lost its scroll.)
  function pinBottom() {
    const sc = A.pm.scroller && A.pm.scroller();
    if (sc) sc.scrollTop = sc.scrollHeight;
  }

  // Brings the chat on screen: the sheet opens (narrow), or the column comes out of the rail (wide). False when no doc has it.
  function show() {
    if (!owner) return false;
    if (narrowMq.matches) sheetOpen = true;
    else {
      collapsed = false;
      A.local.set('docChat.collapsed', false);
    }
    apply();
    pinBottom();
    return true;
  }

  // Folds the chat away: the sheet closes (narrow), or the column folds to the rail (wide). Focus goes to the rail.
  function hide() {
    if (narrowMq.matches) sheetOpen = false;
    else {
      collapsed = true;
      A.local.set('docChat.collapsed', true);
    }
    apply();
    rail.focus();
  }

  A.docChat = {
    // Puts the chat in a doc's body and the PM view in the chat's slot, scoped to that doc (docId), with the doc's links and
    // images area fetched again. A chat that was in another body goes back first.
    attach(body, id) {
      if (owner && owner !== body) this.release(owner);
      if (!panel) build();
      docId = id || null;
      if (owner !== body) {
        owner = body;
        sheetOpen = false;
        body.append(panel, rail);
      }
      const pm = document.getElementById('view-pm');
      if (pm) {
        if (pm.parentNode !== slot) slot.append(pm);
        pm.classList.remove('hidden');
      }
      A.pm.setScope(docId, showAll);
      A.doclinks.setDoc(docId);
      refit();
      if (!collapsed && !narrowMq.matches) pinBottom();
    },

    // Takes the chat out of a doc's body. The PM view goes back to the views, where the PM tab keeps it. Does nothing for other bodies.
    release(body) {
      if (!owner || owner !== body) return;
      const pm = document.getElementById('view-pm');
      if (pm) {
        A.$('#views').prepend(pm);
        // The PM tab is the one on screen only once the tabs have switched (T.activate sets it after this); until then it is left as it is.
        if (A.tabs.activeId === 'pm') pm.classList.remove('hidden');
      }
      panel.remove();
      rail.remove();
      owner = null;
      docId = null;
      sheetOpen = false;
      // The PM tab shows every row again, and the links area leaves with the doc.
      A.pm.setScope(null, false);
      A.doclinks.setDoc(null);
    },

    show,
    // Folds the chat away (the PM's ui_set_pane in a Studio mode). Does nothing when no body has it.
    hide() {
      if (owner) hide();
    },
  };
})(window.A);
