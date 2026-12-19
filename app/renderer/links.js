'use strict';
// Anvil renderer: web links. Every link in the app goes through here. A click on a web address (http or https) either
// opens it in an Anvil website tab, opens it in the default browser, or shows a small popup at the link that asks which
// one. The popup can remember the pick (settings ui.linkOpen). Anything that is not a web address is never opened.
// A.linkify turns the plain web addresses in a text into links (the agent cards use it). The rules are in link-rules.js.
(function (A) {
  const L = (A.links = {});
  // The popup now showing, or null. Only one popup is open at a time.
  let pop = null;

  // The address a click means: an anchor's href made absolute against this page, or the data-link-href of another element.
  // '' when there is none, or when the href cannot be read.
  function addressOf(el) {
    if (el.matches('a[href]')) {
      try { return new URL(el.getAttribute('href'), location.href).href; } catch { return ''; }
    }
    return el.dataset.linkHref || '';
  }

  // ---- the click ----------------------------------------------------------------------------------
  // Runs before the page's own click handlers. A web address is taken here and the click stops, so a link inside an agent
  // card does not also open the agent. Any other link is swallowed: the page never navigates away from Anvil.
  // A download (an anchor with a download attribute, or a blob: address) is left alone, so the browser can save the file.
  document.addEventListener('click', (e) => {
    if (!(e.target instanceof Element)) return;
    const el = e.target.closest('a[href], [data-link-href]');
    if (!el) return;
    if (el.matches('a[href]') && (el.hasAttribute('download') || el.getAttribute('href').startsWith('blob:'))) return;
    // The website tab's own frame and address bar are left alone.
    if (el.closest('.web-view')) return;
    const url = addressOf(el);
    e.preventDefault();
    if (!window.AnvilLinkRules.isWebUrl(url)) return;
    e.stopPropagation();
    L.handle(url, el);
  }, true);

  // What a click on a web address does, by the choice in settings: 'tab' opens it in the Anvil tab, 'browser' in the
  // default browser, and 'ask' (the default) shows the popup at the link.
  L.handle = (url, el) => {
    const rules = window.AnvilLinkRules;
    const saved = (A.state.settings && A.state.settings.ui || {}).linkOpen;
    const choice = rules.isLinkChoice(saved) ? saved : rules.DEFAULT_LINK_CHOICE;
    if (choice === 'tab') L.openInTab(url);
    else if (choice === 'browser') L.openInBrowser(url);
    else L.showPopup(url, el);
  };

  // Opens a web address in the Anvil website tab: the one used last when one is open, otherwise a new one (see tabs.js).
  L.openInTab = (url) => A.tabs.openWeb(url, { reuse: true });

  // Opens a web address in the default browser. The desktop app asks its main process, which uses the system browser.
  // On the web a new tab does the job. A refusal from the desktop app is said in a toast.
  L.openInBrowser = async (url) => {
    if (!window.anvil || !window.anvil.openExternal) {
      window.open(url, '_blank', 'noopener');
      return;
    }
    let ok = false;
    try { ok = await window.anvil.openExternal(url); } catch { ok = false; }
    if (!ok) A.toast('warn', 'Could not open that link.');
  };

  // ---- the popup ----------------------------------------------------------------------------------
  // Shows the choice at a link: the address, the two ways to open it and a box to remember the pick. It sits under the
  // link (above it when there is no room below) and stays inside the window. Escape, a press outside it or a scroll of
  // the page closes it.
  L.showPopup = (url, anchor) => {
    L.closePopup();
    const tabBtn = A.el('button', { class: 'btn primary link-pop-tab', type: 'button' }, 'Open in Anvil tab');
    const browserBtn = A.el('button', { class: 'btn link-pop-browser', type: 'button' }, 'Open in default browser');
    const remember = A.el('input', { class: 'link-pop-remember', type: 'checkbox' });
    const card = A.el('div', { class: 'link-pop', role: 'dialog', 'aria-label': 'Open link' },
      A.el('div', { class: 'link-pop-url', text: url, title: url }),
      tabBtn, browserBtn,
      A.el('label', { class: 'link-pop-check' }, remember, A.el('span', { text: 'Remember my choice' })));

    // A choice opens the link at once (a new window needs the click that is still in progress), then saves the pick if ticked.
    const choose = (how) => {
      const keep = remember.checked;
      L.closePopup();
      if (how === 'tab') L.openInTab(url);
      else L.openInBrowser(url);
      if (keep) L.remember(how);
    };
    tabBtn.addEventListener('click', () => choose('tab'));
    browserBtn.addEventListener('click', () => choose('browser'));

    // Escape closes it and gives the focus back to the link.
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      L.closePopup();
      if (anchor.isConnected && anchor.focus) anchor.focus({ preventScroll: true });
    };
    // A press outside the popup closes it. The press that opened it came before it existed, so it does not count.
    const onDown = (e) => { if (!card.contains(e.target)) L.closePopup(); };
    // A scroll of a part of the page moves the link away from the popup, so the popup closes. Only element scrolls count.
    const onScroll = (e) => { if (e.target instanceof Element && !card.contains(e.target)) L.closePopup(); };

    document.body.append(card);
    place(card, anchor);
    pop = { card, onKey, onDown, onScroll };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('scroll', onScroll, true);
    tabBtn.focus();
  };

  // Takes the popup away, if one is open, and its listeners with it.
  L.closePopup = () => {
    if (!pop) return;
    const p = pop;
    pop = null;
    p.card.remove();
    document.removeEventListener('keydown', p.onKey, true);
    document.removeEventListener('pointerdown', p.onDown, true);
    window.removeEventListener('scroll', p.onScroll, true);
  };

  // Puts the popup under the link, flipped above it when it would run off the bottom, and clamped inside the window
  // with an 8 px margin on every side.
  function place(card, anchor) {
    const M = 8;
    const r = anchor.getBoundingClientRect();
    const w = card.offsetWidth;
    const h = card.offsetHeight;
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - M && r.top - 6 - h >= M) top = r.top - 6 - h;
    const left = Math.max(M, Math.min(r.left, window.innerWidth - w - M));
    top = Math.max(M, Math.min(top, window.innerHeight - h - M));
    card.style.top = top + 'px';
    card.style.left = left + 'px';
  }

  // Saves the pick, so the next click on a link does it without the popup. A failure is said in a toast.
  L.remember = async (how) => {
    try {
      const saved = await A.put('/api/settings', { ui: { linkOpen: how } });
      A.state.settings = saved && saved.pm ? saved : { ...A.state.settings, ui: { ...(A.state.settings.ui || {}), linkOpen: how } };
      A.emit('settings', A.state.settings);
    } catch (err) {
      A.toast('error', "Couldn't save that choice: " + err.message);
    }
  };

  // ---- plain text with links ----------------------------------------------------------------------
  // A DocumentFragment: the text, with each web address in it as a link. Text that is not a string gives an empty fragment.
  A.linkify = (text) => {
    const s = typeof text === 'string' ? text : '';
    const out = document.createDocumentFragment();
    let last = 0;
    for (const f of window.AnvilLinkRules.findUrls(s)) {
      if (f.start > last) out.append(s.slice(last, f.start));
      out.append(A.el('a', { class: 'md-link', href: f.url, target: '_blank', rel: 'noopener noreferrer', text: f.url }));
      last = f.end;
    }
    if (last < s.length) out.append(s.slice(last));
    return out;
  };
})(window.A);
