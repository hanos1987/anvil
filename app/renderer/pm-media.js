'use strict';
// Anvil renderer: the Recent media pane on the Project Manager tab. A slim right-hand list (newest first) of every picture,
// video, sound and file the main PM shared, filled from the full transcript (GET /api/pm/media, with a fallback to the loaded
// transcript) and updated live on pm.entry. Click a picture to open the shared lightbox, a video or sound to play in place
// (reusing A.media.player), a file to download (A.files.download), or Jump to scroll to its message in the chat (A.pm.jump).
// Previews load lazily through A.onScreen so a long chat stays fast. Folds to a slim edge rail and remembers its state per
// device (A.local 'pmMedia.collapsed'). Hides automatically on narrow windows, on other tabs, in doc/Studio chats and on
// project PM tabs (see chat.css). Loaded after media.js and before pm.js.
(function (A) {
  const M = (A.pmMedia = {});
  const FILTERS = [
    ['all', 'All'],
    ['image', 'Pictures'],
    ['video', 'Video'],
    ['audio', 'Sound'],
    ['file', 'Files'],
  ];
  const EMPTY_TEXT = {
    all: 'Pictures, videos, audio and files the PM shares appear here.',
    image: 'No pictures shared yet.',
    video: 'No videos shared yet.',
    audio: 'No audio shared yet.',
    file: 'No files shared yet.',
  };
  const PLAY_SVG = '<path d="M7.5 5.2v13.6L18.5 12z" fill="currentColor"/>';

  let pane = null;
  let rail = null;
  let railTextEl = null;
  let railQCountEl = null;
  let listEl = null;
  let filtersEl = null;
  let qListEl = null;
  let tabMediaBtn = null;
  let tabQBtn = null;
  let qTabCountEl = null;
  let countEl = null;
  let railCountEl = null;
  let foldBtn = null;
  let filterBtns = [];
  let filter = 'all';
  const TABS = ['media', 'projects', 'pins', 'questions'];
  let activeTab = 'media';
  let projectList, pinList, pinCount, refreshProjects;
  const tabButtons = new Map();
  let collapsed = false;
  let items = [];        // newest first
  let loadSeq = 0;       // drops stale /api/pm/media replies when a newer snapshot arrives
  let wired = false;

  // ---- pure helpers (tested without a browser) --------------------------------------------------

  // Extracts media items shared by the main PM from one transcript entry (empty for owner, guest, tool, event or project PM rows).
  function itemsFromEntry(entry) {
    if (!entry || entry.role !== 'pm' || entry.guest || entry.pm || !entry.id) return [];
    const out = [];
    const caption = String(entry.text || '').trim();
    const ts = entry.ts || null;
    const docId = entry.docId || null;
    if (Array.isArray(entry.images)) {
      entry.images.forEach((p, idx) => {
        if (!p || !p.id) return;
        out.push({
          key: `${entry.id}:img:${idx}`,
          kind: 'image',
          entryId: entry.id,
          ts,
          caption,
          docId,
          image: { id: p.id, type: p.type || 'image/png' },
        });
      });
    }
    if (Array.isArray(entry.files)) {
      entry.files.forEach((f, idx) => {
        if (!f || !f.id) return;
        const mk = A.media && A.media.kindOf ? A.media.kindOf(f) : null;
        const kind = mk === 'video' ? 'video' : mk === 'audio' ? 'audio' : 'file';
        out.push({
          key: `${entry.id}:file:${idx}`,
          kind,
          entryId: entry.id,
          ts,
          caption,
          docId,
          file: {
            id: f.id,
            name: f.name || 'file',
            type: f.type || 'application/octet-stream',
            bytes: Number.isFinite(f.bytes) ? f.bytes : null,
          },
        });
      });
    }
    return out;
  }

  // Extracts every main-PM media item from an array of transcript entries (oldest first in -> newest first out).
  function itemsFromTranscript(entries) {
    const list = Array.isArray(entries) ? entries : [];
    const out = [];
    const seen = new Set();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      for (const item of itemsFromEntry(list[i])) {
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        out.push(item);
      }
    }
    return out;
  }

  // Filters media items by kind ('all' keeps every item).
  function filterItems(list, kind) {
    const src = Array.isArray(list) ? list : [];
    if (!kind || kind === 'all') return src;
    return src.filter((x) => x && x.kind === kind);
  }

  // Local calendar day key (YYYY-MM-DD) for formatWhen when A.pm.dayKey is not loaded yet.
  function dayKeyOf(ts) {
    if (A.pm && typeof A.pm.dayKey === 'function') return A.pm.dayKey(ts);
    if (ts === null || ts === undefined || ts === '') return null;
    const d = new Date(ts);
    if (isNaN(d)) return null;
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  // Compact time for a card: "3:14 PM" today, "Yesterday · 3:14 PM" yesterday, else "Dec 28 · 3:14 PM".
  function formatWhen(ts, now) {
    if (!ts) return '';
    const d = new Date(ts);
    if (isNaN(d)) return '';
    const n = now !== undefined ? new Date(now) : new Date();
    const t = A.fmtTime ? A.fmtTime(d) : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const k = dayKeyOf(d);
    if (k && k === dayKeyOf(n)) return t;
    const yday = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1);
    if (k && k === dayKeyOf(yday)) return `Yesterday · ${t}`;
    const day = A.shortDate ? A.shortDate(d) : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return `${day} · ${t}`;
  }

  // Small inline play triangle SVG matching media.js.
  function playIcon(size) {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('class', 'ico');
    s.setAttribute('fill', 'none');
    s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '1.8');
    s.setAttribute('aria-hidden', 'true');
    if (size) s.style.width = s.style.height = size + 'px';
    s.innerHTML = PLAY_SVG;
    return s;
  }

  // ---- card builders ----------------------------------------------------------------------------

  // Loads a picture thumbnail once the card comes into view; shares A.images.thumb's cache with the chat.
  function loadThumb(btn, id) {
    A.images.thumb(id).then((url) => {
      if (!btn.isConnected) return;
      if (url === null) {
        btn.classList.add('gone');
        btn.replaceChildren(A.el('span', { class: 'pm-media-note', text: 'Image no longer stored' }));
        return;
      }
      const img = A.el('img', { src: url, alt: 'Picture' });
      btn.replaceChildren(img);
      btn.classList.add('ready');
      if (A.images.knownAnimated && A.images.knownAnimated(id)) {
        A.images.originalUrl(id).then((moving) => { if (moving && img.isConnected) img.src = moving; }, () => {});
      }
    }, () => {
      if (!btn.isConnected) return;
      btn.classList.add('failed');
      btn.replaceChildren(A.el('span', { class: 'pm-media-note', text: "Couldn't load preview" }));
    });
  }

  // Replaces a video or audio preview in place with the shared inline player (media.js) and starts playback at once.
  function playInPlace(stage, file) {
    const player = A.media.player(file);
    stage.replaceChildren(player);
    stage.classList.add('playing-inline');
    const playBtn = player.querySelector('.media-play');
    if (playBtn) playBtn.click();
  }

  function cardOf(item) {
    const card = A.el('article', {
      class: 'pm-media-card kind-' + item.kind,
      dataset: { key: item.key, kind: item.kind, entryId: item.entryId },
    });

    if (item.kind === 'image') {
      const btn = A.el('button', {
        class: 'pm-media-thumb pm-media-thumb-img',
        type: 'button',
        title: 'Open picture',
        'aria-label': item.caption ? `Open picture: ${item.caption}` : 'Open picture',
        dataset: { id: item.image.id },
      }, A.el('span', { class: 'pm-media-placeholder', 'aria-hidden': 'true' }, A.icon('image', 20)));
      btn.addEventListener('click', () => A.images.open(item.image.id));
      card.append(btn);
      A.onScreen(btn, () => loadThumb(btn, item.image.id));
    } else if (item.kind === 'video') {
      const name = item.file.name || 'video';
      const sz = A.files.size(item.file.bytes);
      const vid = A.el('video', { class: 'pm-media-vid-el', preload: 'none', muted: true, playsinline: true });
      const stage = A.el('div', { class: 'pm-media-stage' });
      const btn = A.el('button', {
        class: 'pm-media-thumb pm-media-thumb-vid',
        type: 'button',
        title: 'Play ' + name,
        'aria-label': 'Play ' + name,
        dataset: { id: item.file.id },
      },
      vid,
      A.el('span', { class: 'pm-media-play-badge', 'aria-hidden': 'true' }, playIcon(18)),
      A.el('span', { class: 'pm-media-badge', text: sz ? `Video · ${sz}` : 'Video' }));
      btn.addEventListener('click', () => playInPlace(stage, item.file));
      stage.append(btn);
      card.append(stage);
      // Lazy first-frame preview: no source is set until the card scrolls into view while the pane is visible.
      A.onScreen(btn, () => {
        if (!vid.isConnected || vid.getAttribute('src')) return;
        vid.setAttribute('preload', 'metadata');
        vid.setAttribute('src', A.media.url(item.file.id));
      });
    } else if (item.kind === 'audio') {
      const name = item.file.name || 'audio';
      const sz = A.files.size(item.file.bytes);
      const stage = A.el('div', { class: 'pm-media-stage' });
      const btn = A.el('button', {
        class: 'pm-media-row-btn pm-media-aud-btn',
        type: 'button',
        title: 'Play ' + name,
        'aria-label': 'Play ' + name,
        dataset: { id: item.file.id },
      },
      A.el('span', { class: 'pm-media-row-ico play', 'aria-hidden': 'true' }, playIcon(14)),
      A.el('span', { class: 'pm-media-row-text' },
        A.el('span', { class: 'pm-media-row-name', text: name }),
        A.el('span', { class: 'pm-media-row-sub', text: sz ? `Audio · ${sz}` : 'Audio' })),
      A.icon('speaker', 16));
      btn.addEventListener('click', () => playInPlace(stage, item.file));
      stage.append(btn);
      card.append(stage);
    } else {
      const name = item.file.name || 'file';
      const sz = A.files.size(item.file.bytes);
      const btn = A.el('button', {
        class: 'pm-media-row-btn pm-media-file-btn',
        type: 'button',
        title: 'Download ' + name,
        'aria-label': 'Download ' + name,
        dataset: { id: item.file.id },
      },
      A.el('span', { class: 'pm-media-row-ico', 'aria-hidden': 'true' }, A.icon('file', 16)),
      A.el('span', { class: 'pm-media-row-text' },
        A.el('span', { class: 'pm-media-row-name', text: name }),
        A.el('span', { class: 'pm-media-row-sub', text: sz || 'File' })),
      A.icon('download', 15));
      btn.addEventListener('click', async () => {
        if (btn.classList.contains('busy')) return;
        btn.classList.add('busy');
        try { await A.files.download(item.file.id); } finally { btn.classList.remove('busy'); }
      });
      card.append(btn);
    }

    // Caption + filename (for videos, where the preview box only carries the size badge).
    const meta = A.el('div', { class: 'pm-media-meta' });
    if (item.kind === 'video' && item.file && item.file.name) {
      meta.append(A.el('div', { class: 'pm-media-file-label', text: item.file.name, title: item.file.name }));
    }
    if (item.caption) {
      meta.append(A.el('div', { class: 'pm-media-cap', text: item.caption, title: item.caption }));
    }
    const when = formatWhen(item.ts);
    const fullTime = item.ts ? new Date(item.ts).toLocaleString() : '';
    const jumpBtn = A.el('button', {
      class: 'pm-media-jump',
      type: 'button',
      title: 'Jump to message in chat',
      'aria-label': 'Jump to message in chat',
    }, 'Jump');
    jumpBtn.addEventListener('click', async () => {
      if (!A.pm || typeof A.pm.jump !== 'function') return;
      const res = await A.pm.jump(item.entryId);
      if (res === 'gone' && A.toast) A.toast('info', A.pm.goneText, 5000);
    });
    meta.append(A.el('div', { class: 'pm-media-foot' },
      A.el('span', { class: 'pm-media-time', text: when, title: fullTime }),
      jumpBtn));
    card.append(meta);
    return card;
  }

  // ---- rendering and state ----------------------------------------------------------------------

  function paintCounts() {
    if (!countEl) return;
    const shown = filterItems(items, filter).length;
    const total = items.length;
    countEl.textContent = filter === 'all' ? (total ? String(total) : '') : `${shown}/${total}`;
    if (railCountEl) {
      railCountEl.textContent = total ? String(total) : '';
      railCountEl.classList.toggle('hidden', !total);
    }
  }

  function paintFilters() {
    for (const btn of filterBtns) {
      const on = btn.dataset.kind === filter;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  function paintEmpty() {
    if (!listEl) return;
    const existing = listEl.querySelector('.pm-media-empty');
    const hasCards = !!listEl.querySelector('.pm-media-card');
    if (hasCards) {
      if (existing) existing.remove();
      return;
    }
    const text = EMPTY_TEXT[filter] || EMPTY_TEXT.all;
    if (existing) existing.textContent = text;
    else listEl.append(A.el('div', { class: 'pm-media-empty', text }));
  }

  function renderList() {
    if (!listEl) return;
    A.clear(listEl);
    const shown = filterItems(items, filter);
    for (const item of shown) listEl.append(cardOf(item));
    paintCounts();
    paintEmpty();
  }

  function openQuestions() {
    const q = A.state && A.state.questions;
    return q && Array.isArray(q.items) ? q.items : [];
  }

  function chatLabelFor(q) {
    if (!q) return 'PM chat';
    if (q.pm) {
      const name = A.ppm && typeof A.ppm.projectOf === 'function' ? A.ppm.projectOf(q.pm) : q.pm;
      return `${name} PM`;
    }
    if (q.docId) {
      const docs = (A.state && Array.isArray(A.state.docs)) ? A.state.docs : [];
      const found = docs.find((d) => d && d.id === q.docId);
      return found && found.title ? `Doc: ${found.title}` : 'Doc chat';
    }
    return 'PM chat';
  }

  function renderQuestions() {
    const qs = openQuestions();
    const entryIds = new Set(qs.map(question => question.entryId));
    const attention = (A.state?.unread?.items || []).filter(item => item.attention && !entryIds.has(item.id));
    const n = qs.length + attention.length;
    if (qTabCountEl) {
      qTabCountEl.textContent = n ? String(n) : '';
      qTabCountEl.classList.toggle('hidden', !n);
    }
    if (railQCountEl) {
      railQCountEl.textContent = n ? String(n) : '';
      rail?.setAttribute('aria-label', n ? 'Show Questions, ' + n + ' waiting' : 'Show side pane');
      railQCountEl.classList.toggle('hidden', !n);
    }
    if (!qListEl) return;
    A.clear(qListEl);
    if (!n) {
      qListEl.append(A.el('div', { class: 'pm-media-empty', text: 'No unanswered questions.' }));
      return;
    }
    // Oldest first.
    for (const q of qs) {
      const text = q.plain || q.text || '';
      const start = Date.parse(q.ts);
      const minutes = Number.isFinite(start) ? Math.max(0, Math.floor((Date.now() - start) / 60000)) : null;
      const when = minutes === null ? 'Wait time not known' : minutes < 1 ? 'Just asked'
        : minutes < 60 ? 'Waiting ' + minutes + ' min' : minutes < 1440 ? 'Waiting ' + Math.floor(minutes / 60) + ' h'
          : 'Waiting ' + Math.floor(minutes / 1440) + ' days';
      const fullTime = q.ts ? new Date(q.ts).toLocaleString() : '';
      const where = chatLabelFor(q);

      const bodyBtn = A.el('button', {
        class: 'pm-q-card-body',
        type: 'button',
        title: 'Jump to question in chat',
        'aria-label': `Open question: ${text}. Jump to message in ${where}`,
      },
      A.el('span', { class: 'pm-q-card-text', text }),
      A.el('span', { class: 'pm-q-card-meta' },
        A.el('span', { class: 'pm-q-card-where', text: where }),
        when ? A.el('span', { class: 'pm-q-card-time', text: when, title: fullTime }) : null));
      bodyBtn.addEventListener('click', async () => {
        if (!A.pm) return;
        const fn = typeof A.pm.jumpToQuestion === 'function' ? A.pm.jumpToQuestion : A.pm.jump;
        if (typeof fn !== 'function') return;
        const res = await fn(q.entryId, q.id);
        if (res === 'gone' && A.toast) A.toast('info', A.pm.goneText, 5000);
      });

      const xBtn = A.el('button', {
        class: 'pm-q-x pm-q-card-x',
        type: 'button',
        title: 'Dismiss open question',
        'aria-label': 'Dismiss open question',
        text: '×',
      });
      xBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        A.post('/api/pm/questions/' + A.enc(q.id) + '/dismiss', {}).catch(() => {});
      });

      const yesNo = /^(am|are|can|could|did|do|does|has|have|is|may|shall|should|was|were|will|would)\b/i.test(text.trim())
        && /\?$/.test(text.trim()) && !/\bor\b/i.test(text);
      const controls = A.el('div', { class: 'pm-q-answers' });
      if (yesNo && (!q.pm || A.ppm?.projectOf(q.pm))) {
        for (const answer of ['Yes', 'No']) {
          controls.append(A.el('button', { class: 'btn small', type: 'button', onclick: async () => {
            for (const b of controls.querySelectorAll('button')) b.disabled = true;
            try {
              const view = q.docId ? { kind: 'doc', docId: q.docId } : q.pm ? { kind: 'ppm', project: A.ppm.projectOf(q.pm) } : null;
              await A.post('/api/pm/send', { text: answer + ' — ' + text, source: 'typed', clientId: A.clientId, view });
            } catch (error) {
              A.toast('error', 'Could not send the answer: ' + error.message);
              for (const b of controls.querySelectorAll('button')) b.disabled = false;
              return;
            }
            try { await A.post('/api/pm/questions/' + A.enc(q.id) + '/dismiss', {}); }
            catch { A.toast('info', 'The answer was sent. The question may still appear until it clears.'); }
          } }, answer));
        }
      }
      controls.append(xBtn);
      qListEl.append(A.el('article', {
        class: 'pm-q-card',
        dataset: { qid: q.id, entryId: q.entryId },
      }, bodyBtn, controls));
    }
    for (const item of attention) {
      qListEl.append(A.el('article', { class: 'pm-q-card' },
        A.el('button', { class: 'pm-q-card-body', type: 'button', onclick: () => A.pm.jump(item.id) },
          A.el('span', { class: 'pm-q-card-text', text: item.preview || 'Needs your attention' }),
          A.el('span', { class: 'pm-q-card-meta', text: formatWhen(item.ts) })),
        A.el('button', { class: 'btn small', type: 'button', onclick: () => A.unread.markRead([item.id]) }, 'Mark read')));
    }
  }

  function paintTab() {
    if (pane) pane.dataset.tab = activeTab;
    for (const [name, button] of tabButtons) {
      button.classList.toggle('on', activeTab === name);
      button.setAttribute('aria-selected', String(activeTab === name));
    }
    for (const [name, element] of [['media', filtersEl], ['media', listEl], ['projects', projectList], ['pins', pinList], ['questions', qListEl]]) {
      if (element) element.classList.toggle('hidden', activeTab !== name);
    }
    if (railTextEl) railTextEl.textContent = 'Quick access';
    if (railCountEl) railCountEl.classList.add('hidden');
  }

  function renderPins() {
    const size = A.state?.pins?.items?.length || 0;
    if (pinCount) pinCount.textContent = size ? String(size) : '';
    if (pinList && activeTab === 'pins') A.pins?.renderList(pinList);
  }

  function setTab(next, save = true) {
    activeTab = TABS.includes(next) ? next : 'media';
    if (save && A.local) A.local.set('pmPane.tab', activeTab);
    paintTab();
    if (activeTab === 'questions') renderQuestions();
    if (activeTab === 'pins') renderPins();
    if (activeTab === 'projects') refreshProjects?.();
  }

  function isVisibleOnScreen() {
    if (!pane || !pane.isConnected || collapsed) return false;
    try {
      const s = window.getComputedStyle(pane);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
      const r = pane.getBoundingClientRect();
      return r.width > 40 && r.height > 40;
    } catch {
      return false;
    }
  }

  function setCollapsed(next, save) {
    collapsed = !!next;
    if (save && A.local) A.local.set('pmMedia.collapsed', collapsed);
    if (pane) pane.dataset.collapsed = collapsed ? 'true' : 'false';
    if (foldBtn) foldBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    if (rail) rail.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    if (A.emit) A.emit('pmPane.layout');
  }

  function setFilter(kind) {
    if (!FILTERS.some(([k]) => k === kind) || kind === filter) return;
    filter = kind;
    paintFilters();
    renderList();
  }

  // Replaces the item list when its keys changed, keeping existing DOM untouched on an unchanged reconnect.
  function setItems(next) {
    const prevKeys = items.map((x) => x.key).join('\n');
    const nextKeys = next.map((x) => x.key).join('\n');
    items = next;
    if (prevKeys !== nextKeys) renderList();
    else paintCounts();
  }

  // Prepends new items from a live pm.entry without disturbing existing cards or an active inline player.
  function addEntry(entry) {
    const fresh = itemsFromEntry(entry);
    if (!fresh.length) return;
    const have = new Set(items.map((x) => x.key));
    const added = fresh.filter((x) => !have.has(x.key));
    if (!added.length) return;
    items = [...added, ...items];
    if (listEl) {
      const empty = listEl.querySelector('.pm-media-empty');
      // Insert in order so added[0] ends up at the very top, matching extractPmMedia order.
      const matching = filterItems(added, filter);
      if (matching.length && empty) empty.remove();
      for (let i = matching.length - 1; i >= 0; i -= 1) {
        listEl.prepend(cardOf(matching[i]));
      }
      paintCounts();
      paintEmpty();
    }
  }

  // Loads the full media list from the backend's transcript endpoint; falls back to A.state.transcript on older servers.
  async function refresh() {
    const seq = ++loadSeq;
    try {
      const r = await A.get('/api/pm/media');
      if (seq !== loadSeq) return;
      if (r && Array.isArray(r.items)) {
        // Keep any live items that arrived while /api/pm/media was in flight.
        const fromApi = r.items;
        const apiKeys = new Set(fromApi.map((x) => x.key));
        const extra = items.filter((x) => !apiKeys.has(x.key) && x.ts && (!fromApi[0] || !fromApi[0].ts || x.ts > fromApi[0].ts));
        setItems([...extra, ...fromApi]);
        return;
      }
    } catch {
      if (seq !== loadSeq) return;
    }
    setItems(itemsFromTranscript(A.state && A.state.transcript));
  }

  // Builds the right-side pane (with two mutually exclusive tabs: Recent media and Unanswered questions)
  // and its shared folded edge rail (returned as [pane, rail] for pm.js to append inside #view-pm).
  function build() {
    collapsed = !!(A.local && A.local.get('pmMedia.collapsed', window.innerWidth < 1000) === true);
    const savedTab = A.local ? A.local.get('pmPane.tab', 'media') : 'media';
    activeTab = TABS.includes(savedTab) ? savedTab : 'media';

    countEl = A.el('span', { class: 'pm-media-count' });
    qTabCountEl = A.el('span', { class: 'pm-q-tab-count hidden', id: 'pm-q-tab-count' });
    foldBtn = A.el('button', {
      class: 'icon-btn pm-media-fold',
      id: 'pm-media-fold',
      type: 'button',
      title: 'Hide side pane',
      'aria-label': 'Hide side pane',
      'aria-expanded': collapsed ? 'false' : 'true',
      'aria-controls': 'pm-media',
    }, A.icon('chevron', 16));
    foldBtn.addEventListener('click', () => {
      setCollapsed(true, true);
      if (rail) rail.focus();
    });

    tabMediaBtn = A.el('button', {
      class: 'pm-pane-tab',
      id: 'pm-tab-media',
      type: 'button',
      role: 'tab',
      dataset: { paneTab: 'media' },
      'aria-selected': activeTab === 'media' ? 'true' : 'false',
      'aria-controls': 'pm-media-list',
    }, A.el('span', { text: 'Recent media' }), countEl);
    tabMediaBtn.addEventListener('click', () => setTab('media', true));

    tabQBtn = A.el('button', {
      class: 'pm-pane-tab pm-pane-tab-q',
      id: 'pm-tab-questions',
      type: 'button',
      role: 'tab',
      dataset: { paneTab: 'questions' },
      'aria-selected': activeTab === 'questions' ? 'true' : 'false',
      'aria-controls': 'pm-q-list',
    }, A.el('span', { text: 'Questions' }), qTabCountEl);
    tabQBtn.addEventListener('click', () => setTab('questions', true));

    pinCount = A.el('span', { class: 'pm-media-count' });
    const extraTab = (name, label, count) => A.el('button', {
      class: 'pm-pane-tab', id: 'pm-tab-' + name, type: 'button', role: 'tab', dataset: { paneTab: name },
      'aria-controls': 'pm-' + name + '-list', onclick: () => setTab(name),
    }, A.el('span', { text: label }), count);
    const tabProjects = extraTab('projects', 'Projects');
    const tabPins = extraTab('pins', 'Pins', pinCount);
    tabButtons.clear();
    [tabMediaBtn, tabProjects, tabPins, tabQBtn].forEach((button, i) => tabButtons.set(TABS[i], button));
    const tabs = A.el('div', { class: 'pm-pane-tabs', role: 'tablist', 'aria-label': 'Quick access' }, [...tabButtons.values()]);
    const head = A.el('div', { class: 'pm-media-head' }, tabs, foldBtn);

    filterBtns = FILTERS.map(([kind, label]) => {
      const b = A.el('button', {
        class: 'pm-media-filter',
        type: 'button',
        dataset: { kind },
        'aria-pressed': kind === filter ? 'true' : 'false',
      }, label);
      b.addEventListener('click', () => setFilter(kind));
      return b;
    });
    filtersEl = A.el('div', { class: 'pm-media-filters', role: 'group', 'aria-label': 'Filter recent media' }, filterBtns);

    listEl = A.el('div', { class: 'pm-media-list', id: 'pm-media-list', role: 'tabpanel', 'aria-labelledby': 'pm-tab-media' });
    qListEl = A.el('div', { class: 'pm-media-list pm-q-list hidden', id: 'pm-q-list', role: 'tabpanel', 'aria-labelledby': 'pm-tab-questions' });
    projectList = A.el('div', { class: 'pm-media-list hidden', id: 'pm-projects-list', role: 'tabpanel', 'aria-labelledby': 'pm-tab-projects' });
    pinList = A.el('div', { class: 'pm-media-list hidden', id: 'pm-pins-list', role: 'tabpanel', 'aria-labelledby': 'pm-tab-pins' });
    refreshProjects = A.navigation?.projects(projectList);
    pane = A.el('aside', {
      class: 'pm-media',
      id: 'pm-media',
      role: 'complementary',
      'aria-label': 'Quick access',
    }, head, filtersEl, listEl, projectList, pinList, qListEl);

    railCountEl = A.el('span', { class: 'pm-media-rail-count hidden' });
    railQCountEl = A.el('span', { class: 'pm-media-rail-qcount hidden' });
    railTextEl = A.el('span', { class: 'pm-media-rail-text', text: 'Recent media' });
    rail = A.el('button', {
      class: 'pm-media-rail',
      id: 'pm-media-rail',
      type: 'button',
      title: 'Show side pane',
      'aria-label': 'Show side pane',
      'aria-controls': 'pm-media',
      'aria-expanded': collapsed ? 'false' : 'true',
    }, A.icon('image', 15), railTextEl, railCountEl, railQCountEl);
    rail.addEventListener('click', () => {
      setCollapsed(false, true);
      if (railQCountEl && !railQCountEl.classList.contains('hidden')) setTab('questions');
      if (foldBtn) foldBtn.focus();
    });

    setCollapsed(collapsed, false);
    paintFilters();
    renderList();
    renderQuestions();
    setTab(activeTab, false);
    renderPins();

    if (!wired) {
      wired = true;
      A.on('snapshot', () => { refresh(); renderQuestions(); });
      A.on('pm.entry', (entry) => { addEntry(entry); });
      A.on('pm.questions', renderQuestions);
      A.on('pm.unread', renderQuestions);
      A.on('pm.pins', renderPins);
      A.on('snapshot', renderPins);
      if (typeof window.setInterval === 'function') window.setInterval(() => {
        if (activeTab === 'questions' && !collapsed && !qListEl?.contains(document.activeElement)) renderQuestions();
      }, 60000);
      A.on('docs', () => { renderQuestions(); });
    }
    return [pane, rail];
  }

  Object.assign(M, {
    FILTERS,
    itemsFromEntry,
    itemsFromTranscript,
    filterItems,
    formatWhen,
    build,
    refresh,
    addEntry,
    setFilter,
    setTab,
    activeTab: () => activeTab,
    setCollapsed,
    isCollapsed: () => collapsed,
    isVisibleOnScreen,
    renderQuestions,
    items: () => items.slice(),
  });
})(window.A);
