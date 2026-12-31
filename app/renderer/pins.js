'use strict';
// Anvil renderer: pinned messages. The server keeps the list (A.state.pins, the same on every device). This file runs the
// Pinned pill in the top bar (its count), the popover under it (newest pin first, each with Jump and Unpin), and the
// toggle that the pin in each message's time line calls. The pins in the chat itself are drawn in pm.js.
(function (A) {
  const PN = (A.pins = {});
  A.state.pins = { items: [], count: 0 };
  const pill = A.$('#pins-pill'), countText = A.$('#pins-count');
  const menu = A.$('#pins-menu');
  const expanded = new Set();  // ids of rows shown in full (a pin too old for the chat, see jumpTo)
  let open = false;

  // ---- state -----------------------------------------------------------------------------------
  // Takes a list the server sent or answered with, and tells the chat, the pill and the popover about it.
  function apply(list) {
    if (!list || !Array.isArray(list.items)) return;
    A.state.pins = list;
    A.emit('pm.pins');
  }
  PN.has = (id) => (A.state.pins.items || []).some((i) => i.id === id);
  PN.pin = async (id) => {
    try { apply(await A.post('/api/pm/pins', { id })); } catch (err) { A.toast('error', "Couldn't pin that: " + err.message); }
  };
  PN.unpin = async (id) => {
    try { apply(await A.del('/api/pm/pins/' + A.enc(id))); } catch (err) { A.toast('error', "Couldn't unpin that: " + err.message); }
  };
  // The pin in a message's time line: pins it, or unpins it when it already is pinned.
  PN.toggle = (id) => (PN.has(id) ? PN.unpin(id) : PN.pin(id));

  // ---- the pill ------------------------------------------------------------------------------
  // The pill is hidden at 0 pins. The top bar gets the has-pins class so app.css sizes its side columns to the pills (the
  // same way has-pills does for the unread pills; unread.js owns has-pills, so this one is kept apart).
  function render() {
    const count = (A.state.pins.items || []).length;
    pill.classList.toggle('hidden', !count);
    countText.textContent = count;
    // Below 1800 px the word is hidden (app.css), so the name is given here.
    pill.setAttribute('aria-label', count + (count === 1 ? ' pinned message' : ' pinned messages'));
    A.$('#topbar').classList.toggle('has-pins', !!count);
    if (!count) close(false);
    else if (open) paint();
  }

  // ---- the popover -----------------------------------------------------------------------------
  // Opens under the pill, newest pin first. Each row: who wrote it and the time, the summary the PM gave (bold, if any),
  // a one-line preview, then Jump and Unpin. Escape and a click outside close it.
  function paint() {
    A.clear(menu);
    const items = A.state.pins.items || [];
    menu.append(A.el('div', { class: 'pins-head' }, A.el('span', { class: 'pins-title', text: 'Pinned' })),
      A.el('div', { class: 'pins-list' }, items.map(row)));
    place();
  }
  function row(item) {
    const jump = A.el('button', { class: 'pins-btn', type: 'button', title: 'Show it in the chat' }, 'Jump');
    jump.addEventListener('click', () => jumpTo(item));
    const unpin = A.el('button', { class: 'pins-btn quiet', type: 'button', title: 'Unpin' }, 'Unpin');
    unpin.addEventListener('click', () => PN.unpin(item.id));
    const main = A.el('div', { class: 'pins-main' },
      A.el('div', { class: 'pins-who', text: (item.role === 'pm' ? 'PM' : A.owner.label) + ' · ' + A.fmtTime(item.ts) }),
      item.summary ? A.el('div', { class: 'pins-summary', text: item.summary }) : null,
      expanded.has(item.id)
        ? A.el('div', { class: 'pins-full', text: item.text || item.preview || '' })
        : A.el('div', { class: 'pins-preview', text: item.preview || '' }));
    return A.el('div', { class: 'pins-row', dataset: { id: item.id } }, main, A.el('div', { class: 'pins-actions' }, jump, unpin));
  }
  PN.renderList = (host) => {
    A.clear(host);
    const items = A.state.pins.items || [];
    host.append(...(items.length ? items.map(row) : [A.el('p', { class: 'pm-media-empty', text: 'No pinned messages.' })]));
  };
  // Moves the chat to a pinned message and flashes it (A.pm.jump fetches it when the chat was not sent it). A message that is
  // no longer in the chat history cannot be shown, so the popover stays open with that row's whole text, and a toast says why.
  function jumpTo(item) {
    A.pm.jump(item.id).then((res) => {
      if (res === 'shown') close(false);
      else if (res === 'gone') {
        expanded.add(item.id);
        if (open) paint();
        A.emit('pm.pins');
        A.toast('info', A.pm.goneText, 6000);
      }
    });
  }

  function openMenu() {
    if (open || !(A.state.pins.items || []).length) return;
    open = true;
    expanded.clear();
    menu.classList.remove('hidden');
    pill.setAttribute('aria-expanded', 'true');
    paint();
    menu.focus();
  }
  function close(refocus) {
    if (!open) return;
    open = false;
    menu.classList.add('hidden');
    pill.setAttribute('aria-expanded', 'false');
    if (refocus) pill.focus();
  }
  // Puts the popover under the pill, pulled in from the screen edges so it always fits (a phone is 390 px wide).
  function place() {
    if (!open) return;
    const r = pill.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px';
  }

  pill.addEventListener('click', () => (open ? close(false) : openMenu()));
  document.addEventListener('pointerdown', (e) => { if (open && !menu.contains(e.target) && !pill.contains(e.target)) close(false); });
  document.addEventListener('keydown', (e) => { if (open && e.key === 'Escape') close(true); });
  window.addEventListener('resize', place);

  // ---- wiring ----------------------------------------------------------------------------------
  A.on('snapshot', render);
  A.on('pm.pins', render);
  render();
})(window.A);
