'use strict';
// Anvil renderer: shared helpers. Defines the global namespace `A` that every other file hangs off:
// a tiny event bus, the app state, DOM builders, icons, toasts, modal dialogs, status chips and a
// small safe markdown renderer for the Project Manager's replies.
window.A = window.A || {};
(function (A) {
  // ---- state + event bus ---------------------------------------------------------------------
  A.state = {
    projects: [], agents: [], pm: { status: 'starting', queue: 0 }, transcript: [], transcriptMore: false,
    settings: { pm: {}, agents: {}, voice: {}, ui: {} }, voice: { ready: false },
    selectedProject: null, connected: false,
  };
  const handlers = {};
  A.on = (evt, fn) => { (handlers[evt] = handlers[evt] || []).push(fn); };
  A.emit = (evt, data) => {
    for (const fn of handlers[evt] || []) {
      try { fn(data); } catch (err) { console.error('handler for', evt, 'failed:', err); }
    }
  };

  // ---- DOM builder ---------------------------------------------------------------------------
  // el('div', {class:'x', onclick: fn, dataset:{a:1}, text:'hi'}, child, 'text', ...)
  A.el = function el(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k === 'dataset') Object.assign(n.dataset, v);
      else if (k === 'style' && typeof v === 'object') Object.assign(n.style, v);
      else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
      else if (k === 'value') n.value = v;
      else if (v === true) n.setAttribute(k, '');
      else n.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return n;
  };
  A.$ = (sel, root) => (root || document).querySelector(sel);
  A.clear = (n) => { while (n.firstChild) n.removeChild(n.firstChild); return n; };

  // ---- icons (inline SVG, stroke = currentColor) ----------------------------------------------
  // The icon set: one 24 px grid, a 1.8 stroke, round caps and joins, and the same padding (about 3 px) everywhere,
  // so every mark has the same optical weight. A.icon() draws them; media.js keeps its own small set.
  const P = {
    gear: '<path d="M18.62 9.72 L21.23 10.21 L21.23 13.79 L18.62 14.28 L18.29 15.07 L19.79 17.26 L17.26 19.79 L15.07 18.29 L14.28 18.62 L13.79 21.23 L10.21 21.23 L9.72 18.62 L8.93 18.29 L6.74 19.79 L4.21 17.26 L5.71 15.07 L5.38 14.28 L2.77 13.79 L2.77 10.21 L5.38 9.72 L5.71 8.93 L4.21 6.74 L6.74 4.21 L8.93 5.71 L9.72 5.38 L10.21 2.77 L13.79 2.77 L14.28 5.38 L15.07 5.71 L17.26 4.21 L19.79 6.74 L18.29 8.93ZM9.2 12a2.8 2.8 0 1 0 5.6 0a2.8 2.8 0 1 0 -5.6 0z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
    paperclip: '<path d="M21 11.5L12 20.5a5.5 5.5 0 0 1-7.8-7.8l9.2-9.2a3.5 3.5 0 0 1 5 5l-9.2 9.2a1.5 1.5 0 0 1-2.1-2.1L15.5 7"/>',
    camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
    image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.8"/><path d="M4 17.5l5-5 4 4 2.5-2.5 4.5 4.5"/>',
    file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
    download: '<path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
    speaker: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>',
    speakerOff: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="M16 9.5l5 5M21 9.5l-5 5"/>',
    mute: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="M16 9l5 6M21 9l-5 6"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',
    send: '<path d="M4 12l16-8-6 17-2.5-7z"/><path d="M11.5 14L20 4"/>',
    terminal: '<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M7 10l3 2.5L7 15M12.5 15H17"/>',
    cog: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>',
    popout: '<path d="M5 12v7h14v-7M12 3v12M8 7l4-4 4 4"/>',
    wrench: '<path d="M14.5 6.5a4 4 0 0 0 4.9 4.9L11 19.8a2.3 2.3 0 0 1-3.3-3.3z"/><path d="M14.5 6.5l2.2 2.2"/>',
    bolt: '<path d="M13 3L5 13.5h5.5L10 21l8-10.5h-5.5z"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.5-4M4 4v4h4M4 13a8 8 0 0 0 14.5 4M20 20v-4h-4"/>',
    chevron: '<path d="M9.5 6l6 6-6 6"/>',
    arrowDown: '<path d="M12 5v13.5M6.5 13l5.5 5.5 5.5-5.5"/>',
    trash: '<path d="M5 7h14M10 7V4.5h4V7M7 7l1 13h8l1-13M10.5 11v6M13.5 11v6"/>',
    folder: '<path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2.5h8A1.5 1.5 0 0 1 20.5 10v8A1.5 1.5 0 0 1 19 19.5H5A1.5 1.5 0 0 1 3.5 18z"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
    hands: '<path d="M4 14a8 8 0 0 1 16 0M4 14v3a2 2 0 0 0 2 2h1v-6H6a2 2 0 0 0-2 1zM20 14v3a2 2 0 0 1-2 2h-1v-6h1a2 2 0 0 1 2 1z"/>',
    // A car seen from the side: the body, the window line and two wheels. Used for driving mode.
    car: '<path d="M5 16l1.5-5h11L19 16M3 16h18v3H3zM7 19v2M17 19v2M7 13.5h.01M17 13.5h.01"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.6 2.6 4 5.6 4 9s-1.4 6.4-4 9c-2.6-2.6-4-5.6-4-9s1.4-6.4 4-9z"/>',
    // A screen with a play triangle: the video of the real browser (the Real Chrome toggle in a streamed page).
    video: '<rect x="3" y="4.5" width="18" height="12.5" rx="2.5"/><path d="M10 8.5v5.5l4.5-2.75z"/><path d="M8.5 20.5h7"/>',
    box: '<path d="M12 2.5l8.5 4.5v10L12 21.5 3.5 17V7z"/><path d="M3.5 7L12 11.5 20.5 7M12 11.5v10"/>',
    // A pin: the outline when a message is not pinned, the filled one (pinFilled) when it is.
    pin: '<path d="M12 17v5"/><path d="M8 3h8l-1 7 3 3H6l3-3z"/>',
    pinFilled: '<path d="M12 17v5"/><path fill="currentColor" d="M8 3h8l-1 7 3 3H6l3-3z"/>',
    // The shared doc's toolbar: undo and redo arrows, a bulleted list, a checklist, a table and a speech bubble for comments.
    undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
    redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>',
    list: '<path d="M9 6.5h11M9 12h11M9 17.5h11"/><circle cx="4.5" cy="6.5" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="17.5" r="1"/>',
    tasks: '<rect x="3.5" y="4.5" width="7" height="7" rx="1.5"/><path d="M5.2 8l1.3 1.3 2.4-2.6M13 7.5h8M13 16.5h8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/>',
    table: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 9.5h17M3.5 14.5h17M9.5 4.5v15M15 4.5v15"/>',
    comment: '<path d="M4.5 5.5h15a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H10l-4.5 3.5v-3.5h-1a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z"/>',
  };
  A.icon = (name, size) => {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('class', 'ico');
    s.setAttribute('fill', 'none');
    s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '1.8');
    s.setAttribute('stroke-linecap', 'round');
    s.setAttribute('stroke-linejoin', 'round');
    if (size) { s.style.width = s.style.height = size + 'px'; }
    s.innerHTML = P[name] || '';
    return s;
  };

  // ---- time + text ----------------------------------------------------------------------------
  A.fmtTime = (ts) => {
    const d = new Date(ts);
    if (isNaN(d)) return '';
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  };
  A.ago = (ts) => {
    const s = Math.max(0, (Date.now() - new Date(ts).getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    if (s < 86400) return Math.floor(s / 3600) + ' h ago';
    return Math.floor(s / 86400) + ' d ago';
  };
  // "today" / "3d ago" for a project's idle time; '' when unknown.
  A.idleText = (days) => (days === null || days === undefined ? '' : days <= 0 ? 'today' : days + 'd ago');
  // Human size: 1.2 GB, 340 MB, 12 KB.
  A.fmtSize = (bytes) => {
    if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = bytes, i = 0;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return (v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)) + ' ' + u[i];
  };
  // "Oct 20" from an ISO date or datetime; the raw text if it is not a date.
  A.shortDate = (d) => {
    // A bare date (2026-10-20) is a calendar day, not a moment: read it as local so time zones cannot shift it.
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d));
    const x = m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date(d);
    return isNaN(x) ? String(d || '') : x.toLocaleDateString([], { month: 'short', day: 'numeric' });
  };
  A.firstLine = (t) => String(t || '').split('\n').map((s) => s.trim()).find(Boolean) || '';

  // ---- status chips ---------------------------------------------------------------------------
  const STATUS = {
    starting: 'Starting', working: 'Working', waiting: 'Waiting', attention: 'Needs you',
    done: 'Done', error: 'Error', stopped: 'Stopped',
  };
  A.statusLabel = (s) => STATUS[s] || s || 'Unknown';
  A.chip = (status) => A.el('span', { class: 'chip s-' + status, text: A.statusLabel(status) });
  A.setChip = (node, status) => { node.className = 'chip s-' + status; node.textContent = A.statusLabel(status); };

  // ---- toasts ---------------------------------------------------------------------------------
  // opts.action = { label, fn }: a button inside the toast (used for Undo).
  A.toast = (level, text, ms, opts) => {
    const root = document.getElementById('toasts');
    const act = opts && opts.action;
    const t = A.el('div', { class: 'toast ' + (level || 'info') },
      A.el('span', { class: 'toast-dot' }), A.el('span', { class: 'toast-text', text }),
      act ? A.el('button', { class: 'toast-act', type: 'button', onclick: () => { gone(); act.fn(); } }, act.label) : null,
      A.el('button', { class: 'toast-x', 'aria-label': 'Dismiss', onclick: () => gone() }, A.icon('x', 16)));
    const gone = () => { t.classList.add('out'); setTimeout(() => t.remove(), 220); };
    root.append(t);
    while (root.children.length > 5) root.firstChild.remove();
    setTimeout(gone, ms || (level === 'error' ? 9000 : level === 'warn' ? 7000 : 3500));
    return t;
  };

  // ---- copying --------------------------------------------------------------------------------
  // Copies without navigator.clipboard, which a browser leaves out on a plain http address that is not localhost. An off-screen
  // read-only box holds the text only while the copy runs. It is emptied and removed in the finally, so no copy of a key stays
  // on the page. It takes the focus, so the caller gives that back. Returns whether the browser said the copy worked.
  A.copyThroughTextarea = (text) => {
    const ta = document.createElement('textarea');
    ta.readOnly = true;
    ta.setAttribute('aria-hidden', 'true');
    ta.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
    document.body.append(ta);
    try {
      ta.value = text;
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      ta.value = '';
      ta.remove();
    }
  };

  // ---- modal ----------------------------------------------------------------------------------
  // A.modal({ title, body: Node, wide, onClose }) -> { close, root }. Esc and backdrop click close it.
  A.modal = ({ title, body, wide, onClose }) => {
    const root = document.getElementById('modal-root');
    const prevFocus = document.activeElement;
    const card = A.el('div', { class: 'modal' + (wide ? ' wide' : ''), role: 'dialog', 'aria-label': title });
    const head = A.el('div', { class: 'modal-head' }, A.el('h2', { text: title }),
      A.el('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, A.icon('x')));
    card.append(head, body);
    const back = A.el('div', { class: 'backdrop' }, card);
    let closed = false;
    const onKey = (e) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.stopPropagation(); close(); } };
    const close = () => {
      if (closed) return;
      closed = true;
      document.removeEventListener('keydown', onKey, true);
      back.remove();
      if (prevFocus && prevFocus.focus) try { prevFocus.focus(); } catch { /* element is gone */ }
      if (onClose) onClose();
    };
    back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
    document.addEventListener('keydown', onKey, true);
    root.append(back);
    const first = card.querySelector('input:not([type=checkbox]):not([type=radio]), textarea, select');
    if (first) setTimeout(() => first.focus(), 30);
    return { close, root: card };
  };

  // Labelled form row helper used by dialogs and settings.
  A.field = (label, control, hint) => A.el('label', { class: 'field' },
    A.el('span', { class: 'field-label', text: label }), control, hint ? A.el('span', { class: 'field-hint', text: hint }) : null);

  A.confirm = (title, text, okLabel) => new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); m.close(); } };
    const body = A.el('div', { class: 'modal-body' }, A.el('p', { class: 'confirm-text', text }),
      A.el('div', { class: 'modal-actions' },
        A.el('button', { class: 'btn', onclick: () => finish(false) }, 'Cancel'),
        A.el('button', { class: 'btn danger', onclick: () => finish(true) }, okLabel || 'OK')));
    const m = A.modal({ title, body, onClose: () => { if (!done) { done = true; resolve(false); } } });
  });

  // ---- markdown (small and safe: everything is built as DOM nodes, never innerHTML) -------------
  function inline(text) {
    const out = document.createDocumentFragment();
    const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[[^\]\n]+\]\(https?:\/\/[^)\s]+\))|(https?:\/\/[^\s<>)"']+)/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) out.append(text.slice(last, m.index));
      const s = m[0];
      if (m[1]) out.append(A.el('code', { text: s.slice(1, -1) }));
      else if (m[2]) out.append(A.el('strong', { text: s.slice(2, -2) }));
      else if (m[3]) {
        const mm = /^\[([^\]]+)\]\((.+)\)$/.exec(s);
        out.append(A.el('a', { href: mm[2], target: '_blank', rel: 'noreferrer', text: mm[1] }));
      } else if (window.AnvilLinkRules.isWebUrl(s)) out.append(A.el('a', { href: s, target: '_blank', rel: 'noreferrer', text: s }));
      else out.append(s);
      last = m.index + s.length;
    }
    if (last < text.length) out.append(text.slice(last));
    return out;
  }
  A.markdown = (src) => {
    const root = A.el('div', { class: 'md' });
    const parts = String(src || '').replace(/\r/g, '').split(/^```[^\n]*\n?/m);
    // Odd-numbered parts sit between fences, so they are code.
    parts.forEach((part, i) => {
      if (i % 2 === 1) {
        root.append(A.el('pre', { class: 'md-code' }, A.el('code', { text: part.replace(/\n$/, '') })));
        return;
      }
      let list = null, listKind = null, para = [];
      const flushPara = () => {
        if (!para.length) return;
        const p = A.el('p');
        para.forEach((ln, k) => { if (k) p.append(A.el('br')); p.append(inline(ln)); });
        root.append(p);
        para = [];
      };
      const flushList = () => { list = null; listKind = null; };
      for (const line of part.split('\n')) {
        let m;
        if (!line.trim()) { flushPara(); flushList(); continue; }
        if ((m = /^\s{0,3}(#{1,4})\s+(.*)$/.exec(line))) {
          flushPara(); flushList();
          root.append(A.el('p', { class: 'md-h' }, inline(m[2])));
        } else if ((m = /^\s*([-*])\s+(.*)$/.exec(line)) || (m = /^\s*(\d+)[.)]\s+(.*)$/.exec(line))) {
          flushPara();
          const kind = /\d/.test(m[1]) ? 'ol' : 'ul';
          if (listKind !== kind) { list = A.el(kind); root.append(list); listKind = kind; }
          list.append(A.el('li', null, inline(m[2])));
        } else {
          flushList();
          para.push(line);
        }
      }
      flushPara();
    });
    return root;
  };

  // Debounce helper.
  A.debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

  // Chat boxes. On a phone or tablet the soft keyboard's Enter makes a new line, and only the Send button sends. On a desktop
  // Enter sends and Shift+Enter makes a new line. A device is a touch one when its main pointer is coarse, or its browser says
  // it is mobile (the user agent, or navigator.userAgentData.mobile). The width of the window is not asked: a narrow desktop
  // window keeps the desktop keys. It is read at each key press, so it is the device as it is at that moment.
  A.touchInput = () => {
    const nav = window.navigator || {};
    if (nav.userAgentData && nav.userAgentData.mobile) return true;
    if (/Android|iPhone|iPad|iPod|Mobi/i.test(nav.userAgent || '')) return true;
    return !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  };
  // True when this key press in a chat box should send the text: Enter on a desktop, not with Shift, and not while an IME is
  // composing. On a touch device it is false, so the key goes on to the box and makes the new line.
  A.enterSends = (e) => e.key === 'Enter' && !e.shiftKey && !e.isComposing && !A.touchInput();

  // Calls fn once, when el comes into view (a box in a scroll area counts only while it shows there). One observer serves the
  // page. Where IntersectionObserver is missing, fn runs at once. An element still waiting that has left the page (a redraw made
  // a new one) is dropped by a sweep, so the observer does not keep old rows. Callers draw an element and then scroll; the
  // observer reports after the frame, so a row drawn at the top and scrolled to the bottom is judged at the bottom.
  let watcher = null;
  const waiting = new Map();   // element -> { fn, since }
  let sweepTimer = null;
  function sweep() {
    sweepTimer = null;
    const now = Date.now();
    let young = false;
    for (const [el, w] of waiting) {
      if (el.isConnected) continue;
      if (now - w.since < 1000) { young = true; continue; }
      waiting.delete(el);
      watcher.unobserve(el);
    }
    // A young element that is not on the page yet gets one more look later; nothing else keeps the timer going.
    if (young) sweepTimer = setTimeout(sweep, 1000);
  }
  A.onScreen = (el, fn) => {
    if (!('IntersectionObserver' in window)) { fn(); return; }
    if (!watcher) {
      watcher = new IntersectionObserver((entries) => {
        for (const en of entries) {
          if (!en.isIntersecting || !waiting.has(en.target)) continue;
          const w = waiting.get(en.target);
          waiting.delete(en.target);
          watcher.unobserve(en.target);
          w.fn();
        }
      }, { rootMargin: '300px 0px' });
    }
    waiting.set(el, { fn, since: Date.now() });
    watcher.observe(el);
    if (!sweepTimer) sweepTimer = setTimeout(sweep, 1000);
  };

  // Persist small per-machine choices (mic device, last tab) without ever throwing.
  A.local = {
    get(k, d) { try { const v = localStorage.getItem('anvil.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('anvil.' + k, JSON.stringify(v)); } catch { /* storage is optional */ } },
  };
})(window.A);
