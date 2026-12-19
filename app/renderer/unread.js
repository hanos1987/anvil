'use strict';
// Anvil renderer: unread Project Manager replies. The server keeps the list (A.state.unread, the same on every device).
// This file runs the top bar pills (the unread count, the Needs you count and Mark all read), the unread list under the
// unread pill (oldest first, Mark all read at its foot), the ticks, and the auto-mark:
// a reply that stays on screen for a second while the window has focus counts as read. On screen means at least 60% of the
// reply is visible, or its visible part fills at least 60% of the chat's height (a reply taller than the chat can never be
// 60% visible, so a long one on a phone would stay unread). The rows are drawn in pm.js,
// which also moves the chat to one. It also says which doc tabs and sub-pages have unread replies (the blue dots, drawn in tabs.js
// and docview.js).
(function (A) {
  const U = (A.unread = {});
  A.state.unread = { items: [], count: 0, attention: 0 };
  const unreadPill = A.$('#unread-pill'), countText = A.$('#unread-count');
  const attentionPill = A.$('#attention-pill'), attentionCount = A.$('#attention-count'), attentionWord = A.$('#attention-word');
  const allRead = A.$('#unread-allread');
  const menu = A.$('#unread-menu');
  let menuOpen = false, hoverOpened = false, hoverTimer = null;
  const VISIBLE = 0.6;     // share of a row that must be on screen
  const VIEWPORT = 0.6;    // share of the chat's height a tall row's visible part must cover instead
  const SEEN_MS = 1000;    // how long it must stay on screen before it counts as seen
  const BATCH_MS = 250;    // seen ids go to the server in one request after this long

  // ---- state -----------------------------------------------------------------------------------
  // Takes a list the server sent or answered with, and tells the chat and the pills about it.
  function apply(list) {
    if (!list || !Array.isArray(list.items)) return;
    A.state.unread = list;
    A.emit('pm.unread');
  }
  // Marks some replies read (a tick, or the page itself when it saw them: auto). A failed tick says so; a failed auto-mark
  // is tried again the next time the row is on screen.
  U.markRead = async (ids, auto) => {
    try { apply(await A.post('/api/pm/unread/read', auto ? { ids, auto: true } : { ids })); } catch (err) {
      if (!auto) A.toast('error', "Couldn't mark that read: " + err.message);
    }
  };
  U.markAll = async () => {
    try { apply(await A.post('/api/pm/unread/read-all')); } catch (err) { A.toast('error', "Couldn't mark them read: " + err.message); }
  };

  // ---- where the unread replies are (the blue dots) ----------------------------------------------
  // The docs that have an unread reply in them: the doc each reply came from, and every doc above it up to the top-level doc
  // (A.docs.ancestorsOf gives the path, the doc itself last). The tab strip and the pages row put a blue dot on these. A reply
  // from the PM tab has no docId, so it adds nothing here.
  U.docIdsWithUnread = () => {
    const out = new Set();
    for (const item of A.state.unread.items || []) {
      if (!item.docId) continue;
      out.add(item.docId);
      for (const id of A.docs.ancestorsOf(item.docId)) out.add(id);
    }
    return out;
  };
  // True when the PM tab has any unread reply (the count the pill shows).
  U.hasUnread = () => (A.state.unread.count || 0) > 0;
  // True when a doc (or a sub-page of any depth) has an unread reply under it, or is the doc one is in.
  U.docHasUnread = (docId) => U.docIdsWithUnread().has(docId);
  // Who wants to hear when the list changes (the pages rows redraw their dots). Each one returns a function that stops it.
  const listeners = new Set();
  U.onChange = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };

  // ---- top bar pills -----------------------------------------------------------------------------
  // The unread pill is hidden at 0, and so is Mark all read (a tick). The Needs you pill shows only when a reply is flagged.
  // The top bar stays one row: app.css lets the side columns size to the pills (the has-pills class).
  function render() {
    const u = A.state.unread || {};
    const count = u.count || 0, attention = u.attention || 0;
    unreadPill.classList.toggle('hidden', !count);
    countText.textContent = count;
    attentionPill.classList.toggle('hidden', !attention);
    attentionCount.textContent = attention;
    attentionWord.textContent = attention === 1 ? 'needs you' : 'need you';
    // The words are hidden below 1800 px (app.css), so the pills are named here.
    unreadPill.setAttribute('aria-label', count + ' unread, show the list');
    attentionPill.setAttribute('aria-label', attention + ' ' + attentionWord.textContent + ', jump to the first');
    allRead.classList.toggle('hidden', !count);
    A.$('#topbar').classList.toggle('has-pills', !!(count || attention));
    if (!count) closeMenu(false);
    else if (menuOpen) paintMenu();
  }

  // ---- the unread list -------------------------------------------------------------------------
  // Opens under the unread pill: every unread reply, oldest first, one line each (time and a short preview). A line jumps to
  // that reply in the chat, and the reply clears there by the visibility rule. Mark all read sits at the foot. A mouse hovering
  // the pill opens it too (it closes when the mouse leaves both the pill and the list); a click keeps it open.
  function paintMenu() {
    A.clear(menu);
    const items = A.state.unread.items || [];
    menu.append(A.el('div', { class: 'pins-head' }, A.el('span', { class: 'pins-title', text: 'Unread' })),
      A.el('div', { class: 'pins-list' }, items.map(listRow)),
      A.el('div', { class: 'pins-foot' }, A.el('button', { class: 'pins-btn', type: 'button', onclick: () => U.markAll() }, 'Mark all read')));
    place();
  }
  function listRow(item) {
    const row = A.el('div', { class: 'pins-row unread-row', role: 'button', tabindex: '0', dataset: { id: item.id } },
      A.el('div', { class: 'pins-main' },
        A.el('div', { class: 'pins-who', text: (item.ts ? A.fmtTime(item.ts) : '') }),
        A.el('div', { class: 'pins-preview', text: item.preview || '' })));
    row.addEventListener('click', () => jumpFromList(item));
    row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); jumpFromList(item); } });
    return row;
  }
  // Moves the chat to the reply, and closes the list once it is shown. A reply that is no longer in the chat history cannot be
  // shown, so the list stays open and a toast says so (goTo does that).
  function jumpFromList(item) {
    goTo(item).then((res) => { if (res === 'shown') closeMenu(false); });
  }
  function openMenu(byHover) {
    if (menuOpen || !(A.state.unread.count || 0)) return;
    menuOpen = true;
    hoverOpened = !!byHover;
    menu.classList.remove('hidden');
    unreadPill.setAttribute('aria-expanded', 'true');
    paintMenu();
  }
  function closeMenu(refocus) {
    clearTimeout(hoverTimer);
    if (!menuOpen) return;
    menuOpen = false;
    hoverOpened = false;
    menu.classList.add('hidden');
    unreadPill.setAttribute('aria-expanded', 'false');
    if (refocus) unreadPill.focus();
  }
  // Puts the list under the pill, pulled in from the screen edges so it always fits (a phone is 390 px wide).
  function place() {
    if (!menuOpen) return;
    const r = unreadPill.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px';
  }
  // Hover (mouse only): opens at once, and closes shortly after the mouse leaves the pill and the list (the gap is bridged).
  const hoverOff = () => { clearTimeout(hoverTimer); hoverTimer = setTimeout(() => { if (hoverOpened) closeMenu(false); }, 180); };
  const hoverOn = () => { clearTimeout(hoverTimer); if (!menuOpen) openMenu(true); };
  unreadPill.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') hoverOn(); });
  unreadPill.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hoverOff(); });
  menu.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') clearTimeout(hoverTimer); });
  menu.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hoverOff(); });
  unreadPill.addEventListener('click', () => {
    if (menuOpen && !hoverOpened) closeMenu(false);
    else if (menuOpen) hoverOpened = false;   // a click keeps a hover-opened list open
    else openMenu(false);
  });
  document.addEventListener('pointerdown', (e) => { if (menuOpen && !menu.contains(e.target) && !unreadPill.contains(e.target)) closeMenu(false); });
  document.addEventListener('keydown', (e) => { if (menuOpen && e.key === 'Escape') closeMenu(true); });
  window.addEventListener('resize', place);

  // ---- jumps -----------------------------------------------------------------------------------
  // Moves the chat to the reply, in whichever tab it is (A.pm.jump picks the tab and loads the reply if it is not drawn).
  // Resolves to A.pm.jump's answer. A reply that is no longer in the chat history gets a toast here.
  function goTo(item) {
    if (!item) return Promise.resolve(null);
    return A.pm.jump(item.id).then((res) => {
      if (res === 'gone') A.toast('info', A.pm.goneText, 6000);
      return res;
    });
  }
  // The list is oldest first, so the first flagged reply is the oldest one. Every flagged reply counts, drawn or not.
  U.jumpAttention = () => goTo((A.state.unread.items || []).find((i) => i.attention));
  attentionPill.addEventListener('click', () => U.jumpAttention());
  allRead.addEventListener('click', () => U.markAll());
  allRead.append(A.icon('check', 14));

  // ---- auto-mark -------------------------------------------------------------------------------
  // A reply counts as seen once it has been on screen for a second while the window has focus. On screen (U.countsAsSeen):
  // at least 60% of the reply is visible, or the visible part covers at least 60% of the chat's height, so a reply taller than
  // the chat counts once it fills most of the chat. The observer reports at every 1% step, so a tall reply's visible part is
  // caught as it grows. Only replies that need the owner's attention are never watched: a tick or Mark all read clears those.
  // Anything not on screen stays unread. Rows already on screen when the window gains focus start their timers then.
  const watching = new Map();  // entry id -> the row being watched
  const onScreen = new Set();  // ids of watched rows that count as on screen (U.countsAsSeen)
  const timers = new Map();    // entry id -> timer that counts the row as seen
  const seen = new Set();      // ids waiting for the next batch
  let observer = null, batchTimer = null;

  const focused = () => document.hasFocus() && document.visibilityState === 'visible';

  // The rule for a row being on screen, as a pure function so the tests can check it. A row counts when at least 60% of it is
  // visible (ratio), or when its visible part (visibleH, in px) covers at least 60% of the chat viewport's height (rootH).
  // rootH is null when the browser gives no root bounds: then only the ratio rule applies.
  U.countsAsSeen = ({ ratio, visibleH, rootH }) => {
    if (ratio >= VISIBLE) return true;
    if (!(rootH > 0)) return false;
    return (visibleH || 0) >= VIEWPORT * rootH;
  };
  // Every 1% step, from 0 (the row leaving) to 1. The browser reports only when the ratio crosses a step, so coarse steps
  // would miss the moment a tall row's visible part grows past the viewport rule. U.countsAsSeen still decides.
  const STEPS = Array.from({ length: 101 }, (_, i) => i / 100);
  // The observer is made once the chat exists (its scroller is the root). It returns null where the browser has none.
  function ensureObserver() {
    if (observer || !('IntersectionObserver' in window) || !A.pm.scroller()) return observer;
    observer = new IntersectionObserver((entries) => {
      for (const en of entries) {
        const id = en.target.dataset.id;
        const rootH = en.rootBounds ? en.rootBounds.height : null;
        if (U.countsAsSeen({ ratio: en.intersectionRatio, visibleH: en.intersectionRect.height, rootH })) { onScreen.add(id); startTimer(id); } else { onScreen.delete(id); stopTimer(id); }
      }
    }, { root: A.pm.scroller(), threshold: STEPS });
    return observer;
  }
  // Watches the plain unread replies that are drawn, and lets go of rows that are read or were drawn again.
  function refresh() {
    const io = ensureObserver();
    if (!io) return;   // no observer, so nothing can be seen (and nothing is watched)
    const want = new Map();
    for (const item of A.state.unread.items || []) {
      if (item.attention) continue;
      const node = A.pm.rowFor(item.id);
      if (node) want.set(item.id, node);
    }
    for (const [id, node] of watching) {
      if (want.get(id) === node) continue;
      io.unobserve(node);
      watching.delete(id);
      onScreen.delete(id);
      stopTimer(id);
    }
    for (const [id, node] of want) {
      if (watching.has(id)) continue;
      watching.set(id, node);
      io.observe(node);
    }
  }
  function startTimer(id) {
    if (timers.has(id) || !focused()) return;
    timers.set(id, setTimeout(() => {
      timers.delete(id);
      if (onScreen.has(id) && focused()) queueSeen(id);
    }, SEEN_MS));
  }
  function stopTimer(id) { clearTimeout(timers.get(id)); timers.delete(id); }
  function queueSeen(id) {
    seen.add(id);
    if (!batchTimer) batchTimer = setTimeout(flushSeen, BATCH_MS);
  }
  // Sends the seen ids in one request. Entries that need attention are left out even if they were queued.
  function flushSeen() {
    batchTimer = null;
    const ids = [...seen].filter((id) => (A.state.unread.items || []).some((i) => i.id === id && !i.attention)).slice(0, 200);
    seen.clear();
    if (ids.length) U.markRead(ids, true);
  }
  const startOnScreen = () => { for (const id of onScreen) startTimer(id); };
  window.addEventListener('focus', startOnScreen);
  document.addEventListener('visibilitychange', startOnScreen);

  // ---- wiring ----------------------------------------------------------------------------------
  // The snapshot's own handler in pm.js draws the rows, so this one waits a tick to find them.
  A.on('snapshot', () => setTimeout(() => { render(); refresh(); }, 0));
  A.on('pm.unread', () => { render(); refresh(); for (const fn of [...listeners]) fn(); });
  render();
})(window.A);
