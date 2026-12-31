'use strict';
// Anvil renderer: the Project Manager tab. Draws the transcript as one centred chat (PM replies on the left as
// plain text, the owner's messages on the right in soft bubbles, and the routine traffic between them (agent events, tool
// calls, quiet replies) folded into one line), the live typing line, and the composer: any secret boxes the PM opened, the
// listen bar, the attachment tray, the prompt box, and one control row under it with the Send / Hold to talk split button,
// the attach buttons, the status, the voice toggles, the model and a More menu.
// Attachments go two ways: pictures through images.js, every other file through files.js. Both show in one tray above
// the prompt box.
(function (A) {
  const P = (A.pm = {});
  let root, scroll, list, input, micBtn, micLabel, listenBar, listenText, meterFill, statusPill, statusText, queueText;
  let modelSel, modelPicker, modelNote, pendingModel = null, pendingTimer = null;
  let effortSel, effortNote, pendingEffort = null, effortTimer = null; // effort: the value waiting for pm.status (null: none)
  let hfBtn, driveBtn, speakBtn, stopSpeakBtn, jumpBtn, jumpCount, qAboveBtn, qAboveText, downBanner, localBanner, restartBtn, stopBtn;
  let aboveQuestions = [];
  let typing = null;           // the live "typing" bubble element
  let partialNow = null;       // the reply streaming in now: { text, docId } from pm.partial, or null (see P.partial)
  let stick = true;            // keep scrolled to the newest entry
  let unseen = 0;              // new messages that came in while the chat was scrolled up (the Latest button's count)
  let following = false;       // a smooth scroll to the newest entry is running; the scroll events it makes do not unstick the chat
  let followTimer = null;
  let holding = false;         // the owner opened a group or an item: the chat stays where it is until he goes to the bottom
  let lastTop = 0;             // the scroll position the last scroll event saw (or the one this file set, see setTop)
  let fold = null;             // the group new routine rows join; null once a real message shows after it
  let heardTimer = null;
  let flashTimer = null;       // ends the flash on the row that P.reveal last showed
  let lastDayKey = null;       // the local day (YYYY-MM-DD) of the last row drawn; a row on another day gets a divider first
  let todayKey = null;         // the day the dividers were last worded for (see relabelDays)
  const rendered = new Map();  // entry id -> element
  let scopeDoc = null;         // the doc whose chat this view is in (null: no scope, every row shows)
  let scopeAll = false;        // Show all chat: every row shows, even in a doc's chat
  let scopeHint = null;        // the one-line hint in a doc's chat when nothing is tagged to the doc yet
  let source = null;           // the project PM whose tab this is ('ppm:<project>'), or null for the main PM (see setSource)
  let shownKey = null;         // the project PM whose rows are drawn now (pmKeyNow at the last renderAll)
  let secretStack = null;      // the cards of open secret boxes, above the prompt box (see the secret boxes section)
  const secretCards = new Map(); // box id -> { box, card, ta, count, saveBtn, cancelBtn }

  // ---- pictures --------------------------------------------------------------------------------
  // Each picture is a button that opens the lightbox. Its thumbnail is fetched when the button scrolls into view
  // (or at once where IntersectionObserver is missing), and A.images.thumb caches it by id.
  function loadPicture(btn) {
    const id = btn.dataset.id;
    A.images.thumb(id).then((url) => {
      if (url === null) { btn.replaceWith(A.el('div', { class: 'bubble-pic gone', text: 'Image no longer stored' })); return; }
      const img = A.el('img', { src: url, alt: 'Picture' });
      btn.append(img);
      btn.classList.add('ready');
      // A picture known to move shows its original, so the animation plays here too. The still stays until it arrives.
      if (A.images.knownAnimated(id)) {
        A.images.originalUrl(id).then((moving) => { if (moving && img.isConnected) img.src = moving; }, () => {});
      }
    }, () => { btn.classList.add('failed'); btn.title = "Couldn't load this picture. Scroll away and back to try again."; });
  }
  // The owner's thumbnails are small; the PM's pictures are larger (see .bubble-pics.big in chat.css).
  function pictureRow(pics, big) {
    const row = A.el('div', { class: 'bubble-pics' + (big ? ' big' : '') + (pics.length === 1 ? ' one' : '') });
    pics.forEach((p, i) => {
      const label = pics.length > 1 ? `Open picture ${i + 1} of ${pics.length}` : 'Open picture';
      const btn = A.el('button', { class: 'bubble-pic', type: 'button', 'aria-label': label, dataset: { id: p.id } });
      btn.addEventListener('click', () => A.images.open(p.id));
      row.append(btn);
    });
    return row;
  }
  // ---- files in the transcript ------------------------------------------------------------------
  // Each file is a chip: its icon, name, size and a download icon. A tap saves the file, and the chip shows how far it is, or
  // Retry when it stopped (A.files.attach). Audio and video get a player instead (media.js).
  function fileChip(f) {
    if (A.media.kindOf(f)) return A.media.player(f);
    const name = f.name || 'file';
    const label = A.el('span', { class: 'file-chip-size' });
    const retry = A.el('span', { class: 'dl-retry', text: 'Retry' });
    const chip = A.el('button', { class: 'file-chip', type: 'button', title: 'Download ' + name, 'aria-label': 'Download ' + name, dataset: { id: f.id } },
      A.icon('file', 22),
      A.el('span', { class: 'file-chip-text' }, A.el('span', { class: 'file-chip-name', text: name }), label),
      retry, A.icon('download', 18));
    A.files.attach(chip, f, label, retry);
    return chip;
  }
  function fileRow(files) {
    return A.el('div', { class: 'bubble-files' }, files.map(fileChip));
  }

  // After a row is in the transcript, start loading its pictures as they come into view.
  function lazyPictures(node) {
    node.querySelectorAll('.bubble-pic[data-id]').forEach((b) => A.onScreen(b, () => loadPicture(b)));
  }

  // ---- unread markers ----------------------------------------------------------------------------
  // A PM reply the owner has not seen gets a marker in its time line: " · ● Unread" (or "· ● Needs you: ..." in amber for an
  // attention row) and a tick that marks it read. The marker is always in the line and hidden until the reply is unread, so
  // a change to the unread list only flips classes (P.unreadRefresh) and never redraws the transcript. The list is in unread.js.
  function unreadMark(id) {
    const tick = A.el('button', { class: 'unread-tick', type: 'button', title: 'Mark read', 'aria-label': 'Mark read' }, A.icon('check', 12));
    tick.addEventListener('click', () => A.unread.markRead([id]));
    return A.el('span', { class: 'unread-mark hidden' }, A.el('span', { class: 'unread-sep', text: '·' }), A.el('span', { class: 'unread-dot' }),
      A.el('span', { class: 'unread-label', text: 'Unread' }), tick);
  }
  // Puts one row in step with its unread item (or with none, when the item is gone).
  function paintUnread(node, item) {
    const mark = node.querySelector(':scope > .bubble-meta > .unread-mark');
    if (!mark) return;
    node.classList.toggle('unread', !!item);
    node.classList.toggle('unread-sticky', !!(item && item.sticky));
    node.classList.toggle('attention', !!(item && item.attention));
    mark.classList.toggle('hidden', !item);
    mark.querySelector('.unread-label').textContent = item && item.attention ? 'Needs you: ' + item.attention : 'Unread';
  }
  // Every drawn row, checked against A.state.unread.
  // A quiet reply that is flagged now comes out of its group.
  P.unreadRefresh = () => {
    const items = new Map((A.state.unread.items || []).map((i) => [i.id, i]));
    for (const [id, node] of rendered) paintUnread(node, items.get(id));
    if (!pullOut((id) => items.has(id) && !!items.get(id).attention)) paintFolds();
  };
  // The element that is on screen when a reply can be read (unread.js watches it): the row, or a quiet reply's bubble, since the
  // row of a closed item shows only its one line.
  P.rowFor = (id) => {
    const node = rendered.get(id);
    if (!node) return null;
    return infoOf(node) ? node.querySelector('.bubble') || node : node;
  };
  P.scroller = () => scroll || null;
  // Moves the chat so a row sits in the middle of the screen, and flashes it for a moment. The move is instant: a smooth
  // scroll could stop short when the window is busy, and the row would not be in view. A row in a group opens there first.
  P.reveal = (id) => {
    const node = rendered.get(id);
    if (!node || !scroll) return false;
    const group = foldOf(node);
    if (group) {
      hold();
      openFolds.add(id);
      openItems.add(id);
      paintItem(node);
      paintFold(group);
    }
    const r = node.getBoundingClientRect();
    const s = scroll.getBoundingClientRect();
    scroll.scrollTo({ top: scroll.scrollTop + (r.top - s.top) - (scroll.clientHeight - r.height) / 2, behavior: 'auto' });
    if (group) { lastTop = scroll.scrollTop; updateJump(); }
    node.classList.remove('flash');
    void node.offsetWidth;   // restarts the flash when the same row is shown again
    node.classList.add('flash');
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => node.classList.remove('flash'), 1200);
    return true;
  };
  // The toast for a message that is no longer in the chat history (pins.js and unread.js both say it).
  P.goneText = "That message is no longer in the chat history, so it can't be shown here. Its text is kept in this list.";
  // Shows a message from anywhere: another tab, a doc chat that hides it, or older than the chat the page was sent. A row
  // that is not drawn is fetched with the 40 entries before it, the chat is drawn again, and the row is looked up again.
  // A row hidden by a doc's chat shows in the PM tab (it shows every row); otherwise a doc tab reveals its chat beside it.
  // Resolves to 'shown', 'gone' (the server has no such message in the chat history) or 'error' (the request failed; a toast says so).
  P.jump = async (id) => {
    if (!rendered.has(id)) {
      try {
        const r = await A.get(`/api/pm/transcript/from/${A.enc(id)}`);
        // The loaded rows join the fetched ones in file order (P.joinRows), so no row is left out between them.
        const first = A.state.transcript[0];
        const joined = P.joinRows(A.state.transcript, r.entries || []);
        A.state.transcript = joined.rows;
        // Rows older than the fetched ones may exist when the first row on show changed: "Show earlier messages" must offer them.
        if (first && joined.rows.length && joined.rows[0].id !== first.id && !joined.head) A.state.transcriptMore = true;
        P.renderAll();
      } catch (err) {
        if (err.status === 404) return 'gone';
        A.toast('error', "Couldn't load that message: " + err.message);
        return 'error';
      }
    }
    const node = rendered.get(id);
    if (!node) return 'gone';
    if (A.tabs.activeId !== 'pm') {
      if (node.classList.contains('scope-hidden') || !(A.docChat && A.docChat.show())) A.tabs.activate('pm');
    }
    // The tab switch settles first (the chat scrolls to its newest entry), so the reveal runs after it.
    await new Promise((resolve) => setTimeout(resolve, 60));
    P.reveal(id);
    return 'shown';
  };

  // Joins the rows already loaded with a fresh copy of the chat (the newest rows, or the rows around one message). Both are
  // parts of one transcript, oldest first: the loaded rows before the first row they share with the fresh copy are kept, then
  // the fresh rows, then the loaded rows after its last shared row. With nothing shared the fresh copy is used alone, since a
  // gap cannot be told from older rows. head is how many loaded rows came first (0: the first row is the fresh copy's).
  P.joinRows = (loaded, fresh) => {
    const have = Array.isArray(loaded) ? loaded : [];
    const next = Array.isArray(fresh) ? fresh : [];
    const ids = new Set(next.map((e) => e.id));
    const first = have.findIndex((e) => ids.has(e.id));
    if (first < 0) return { rows: next, head: 0 };
    let last = first;
    have.forEach((e, i) => { if (ids.has(e.id)) last = i; });
    return { rows: [...have.slice(0, first), ...next, ...have.slice(last + 1)], head: first };
  };

  // ---- earlier messages ------------------------------------------------------------------------
  // The chat holds the newest rows only (the snapshot's 300). A button at its top asks for the 200 rows before the oldest one on
  // show, and they are put above it with the place on screen kept. It shows for the main PM's chat only, and only when the
  // snapshot said there are older rows (A.state.transcriptMore). An older backend never says so, so it never shows there.
  let earlierBtn = null;
  let earlierBusy = false;
  const earlierShown = () => !!A.state.transcriptMore && !source;
  function earlierButton() {
    if (!earlierBtn) {
      earlierBtn = A.el('button', { class: 'earlier-btn', type: 'button' });
      earlierBtn.addEventListener('click', showEarlier);
    }
    earlierBtn.disabled = earlierBusy;
    earlierBtn.textContent = earlierBusy ? 'Loading earlier messages…' : 'Show earlier messages';
    return earlierBtn;
  }
  // Puts the button in the chat when it is shown, takes it out when not, and sets its text.
  function paintEarlier() {
    const btn = earlierButton();
    if (!earlierShown()) btn.remove();
    else if (!btn.isConnected && list) list.prepend(btn);
  }
  async function showEarlier() {
    const oldest = A.state.transcript[0];
    if (earlierBusy || !oldest || !earlierShown()) return;
    earlierBusy = true;
    paintEarlier();
    try {
      const r = await A.get(`/api/pm/transcript/before/${A.enc(oldest.id)}?limit=200`);
      const have = new Set(A.state.transcript.map((e) => e.id));
      const earlier = (r.entries || []).filter((e) => !have.has(e.id));
      A.state.transcript = [...earlier, ...A.state.transcript];
      // No rows came back, though the server said there were more: stop offering them.
      A.state.transcriptMore = !!r.more && earlier.length > 0;
      earlierBusy = false;
      redrawKeepingPlace();
    } catch (err) {
      // 404: the oldest row is no longer in the transcript, so there is nothing to ask for from here.
      if (err.status === 404) A.state.transcriptMore = false;
      else A.toast('error', "Couldn't load earlier messages: " + err.message);
    }
    earlierBusy = false;
    paintEarlier();
  }
  // Draws the chat again with the same rows, and keeps the place on screen: the rows above the old top move the view down by
  // their own height. A reply still streaming in keeps its text.
  function redrawKeepingPlace() {
    const height = scroll.scrollHeight;
    const top = scroll.scrollTop;
    const held = partialNow;
    paintAll();
    list.style.paddingTop = '';
    setTop(top + (scroll.scrollHeight - height));
    if (held) {
      partialNow = held;
      ensureTyping();
      paintPartialBubble();
    }
  }

  // ---- pins ------------------------------------------------------------------------------------
  // Every PM reply and the owner message has a pin in its time line. It is faint until the row is hovered (desktop), and always
  // faint on a phone; a pinned message shows a filled pin in the accent colour. pins.js keeps the list (A.state.pins).
  function pinButton(id) {
    const btn = A.el('button', { class: 'pin-btn', type: 'button', title: 'Pin', 'aria-label': 'Pin', 'aria-pressed': 'false' });
    btn.addEventListener('click', () => A.pins.toggle(id));
    return btn;
  }
  // Puts one row's pin in step with the list: filled and labelled Unpin when the message is pinned.
  function paintPin(node, pinned) {
    const btn = node.querySelector(':scope > .bubble-meta > .pin-btn');
    if (!btn) return;
    btn.classList.toggle('on', pinned);
    btn.setAttribute('aria-pressed', pinned ? 'true' : 'false');
    btn.setAttribute('aria-label', pinned ? 'Unpin' : 'Pin');
    btn.title = pinned ? 'Unpin' : 'Pin';
    A.clear(btn).append(A.icon(pinned ? 'pinFilled' : 'pin', 13));
  }
  const isPinned = (id) => (A.state.pins.items || []).some((i) => i.id === id);
  // Every drawn row, checked against the pin list (no redraw of the transcript). A quiet reply pinned now comes out of its group.
  P.pinsRefresh = () => {
    const ids = new Set((A.state.pins.items || []).map((i) => i.id));
    for (const [id, node] of rendered) paintPin(node, ids.has(id));
    pullOut((id) => ids.has(id));
  };

  // ---- doc scope -------------------------------------------------------------------------------
  // In a doc's chat (docchat.js) only the rows tagged to that doc show: the owner's messages sent from it, the PM's answers to them,
  // and the doc's own events. Each row keeps its doc id on the element (dataset.doc, '' for none). Rows that do not belong are
  // hidden with a class and not removed, so turning the scope off (the PM tab, or Show all chat) shows them again at once.
  const scoped = () => scopeDoc !== null && !scopeAll;
  // Hides or shows one row. The groups depend on which rows show, so they are made again after a change (regroup).
  function paintScope(node) {
    node.classList.toggle('scope-hidden', scoped() && node.dataset.doc !== scopeDoc);
  }
  // The hint shows only in a doc's chat with no row for the doc yet.
  function paintHint() {
    if (!scopeHint) return;
    const shown = [...rendered.values()].some((n) => !n.classList.contains('scope-hidden'));
    scopeHint.classList.toggle('hidden', !scoped() || shown);
  }
  // Puts the chat in step with a doc (or with none, which shows every row). docchat.js calls this on attach and on release.
  P.setScope = (docId, showAll) => {
    scopeDoc = docId || null;
    scopeAll = !!showAll;
    if (!list) return;
    // A doc of a project's tree shows that project PM's rows too, so the rows are drawn again when the chat changes.
    if (shownKey !== pmKeyNow()) { P.renderAll(); loadShown(); return; }
    regroup(() => {
      for (const node of rendered.values()) paintScope(node);
      list.style.paddingTop = '';
    });
    paintHint();
    paintPartialBubble();
    if (stick) scroll.scrollTop = scroll.scrollHeight;
  };

  // ---- which chat ----------------------------------------------------------------------------
  // A project PM's chat comes on show: its saved rows are merged in (ppm.js loadTranscript), and the chat is drawn again when
  // any were added. The saved rows are read each time the chat comes on show, not kept between times.
  function loadShown() {
    const key = pmKeyNow();
    if (!key || !A.ppm) return;
    A.ppm.loadTranscript(A.ppm.projectOf(key)).then((added) => { if (added && list && pmKeyNow() === key) P.renderAll(); });
  }
  // This view shows one chat at a time. The main PM's chat (source null) is the PM tab, a doc's chat (scoped), or a project
  // PM's own tab (source is its key, 'ppm:<project>'). A doc chat whose doc is in a project's tree also shows that project PM's
  // rows for the doc. A row or a reply belongs here when its PM is the one this chat is for: the main PM's rows for every chat
  // except a project PM's own tab, and a project PM's rows only in its own tab or in a doc chat of its tree.
  const pmKeyNow = () => source || (scopeDoc && A.ppm ? A.ppm.keyOfDoc(scopeDoc) : null);
  const belongsTo = (pm) => (pm ? pm === pmKeyNow() : !source);
  // The rows drawn: the rows of the PM this chat is for, in time order with the main PM's rows in a doc chat of a project's tree.
  function rowsNow() {
    const key = pmKeyNow();
    if (!key) return A.state.transcript;
    const own = A.ppm.rows(key);
    if (source) return own;
    if (!own.length) return A.state.transcript;
    return [...A.state.transcript, ...own].sort((a, b) => ((a.ts || '') < (b.ts || '') ? -1 : (a.ts || '') > (b.ts || '') ? 1 : 0));
  }
  // The state the header, the typing bubble and the running step follow: the project PM's when this chat is one's, else the main PM's.
  function statusNow() {
    const key = pmKeyNow();
    return key ? A.ppm.statusOf(key) : (A.state.pm || {});
  }
  // Shows a project PM's tab (its key, 'ppm:<project>') or the main PM's chat (null). The rows are drawn again only when the chat
  // changes. The composer names the PM it writes to.
  P.setSource = (key) => {
    source = key || null;
    if (!list) return;
    if (input) input.placeholder = source ? `Message ${A.ppm.projectOf(source)} PM` : 'Message the Project Manager';
    if (input) input.setAttribute('aria-label', input.placeholder);
    if (shownKey !== pmKeyNow()) { P.renderAll(); loadShown(); }
    else P.status();
  };
  // A project PM's tab leaves the view: the main PM's chat comes back, when that tab's chat is still the one on show.
  P.leaveSource = (key) => { if (source === key) P.setSource(null); };
  // Shows this view's element (a project PM's tab shows the chat in the PM view, which the PM tab hides while it is not on show).
  P.showHere = () => { if (root) root.classList.remove('hidden'); };

  // ---- day dividers ----------------------------------------------------------------------------
  // A thin red line across the chat, with the name of the day on it, where a new day starts: "Today", "Yesterday", or
  // "Sat, Nov 7" (with the year only when it is not this year). Days are local calendar days. A row with no valid time gets
  // no divider. P.dayKey and P.dayLabel are pure: they read only their arguments, so the tests can call them.
  const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  // The time as a Date, or null when there is none. A missing time is not the epoch, so it is checked first.
  const dateOf = (ts) => {
    if (ts === null || ts === undefined || ts === '') return null;
    const d = new Date(ts);
    return isNaN(d) ? null : d;
  };
  // The local calendar day of a time as YYYY-MM-DD, or null when there is no valid time.
  P.dayKey = (ts) => {
    const d = dateOf(ts);
    if (!d) return null;
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  // The name of the day a time falls on, as seen from now (a Date or a time in ms; the current time when not given). '' when
  // there is no valid time.
  P.dayLabel = (ts, now) => {
    const d = dateOf(ts);
    if (!d) return '';
    const n = dateOf(now) || new Date();
    const key = P.dayKey(d);
    if (key === P.dayKey(n)) return 'Today';
    // The day before today: the date one day back, taken from the calendar, so a clock change cannot shift it.
    if (key === P.dayKey(new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1))) return 'Yesterday';
    const year = d.getFullYear() === n.getFullYear() ? '' : `, ${d.getFullYear()}`;
    return `${DAY_NAMES[d.getDay()]}, ${MONTH_NAMES[d.getMonth()]} ${d.getDate()}${year}`;
  };
  // Words one divider from its day (YYYY-MM-DD in its dataset). Noon stands in for the day, so no clock change can move it to
  // the next day. Today's divider gets the class 'today' (a stronger line).
  function paintDayText(div, now) {
    const [y, m, d] = div.dataset.day.split('-').map(Number);
    const label = P.dayLabel(new Date(y, m - 1, d, 12), now);
    div.querySelector('.day-label').textContent = label;
    div.setAttribute('aria-label', label);
    div.classList.toggle('today', label === 'Today');
  }
  // Puts a divider above a row that starts a new day compared with the last row drawn (lastDayKey). A row with no valid time
  // gets none, and a row that joins a group does not come here (the group's divider is above the group).
  function dayBreak(ts) {
    const key = P.dayKey(ts);
    if (!key || key === lastDayKey) return;
    lastDayKey = key;
    const div = A.el('div', { class: 'day-divider', role: 'separator', dataset: { day: key } }, A.el('span', { class: 'day-label' }));
    paintDayText(div, Date.now());
    put(div);
  }
  // Midnight passing moves the names on (Today becomes Yesterday, and so on). The day is checked every half minute, which is cheap.
  function relabelDays() {
    const key = P.dayKey(Date.now());
    if (key === todayKey || !list) return;
    todayKey = key;
    for (const div of list.querySelectorAll('.day-divider')) paintDayText(div, Date.now());
  }
  // A divider is hidden when every row under it, down to the next divider, is hidden by the doc's scope (see paintScope). The
  // typing bubble is skipped: it is not a row of the chat.
  function paintDays() {
    if (!list) return;
    let divider = null;
    let showing = false;
    const end = () => { if (divider) divider.classList.toggle('scope-hidden', !showing); };
    for (const child of list.children) {
      if (child.classList.contains('day-divider')) { end(); divider = child; showing = false; }
      else if (divider && !child.classList.contains('typing-row') && !child.classList.contains('scope-hidden')) showing = true;
    }
    end();
  }

  // ---- entries ---------------------------------------------------------------------------------
  // The words for the device a the owner message came from (the server sends it as entry.tag.client).
  const CLIENT_LABELS = { desktop: 'Desktop app', 'pm-app': 'PM phone app', phone: 'Phone browser', browser: 'Browser' };
  // The tag after the owner's time line, e.g. "Desktop app · home LAN". Null for an entry with no tag (older messages), so
  // nothing extra shows. It holds the place as the server gave it and never an address.
  function benTag(entry) {
    const tag = entry.tag;
    if (!tag || typeof tag !== 'object') return null;
    const text = [CLIENT_LABELS[tag.client], String(tag.place || '').trim()].filter(Boolean).join(' · ');
    return text ? A.el('span', { class: 'msg-tag', text, title: text }) : null;
  }

  // A guest's turn (a guest's chat message answered by the PM, see server/pm.js) is a side chat with the guest. Its rows are
  // dimmed and say "guest: <Name>", and they never count as unread or as new replies. The name goes in as text only.
  function guestLabel(entry) {
    return A.el('span', { class: 'guest-label', text: 'guest: ' + String(entry.guest) });
  }

  function bubble(entry) {
    const mine = A.isOwnerRole(entry.role);
    const pics = Array.isArray(entry.images) ? entry.images.filter((p) => p && p.id) : [];
    const files = Array.isArray(entry.files) ? entry.files.filter((f) => f && f.id) : [];
    // A key the PM handed over (secret_copy): its card is the whole bubble, with no text beside it.
    const copy = entry.secretCopy && entry.secretCopy.id ? copyCardOf(entry.secretCopy) : null;
    const media = pics.length || files.length || copy;
    const b = A.el('div', { class: 'bubble ' + (mine ? 'owner' : 'pm') + (entry.quiet ? ' quiet' : '') + (entry.guest ? ' guest' : '') + (pics.length ? ' has-pics' : '') + (files.length ? ' has-files' : '') + (copy ? ' has-copy' : '') });
    if (pics.length) b.append(pictureRow(pics, !mine));
    if (files.length) b.append(fileRow(files));
    if (copy) b.append(copy);
    // Text shows when there is any, or when the bubble has nothing else to show (no empty box).
    let mdEl = null;
    if (mine) { if (entry.text || !media) b.append(A.el('div', { class: 'bubble-text', text: entry.text })); }
    else if (entry.text || !media) { mdEl = A.markdown(entry.text); b.append(mdEl); }
    if (mdEl && !entry.guest && !entry.quiet && !entry.shown) applyQuestionBoxes(mdEl, questionsForEntry(entry.id));
    const meta = A.el('div', { class: 'bubble-meta' });
    if (mine && entry.source === 'voice') meta.append(A.icon('mic', 13), ' ');
    if (entry.guest) meta.append(guestLabel(entry), ' · ');
    if (entry.quiet) meta.append('quiet · ');
    meta.append(A.fmtTime(entry.ts));
    // The owner's messages say which device sent them, after the time; the " · " join is written here, as the time line does.
    const tag = mine ? benTag(entry) : null;
    if (tag) meta.append(' · ', tag);
    if (!entry.pm) meta.append(pinButton(entry.id));
    if (!mine && !entry.guest && !entry.pm) meta.append(unreadMark(entry.id));
    const routine = P.isRoutine(entry);
    if (routine) b.dataset.id = entry.id;   // unread.js reads the id of the element it watches (see P.rowFor)
    return A.el('div', { class: 'row ' + (mine ? 'right' : 'left') + (routine && entry.guest ? ' guest' : ''), dataset: { id: entry.id } },
      routine ? foldLine(entry, 'comment') : null, b, meta);
  }

  // An agent event, a digest, a doc digest or a project report: its line, and the card with the whole text under it.
  function eventCard(entry) {
    const text = String(entry.text || '').replace(/^\[Anvil event\]\s*/, '');
    const lines = text.split('\n');
    const rest = lines.slice(1).join('\n').trim();
    return A.el('div', { class: 'row center' + (entry.guest ? ' guest' : ''), dataset: { id: entry.id } }, foldLine(entry, 'bolt'),
      A.el('div', { class: 'event-card' },
        A.el('div', { class: 'event-head' }, A.icon('bolt', 16), A.el('span', { class: 'event-title', text: lines[0] }),
          A.el('span', { class: 'event-time', text: A.fmtTime(entry.ts) })),
        rest ? A.el('div', { class: 'event-body', text: rest }) : null));
  }

  // Internal plumbing the PM uses to load tools; never worth showing.
  const hidden = (entry) => entry.role === 'tool' && ((entry.tool && entry.tool.name === 'ToolSearch') || /^ToolSearch\b/.test(entry.text || ''));
  // "mcp__anvil__list_agents" -> "list_agents"
  const plain = (s) => String(s || '').replace(/mcp__\S+?__/g, '');

  // A tool step: its line, and the call's input under it.
  function toolRow(entry) {
    const t = entry.tool || {};
    return A.el('div', { class: 'row left' + (entry.guest ? ' guest' : ''), dataset: { id: entry.id } }, foldLine(entry, 'wrench'),
      A.el('pre', { class: 'tool-detail', text: JSON.stringify(t.input === undefined ? {} : t.input, null, 2) }));
  }

  // ---- routine traffic: what it says ------------------------------------------------------------
  // The rows between two real messages (agent events, digests, tool steps, quiet replies) fold into one line. The functions of
  // this part are pure: they read only their arguments, so the tests can call them.
  // Whether the last line of a reply is a question, by the rule server/unread.js keeps it unread for.
  const asksSomething = (text) => /\?[\s"'`)*_\]]*$/.test(String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).pop() || '');
  // Whether an entry is routine. A quiet reply that asks something, or has a picture, a file, a key card or a flag, is not: it
  // always shows in full. So no routine row is ever unread, and a group's line never says so.
  P.isRoutine = (entry) => {
    if (entry.role === 'event' || entry.role === 'tool') return true;
    const some = (list) => Array.isArray(list) && list.length > 0;
    return entry.role === 'pm' && !!entry.quiet && !some(entry.images) && !some(entry.files) && !entry.secretCopy && !entry.attention && !asksSomething(entry.text);
  };
  // The name a tool step counts under: the first word of its label, so "Read /opt/x.md" counts as "Read".
  P.toolName = (entry) => {
    const t = entry.tool || {};
    return plain(entry.text || t.name).trim().split(/\s+/)[0] || 'tool';
  };
  // The first line of a text that says anything, without its bold, code and heading marks.
  const firstWords = (text) => String(text || '').split('\n').map((l) => l.replace(/\*\*|`/g, '').replace(/^\s*#+\s*/, '').trim()).find(Boolean) || '';

  // The digest in an event's text (server/events.js digestText, and its two older wordings), or null. It is the whole text, or
  // it comes after an agent's event and a blank line. A quoted one in an agent's own words has other lines after it.
  const DIGEST_RE = /(?:^|\n\n)\[Anvil digest\] (\d+) routine (?:agent )?updates? /g;
  function digestOf(text) {
    const m = [...text.matchAll(DIGEST_RE)].pop();
    if (!m) return null;
    const lines = text.slice(m.index).trim().split('\n').slice(1);
    if (!lines.every((l) => l.startsWith('- '))) return null;
    const names = lines.map((l) => /^- Agent "(.+?)" \(a-[\w-]+, /.exec(l) || /^- (.+?) \(a-[\w-]+, /.exec(l)).filter(Boolean).map((x) => x[1]);
    return { at: m.index, count: Number(m[1]), names };
  }
  // An agent's event (server/pm.js formatEvent): its name, its id and what happened, or null.
  const EVENT_RE = /^\[Anvil event\] Agent "(.*?)" \((a-[\w-]+), project .*\) ([^)]+)\.$/;
  function agentEvent(text) {
    const m = EVENT_RE.exec(text.split('\n')[0]);
    return m ? { name: m[1], id: m[2], verb: m[3] } : null;
  }
  // What a routine entry is, for the line of its group: { kind, count, names, state, agentId }. count is how many updates it holds
  // (a digest holds several), state says it failed ('failed') or asked for permission ('waiting-candidate': see P.agentsRefresh).
  P.foldInfo = (entry) => {
    const info = (kind, count, names, state, agentId) => ({ kind, count, names, state: state || null, agentId: agentId || null });
    if (entry.role === 'tool') return info('step', 1, [P.toolName(entry)]);
    if (entry.role === 'pm') return info('quiet', 1, []);
    const text = String(entry.text || '');
    const digest = digestOf(text);
    const ev = agentEvent(text);
    if (ev) {
      const state = ev.verb === 'failed' || ev.verb === 'exited' ? 'failed' : ev.verb === 'needs permission' ? 'waiting-candidate' : null;
      return info('agent', 1 + (digest ? digest.count : 0), [ev.name, ...(digest ? digest.names : [])], state, ev.id);
    }
    if (digest) return info('agent', digest.count, digest.names);
    const doc = /^\[Anvil doc\] .*? edited "(.*)" \(\d+ changes? since your last look\)/.exec(text);
    if (doc) return info('doc', 1, [doc[1]]);
    const reports = [...text.matchAll(/(?:^|\n\n)\[Project report\] (.+?) \((milestone|decision|failure|conflict)\): /g)];
    if (reports.length) return info('project', reports.length, reports.map((r) => r[1]), reports.some((r) => r[2] === 'failure') ? 'failed' : null);
    return info('other', 1, []);
  };
  // The one line a routine entry shows inside its group.
  P.foldLabel = (entry) => {
    if (entry.role === 'tool') return plain(entry.text || (entry.tool || {}).name) || 'tool';
    const text = String(entry.text || '');
    if (entry.role === 'pm') return firstWords(text) || 'quiet reply';
    const digest = digestOf(text);
    const ev = agentEvent(text);
    if (ev) return [`${ev.name} ${ev.verb}`, firstWords((digest ? text.slice(0, digest.at) : text).split('\n').slice(1).join('\n'))].filter(Boolean).join(' · ');
    if (digest) return `${digest.count} routine ${digest.count === 1 ? 'update' : 'updates'}: ${digest.names.join(', ')}`;
    return firstWords(text.replace(/^\[(?:Anvil event|Anvil doc|Project report)\]\s*/, '')) || 'update';
  };
  const FOLD_WORDS = [['agent', 'agent update', 'agent updates'], ['doc', 'doc edit', 'doc edits'], ['project', 'project update', 'project updates'],
    ['step', 'step', 'steps'], ['quiet', 'quiet reply', 'quiet replies'], ['other', 'update', 'updates']];
  // The words of a group's line, from the P.foldInfo of its items in order: { text: '4 agent updates, 2 steps', names }. The names are
  // the agents, docs and projects in it (three, then how many more), or its tools with "×N" when there are none. While the PM is
  // still on it (live) and the newest item is a step, the names are that step's.
  P.foldSummary = (items, live) => {
    const text = FOLD_WORDS.map(([kind, one, many]) => {
      const n = items.reduce((sum, i) => sum + (i.kind === kind ? i.count : 0), 0);
      return n ? `${n} ${n === 1 ? one : many}` : '';
    }).filter(Boolean).join(', ');
    const last = items[items.length - 1];
    if (live && last && last.kind === 'step') return { text, names: '… ' + last.names[0] };
    const names = [...new Set(items.filter((i) => i.kind !== 'step').flatMap((i) => i.names))];
    if (names.length) return { text, names: names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3}` : '') };
    const tools = new Map();
    for (const i of items) for (const name of i.names) tools.set(name, (tools.get(name) || 0) + 1);
    return { text, names: [...tools].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(', ') };
  };

  // ---- routine traffic: the groups ---------------------------------------------------------------
  // A group (.fold) is one line above a body that holds its rows. Closed by default. What the owner opened is kept by entry id, so
  // it survives new rows and a redraw of the chat; a page reload closes everything.
  const facts = new WeakMap();   // row element -> { ts, info } (info: its P.foldInfo, or null for a real message)
  const openFolds = new Set();   // a group is open when the id of one of its rows is here
  const openItems = new Set();   // ids of the rows open to their full text
  const asks = new Map();        // agent id -> the row of its newest permission request
  let waiting = new Set();       // the rows of the requests still waiting
  let foldSeq = 0;               // numbers the groups' bodies, so each line can name its body (aria-controls)
  const infoOf = (node) => (facts.get(node) || {}).info || null;
  const foldOf = (node) => (node.parentNode && node.parentNode.classList.contains('fold-body') ? node.parentNode.parentNode : null);
  // The rows of a group that show in this chat (the doc's scope hides the others).
  const shownIn = (group) => [...group.querySelector('.fold-body').children].filter((n) => !n.classList.contains('scope-hidden'));

  // The one line of a routine row, which opens the rest of the row. It shows only inside a group (chat.css).
  function foldLine(entry, icon) {
    const label = P.foldLabel(entry);
    const line = A.el('button', { class: 'fold-line', type: 'button', title: label, 'aria-expanded': 'false' }, A.icon(icon, 14),
      A.el('span', { class: 'fold-label', text: label }), entry.guest ? guestLabel(entry) : null, A.el('span', { class: 'fold-line-time', text: A.fmtTime(entry.ts) }));
    line.addEventListener('click', () => {
      const opening = !openItems.has(entry.id);
      if (opening) { hold(); openItems.add(entry.id); } else openItems.delete(entry.id);
      paintItem(line.parentNode);
      settle(opening);
    });
    return line;
  }
  function paintItem(node) {
    const open = openItems.has(node.dataset.id);
    node.classList.toggle('open', open);
    node.querySelector(':scope > .fold-line').setAttribute('aria-expanded', String(open));
  }

  function makeFold() {
    const id = 'fold-' + (++foldSeq);
    const body = A.el('div', { class: 'fold-body hidden', id });
    const sum = A.el('button', { class: 'fold-sum', type: 'button', 'aria-expanded': 'false', 'aria-controls': id },
      A.el('span', { class: 'fold-text' }), A.el('span', { class: 'fold-names' }), A.el('span', { class: 'fold-time' }));
    const group = A.el('div', { class: 'fold' }, A.el('div', { class: 'fold-head' }, sum), body);
    sum.addEventListener('click', () => {
      const ids = shownIn(group).map((n) => n.dataset.id);
      const opening = !group.classList.contains('open');
      if (opening) { hold(); openFolds.add(ids[0]); } else ids.forEach((id) => openFolds.delete(id));
      paintFold(group);
      settle(opening);
    });
    return group;
  }
  // Puts one group in step with its rows: the words, the time of the newest one, the marks, and open or closed. It has no unread
  // mark: nothing routine is unread.
  function paintFold(group) {
    const shown = shownIn(group);
    group.classList.toggle('scope-hidden', !shown.length);
    if (!shown.length) return;
    const sum = group.querySelector('.fold-sum');
    // The group new rows join is the last thing in the chat, so it is the one the PM can still be on.
    const { text, names } = P.foldSummary(shown.map(infoOf), group === fold && statusNow().status === 'thinking');
    const time = A.fmtTime(facts.get(shown[shown.length - 1]).ts);
    const failed = shown.filter((n) => n.classList.contains('failed')).length;
    const asking = shown.filter((n) => n.classList.contains('waiting')).length;
    sum.querySelector('.fold-text').textContent = text;
    sum.querySelector('.fold-names').textContent = names;
    sum.querySelector('.fold-time').textContent = time;
    for (const mark of sum.querySelectorAll('.fold-mark')) mark.remove();
    const mark = (kind, n, icon) => { if (n) sum.append(A.el('span', { class: 'fold-mark ' + kind }, icon, A.el('span', { class: 'fold-count', text: String(n) }))); };
    mark('failed', failed, A.icon('x', 11));
    mark('waiting', asking, A.el('b', { class: 'fold-ask', 'aria-hidden': 'true' }));
    const whole = [text, names, time, failed && `${failed} failed or exited`, asking && `${asking} waiting for permission`].filter(Boolean).join(' · ');
    sum.title = whole;
    sum.setAttribute('aria-label', whole);
    const open = shown.some((n) => openFolds.has(n.dataset.id));
    group.classList.toggle('open', open);
    sum.setAttribute('aria-expanded', String(open));
    group.querySelector('.fold-body').classList.toggle('hidden', !open);
  }
  function paintFolds() {
    if (list) list.querySelectorAll('.fold').forEach(paintFold);
  }

  // A permission request counts on its group's line while it still waits: it is the agent's newest one, and the agent is still at
  // it. The agents change often, so nothing is painted while the same requests wait.
  P.agentsRefresh = () => {
    const asking = new Set((A.state.agents || []).filter((a) => a.status === 'attention').map((a) => a.id));
    const now = new Set([...asks].filter(([id]) => asking.has(id)).map(([, node]) => node));
    const changed = [...now, ...waiting].filter((node) => now.has(node) !== waiting.has(node));
    if (!changed.length) return;
    waiting = now;
    for (const node of changed) node.classList.toggle('waiting', now.has(node));
    new Set(changed.map(foldOf)).forEach((group) => { if (group) paintFold(group); });
  };

  // ---- routine traffic: where the rows go ---------------------------------------------------------
  let nextRow = null;            // rows and dividers go in before this element (null: at the end), see put
  // Puts an element in the chat at the place reached. One that is there already is not moved, so a player in it plays on.
  function put(el) {
    if (el === nextRow) nextRow = el.nextElementSibling;
    else if (nextRow) list.insertBefore(el, nextRow);
    else list.append(el);
  }
  // Puts one row in the chat. A routine row joins the group above it, or starts one. A real message ends the group, but not one
  // the doc's scope hides: in a doc's chat the rows between two messages on show are one group. A group with nothing on show yet is
  // not joined by a row that shows, so the day above the group is the day of its first row on show.
  function place(node) {
    const { ts, info } = facts.get(node);
    const shows = !node.classList.contains('scope-hidden');
    if (!info || node.dataset.out) {
      dayBreak(ts);
      put(node);
      if (shows) fold = null;
      return;
    }
    if (!fold || (shows && !shownIn(fold).length)) {
      dayBreak(ts);
      fold = makeFold();
      put(fold);
    }
    fold.querySelector('.fold-body').append(node);
  }
  // Makes the groups and the dividers again after change() has altered which rows show or fold. The rows are the same elements. What
  // is open stays open (both parts of a group that splits), and so do the place on screen and the focus.
  function regroup(change) {
    const back = keepPlace();
    const had = document.activeElement && list.contains(document.activeElement) ? document.activeElement : null;
    const hadHead = had && had.closest('.fold-head');
    const hadRows = hadHead ? shownIn(hadHead.parentNode) : [];
    const folds = [...list.querySelectorAll('.fold')];
    for (const group of folds) if (group.classList.contains('open')) for (const n of shownIn(group)) openFolds.add(n.dataset.id);
    change();
    folds.forEach((group) => group.remove());
    list.querySelectorAll('.day-divider').forEach((div) => div.remove());
    fold = null;
    lastDayKey = null;
    nextRow = [...list.children].find((n) => n.classList.contains('row')) || null;
    for (const node of rendered.values()) place(node);
    nextRow = null;
    paintFolds();
    paintDays();
    back();
    if (had && document.activeElement !== had) {
      const group = hadRows.map(foldOf).find((g) => g && !g.classList.contains('scope-hidden'));
      const to = hadHead ? group && group.querySelector('.fold-sum') : had;
      if (to) to.focus({ preventScroll: true });
    }
  }
  // Takes the quiet replies that wanted(id) names out of their groups, to show in full. They stay out until the chat is drawn again
  // from its rows, so unpinning or ticking one does not take it away from under the pointer. Says whether there were any.
  function pullOut(wanted) {
    const nodes = [...rendered].filter(([id, node]) => foldOf(node) && infoOf(node).kind === 'quiet' && wanted(id)).map(([, node]) => node);
    if (nodes.length) regroup(() => nodes.forEach((node) => { node.dataset.out = '1'; }));
    return nodes.length > 0;
  }

  function addEntry(entry, instant) {
    if (!entry || rendered.has(entry.id) || hidden(entry)) return;
    let node;
    if (entry.role === 'tool') node = toolRow(entry);
    else if (entry.role === 'event') node = eventCard(entry);
    // A guest's system line (the guest's message, or "Replied to <name> in the guest chat.") is a quiet note; its text names the guest.
    else if (entry.role === 'system') node = A.el('div', { class: 'row center' + (entry.guest ? ' guest' : ''), dataset: { id: entry.id } }, A.el('div', { class: 'system-line', text: entry.text }));
    else node = bubble(entry);
    const info = P.isRoutine(entry) ? P.foldInfo(entry) : null;
    facts.set(node, { ts: entry.ts, info });
    rendered.set(entry.id, node);
    node.dataset.doc = entry.docId || '';
    paintScope(node);
    const item = (A.state.unread.items || []).find((i) => i.id === entry.id);
    if (entry.role === 'pm' && !entry.guest) paintUnread(node, item);
    if (entry.role === 'pm' || A.isOwnerRole(entry.role)) paintPin(node, isPinned(entry.id));
    if (info) {
      paintItem(node);
      if (info.state === 'failed') node.classList.add('failed');
      if (info.state === 'waiting-candidate') asks.set(info.agentId, node);
      if (info.kind === 'quiet' && (isPinned(entry.id) || (item && item.attention))) node.dataset.out = '1';
    }
    const before = fold;   // the group this row may end
    nextRow = typing && typing.parentNode === list ? typing : null; // typing bubble always last
    place(node);
    nextRow = null;
    lazyPictures(node);
    if (!instant) {
      P.agentsRefresh();
      // A group that has ended drops the live step and shows its names.
      for (const group of new Set([before, foldOf(node)])) if (group) paintFold(group);
      paintDays();
      paintHint();
      // A new reply that lands while the chat is scrolled up counts on the Latest button. The owner's own message, a guest's row, a row
      // hidden by the doc's scope and a folded row do not; a failure or a permission request counts, folded or not.
      const hiddenNow = node.classList.contains('scope-hidden');
      const folded = !!foldOf(node) && !info.state;
      if (!stick && !hiddenNow && !entry.guest && !A.isOwnerRole(entry.role) && !folded) unseen++;
      afterAppend(A.isOwnerRole(entry.role));
    }
  }

  // ---- the place on screen ------------------------------------------------------------------------
  // Moves the chat without the scroll event taking it for the owner's own scroll.
  function setTop(top) {
    scroll.scrollTop = top;
    lastTop = scroll.scrollTop;
  }
  // The owner is opening something: the chat stays where it is, so what he clicked does not move and new rows do not pull him away.
  // It ends when he goes back to the bottom (a scroll, the Latest button, his own message) or closes the last open group.
  function hold() {
    clearTimeout(followTimer);
    following = false;
    stick = false;
    setTop(scroll.scrollTop);   // stops a smooth scroll that is still running
    if (holding) return;
    holding = true;
    // A chat shorter than the screen sits at its bottom, and would grow upwards. The room above it is held, so it grows down.
    const first = [...list.children].find((n) => n.getBoundingClientRect().height > 0);
    const room = first ? first.getBoundingClientRect().top - list.getBoundingClientRect().top : 0;
    if (room > 0) list.style.paddingTop = room + 'px';
  }
  // After a group or an item opened or closed: closing the last open group lets the chat follow new messages again when it is at its end.
  function settle(opening) {
    if (!opening && !following && !list.querySelector('.fold.open')) {
      holding = false;
      list.style.paddingTop = '';
      stick = below() < 80;
      if (stick) unseen = 0;
    }
    updateJump();
  }
  // Remembers where the rows on screen are (a row in a closed group is where the group's line is). The function it returns puts the
  // first one that still shows back in its place, or the chat at its end when it was there.
  function keepPlace() {
    const boxOf = (node) => { const group = foldOf(node); return (group && !group.classList.contains('open') ? group : node).getBoundingClientRect(); };
    const edge = scroll.getBoundingClientRect().top;
    const spots = [];
    for (const node of rendered.values()) {
      const r = boxOf(node);
      if (r.height > 0 && r.bottom > edge) spots.push([node, r.top]);
    }
    return () => {
      if (stick) { scroll.scrollTop = scroll.scrollHeight; return; }
      const spot = spots.find(([node]) => boxOf(node).height > 0);
      if (spot) setTop(scroll.scrollTop + boxOf(spot[0]).top - spot[1]);
      updateJump();
    };
  }

  function afterAppend(force) {
    if (stick || force) scrollDown(true);
    else updateJump();
  }
  function scrollDown(smooth) {
    holding = false;
    list.style.paddingTop = '';
    scroll.scrollTo({ top: scroll.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    stick = true;
    unseen = 0;
    // While a smooth scroll runs, the chat stays stuck, so the scroll events it makes do not unstick it. It ends at scrollend (or after a while).
    clearTimeout(followTimer);
    following = !!smooth;
    if (smooth) followTimer = setTimeout(endFollow, 1500);
    updateJump();
  }
  // The smooth scroll has landed: if the chat is still stuck, it goes to the newest entry even when the scroll stopped a few px short.
  function endFollow() {
    following = false;
    clearTimeout(followTimer);
    if (stick) scroll.scrollTop = scroll.scrollHeight;
  }
  // How much of the chat is below the part on screen, in px.
  const below = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight;
  // ---- open questions: thin red outline around each open PM question, with dismiss × and above-fold jump ----
  function allOpenQuestions() {
    const q = A.state.questions;
    return q && Array.isArray(q.items) ? q.items : [];
  }

  function questionsForEntry(entryId) {
    if (!entryId) return [];
    return allOpenQuestions().filter((q) => q && q.entryId === entryId);
  }

  function unwrapQuestionBoxes(mdEl) {
    if (!mdEl) return;
    const boxes = [...mdEl.querySelectorAll('.pm-q')];
    for (const box of boxes) {
      for (const extra of box.querySelectorAll(':scope > .sr, :scope > .pm-q-x')) extra.remove();
      const parent = box.parentNode;
      if (!parent) continue;
      while (box.firstChild) parent.insertBefore(box.firstChild, box);
      box.remove();
      parent.normalize();
    }
  }

  function collectTextMap(block) {
    const nodes = [];
    let full = '';
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const p = n.parentElement;
        if (!p || p.closest('.pm-q') || p.closest('button')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let cur;
    while ((cur = walker.nextNode())) {
      const start = full.length;
      const val = cur.nodeValue || '';
      full += val;
      nodes.push({ node: cur, start, end: full.length });
    }
    return { nodes, full };
  }

  function offsetToPoint(nodes, offset, isEnd) {
    for (const item of nodes) {
      if (isEnd ? offset <= item.end : offset < item.end) {
        return { node: item.node, offset: Math.max(0, offset - item.start) };
      }
    }
    const last = nodes[nodes.length - 1];
    return last ? { node: last.node, offset: last.node.nodeValue.length } : null;
  }

  function applyQuestionBoxes(mdEl, listQs) {
    unwrapQuestionBoxes(mdEl);
    if (!mdEl || !Array.isArray(listQs) || !listQs.length) return;
    const blocks = [...mdEl.querySelectorAll('p, li')];
    for (const q of listQs) {
      const target = String(q.plain || q.text || '').trim();
      if (!target) continue;
      for (const block of blocks) {
        const { nodes, full } = collectTextMap(block);
        if (!nodes.length) continue;
        let idx = full.indexOf(target);
        let matchLen = target.length;
        if (idx < 0) {
          const esc = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
          const m = new RegExp(esc).exec(full);
          if (m) { idx = m.index; matchLen = m[0].length; }
        }
        if (idx < 0) continue;
        const p1 = offsetToPoint(nodes, idx, false);
        const p2 = offsetToPoint(nodes, idx + matchLen, true);
        if (!p1 || !p2) continue;
        try {
          const range = document.createRange();
          range.setStart(p1.node, p1.offset);
          range.setEnd(p2.node, p2.offset);
          const frag = range.extractContents();
          const wrap = A.el('span', { class: 'pm-q', dataset: { qid: q.id }, role: 'note', 'aria-label': 'Open question' });
          wrap.append(A.el('span', { class: 'sr', text: 'Open question: ' }), frag);
          const xBtn = A.el('button', {
            class: 'pm-q-x',
            type: 'button',
            title: 'Dismiss open question',
            'aria-label': 'Dismiss open question',
            text: '×',
          });
          xBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            A.post('/api/pm/questions/' + A.enc(q.id) + '/dismiss', {}).catch(() => {});
          });
          wrap.append(xBtn);
          range.insertNode(wrap);
          break;
        } catch { /* fallback if DOM range cannot wrap */ }
      }
    }
  }

  function questionInCurrentScope(q) {
    if (!q) return false;
    const curPm = source || null;
    if ((q.pm || null) !== curPm) return false;
    if (scoped() && q.docId !== scopeDoc) return false;
    return true;
  }

  function updateQuestionsAbove() {
    if (!qAboveBtn || !scroll) return;
    // When the right-side pane is on screen, its Unanswered questions tab carries the count, replacing the separate red pill.
    if (A.pmMedia && typeof A.pmMedia.isVisibleOnScreen === 'function' && A.pmMedia.isVisibleOnScreen()) {
      aboveQuestions = [];
      qAboveBtn.classList.add('hidden');
      return;
    }
    const open = allOpenQuestions().filter(questionInCurrentScope);
    if (!open.length) {
      aboveQuestions = [];
      qAboveBtn.classList.add('hidden');
      return;
    }
    const sRect = scroll.getBoundingClientRect();
    const above = [];
    for (const q of open) {
      const box = list ? list.querySelector(`.pm-q[data-qid="${CSS.escape(q.id)}"]`) : null;
      const row = rendered.get(q.entryId);
      if (box && row && !row.classList.contains('scope-hidden')) {
        const r = box.getBoundingClientRect();
        if (r.height > 0 && r.bottom < sRect.top + 4) above.push(q);
      } else if (!row && A.state.transcriptMore) {
        above.push(q);
      }
    }
    aboveQuestions = above;
    if (!above.length) {
      qAboveBtn.classList.add('hidden');
      return;
    }
    const n = above.length;
    const label = `${n} open ${n === 1 ? 'question' : 'questions'} above`;
    qAboveText.textContent = `↑ ${n} open ${n === 1 ? 'question' : 'questions'}`;
    qAboveBtn.setAttribute('aria-label', `Jump to oldest open question (${label})`);
    qAboveBtn.classList.remove('hidden');
  }

  async function jumpToQuestion(entryId, qid) {
    const res = await P.jump(entryId);
    if (res !== 'shown') return res;
    const box = qid && list ? list.querySelector(`.pm-q[data-qid="${CSS.escape(qid)}"]`) : null;
    if (box && scroll) {
      const r = box.getBoundingClientRect();
      const s = scroll.getBoundingClientRect();
      scroll.scrollTo({ top: scroll.scrollTop + (r.top - s.top) - (scroll.clientHeight - r.height) / 2, behavior: 'auto' });
      box.classList.remove('pm-q-flash');
      void box.offsetWidth;
      box.classList.add('pm-q-flash');
      setTimeout(() => box.classList.remove('pm-q-flash'), 1200);
    }
    updateQuestionsAbove();
    return res;
  }
  P.jumpToQuestion = jumpToQuestion;

  async function jumpOldestQuestionAbove() {
    const oldest = aboveQuestions[0];
    if (!oldest) return;
    await jumpToQuestion(oldest.entryId, oldest.id);
  }

  P.questionsRefresh = () => {
    if (!list) return;
    const byEntry = new Map();
    for (const q of allOpenQuestions()) {
      if (!q || !q.entryId) continue;
      if (!byEntry.has(q.entryId)) byEntry.set(q.entryId, []);
      byEntry.get(q.entryId).push(q);
    }
    for (const [id, row] of rendered) {
      const mdEl = row.querySelector('.bubble.pm > .md');
      if (!mdEl) continue;
      const want = byEntry.get(id) || [];
      const haveIds = [...mdEl.querySelectorAll('.pm-q')].map((el) => el.dataset.qid).join(',');
      const wantIds = want.map((q) => q.id).join(',');
      if (haveIds !== wantIds) applyQuestionBoxes(mdEl, want);
    }
    updateQuestionsAbove();
  };

  // The Latest button shows whenever the chat is scrolled up, and its badge counts the new replies since then.
  function updateJump() {
    jumpBtn.classList.toggle('hidden', stick || below() < 2);
    jumpCount.textContent = unseen > 99 ? '99+' : String(unseen);
    jumpCount.classList.toggle('hidden', !unseen);
    jumpBtn.setAttribute('aria-label', unseen ? `Latest message, ${unseen} new` : 'Latest message');
    updateQuestionsAbove();
  }

  // Draws the whole chat from the rows on show, without moving the scroll (P.renderAll and redrawKeepingPlace use it).
  function paintAll() {
    A.clear(list);
    rendered.clear();
    fold = null;
    asks.clear();
    waiting = new Set();
    lastDayKey = null;   // the first row of the transcript gets a divider, as a new day does
    typing = null;
    partialNow = null;
    if (earlierShown()) list.append(earlierButton());
    scopeHint = scopeHint || A.el('div', { class: 'scope-hint hidden', text: 'Messages you send from this doc show here.' });
    list.append(scopeHint);
    const rows = rowsNow();
    if (source && !rows.length) list.append(A.el('div', { class: 'scope-hint ppm-empty', text: `Nothing from ${A.ppm.projectOf(source)} PM yet. Messages you send here go to it.` }));
    if (!rows.length && !scoped() && !source) {
      list.append(A.el('div', { class: 'empty-state' },
        A.el('img', { src: 'empty-anvil.svg', alt: '', class: 'empty-logo' }),
        A.el('div', { class: 'empty-kicker', text: 'Project Manager · ready' }),
        A.el('h2', { class: 'empty-title', text: 'What are we forging today?' }),
        A.el('p', { text: 'Hold the mic button (or the talk key) and speak, or type below. It can look at your projects, start agents and report back.' })));
    }
    for (const e of rows) addEntry(e, true);
    shownKey = pmKeyNow();
    P.agentsRefresh();
    P.unreadRefresh();   // paints every group too, and the dividers depend on which groups show
    P.questionsRefresh();
    paintDays();
    paintHint();
    P.status();
  }
  P.renderAll = () => {
    if (!list) return;
    paintAll();
    scrollDown(false);
  };

  // ---- typing bubble ---------------------------------------------------------------------------
  // The words beside the dots: where the PM is working. When the owner's last message came from a doc other than the one this
  // chat is for (or from another tab while a doc chat is open), it says so; otherwise it is ''. Pure: it reads only its
  // arguments, so the tests can call it. Tool and system rows are skipped; the last the owner, PM or event row decides.
  P.typingCaption = (transcript, scope, docs) => {
    const rows = transcript || [];
    let last = null;
    for (let i = rows.length - 1; i >= 0; i--) {
      // A guest's row is a side chat, so it does not decide the caption either.
      if (rows[i].guest) continue;
      const role = rows[i].role;
      if (A.isOwnerRole(role) || role === 'pm' || role === 'event') { last = rows[i]; break; }
    }
    if (!last || !A.isOwnerRole(last.role)) return '';
    const origin = last.docId || null;
    const here = scope || null;
    if (origin === here) return '';
    if (origin) {
      const doc = (docs || []).find((d) => d.id === origin);
      return doc ? `Thinking in ${doc.title || 'Untitled'}…` : 'Thinking in another doc…';
    }
    return 'Thinking from another tab…';
  };
  // The words for a reply that is working in another chat, while its text is held back (see P.partial). Pure, like the
  // caption above: the tests can call it.
  P.workingCaption = (docId, docs) => {
    if (!docId) return 'Working in the PM tab…';
    const doc = (docs || []).find((d) => d.id === docId);
    return doc ? `Working in ${doc.title || 'Untitled'}…` : 'Working in another doc…';
  };
  // Whether a streamed reply for docId shows its text in the chat with this scope (the doc id, or null for none) and show-all
  // flag. With no doc scope, or with show all, every reply shows. Pure: the tests can call it.
  P.partialInView = (docId, scope, showAll) => scope === null || scope === undefined || !!showAll || (docId || null) === scope;
  // The dots and the caption beside them, as the bubble holds them while no text shows.
  function typingContent() {
    return [A.el('span', { class: 'dots' }, A.el('i'), A.el('i'), A.el('i')), A.el('span', { class: 'typing-cap hidden' })];
  }
  function ensureTyping() {
    if (typing) return typing;
    typing = A.el('div', { class: 'row left typing-row' }, A.el('div', { class: 'bubble pm typing' }, ...typingContent()));
    list.append(typing);
    return typing;
  }
  function removeTyping() { if (typing) { typing.remove(); typing = null; partialNow = null; } }
  // True when the reply streaming in belongs to another chat than this one, so its text is held back.
  const partialHeld = () => !!partialNow && !P.partialInView(partialNow.docId, scopeDoc, scopeAll);
  // Puts the caption in step with the chat: shown when there is text for it, hidden when there is none. While a held
  // reply streams, the caption says where the PM is working instead.
  function paintTypingCaption() {
    if (!list || !typing) return;
    const cap = typing.querySelector('.typing-cap');
    if (!cap) return;
    const text = partialHeld()
      ? P.workingCaption(partialNow.docId, A.state.docs)
      : P.typingCaption(rowsNow(), scopeDoc, A.state.docs);
    cap.textContent = text;
    cap.classList.toggle('hidden', !text);
  }
  // Paints the bubble for the reply streaming in: its text when it shows in this chat, else the dots (kept, with the caption).
  function paintPartialBubble() {
    if (!list || !typing) return;
    const b = typing.firstChild;
    if (partialNow && !partialHeld()) {
      A.clear(b);
      b.append(A.markdown(partialNow.text));
    } else if (!b.querySelector('.dots')) {
      A.clear(b);
      b.append(...typingContent());
    }
    paintTypingCaption();
  }
  function updateTyping() {
    if (!list) return;
    if (statusNow().status === 'thinking') { ensureTyping(); paintTypingCaption(); afterAppend(false); } else removeTyping();
  }
  // The reply streaming in (pm.partial, with the chat it belongs to as docId). In a doc's chat only a reply for that doc shows
  // its text; another chat's reply keeps the dots and says where the PM is working. Unscoped views show every reply.
  P.partial = ({ text, docId, pm }) => {
    if (!text || !list || !belongsTo(pm)) return;
    ensureTyping();
    partialNow = { text, docId: docId || null };
    paintPartialBubble();
    afterAppend(false);
  };

  P.entry = (entry) => {
    if (!list || !belongsTo(entry.pm)) return;
    const empty = list.querySelector('.empty-state');
    if (empty) empty.remove();
    const ppmEmpty = list.querySelector('.ppm-empty');
    if (ppmEmpty) ppmEmpty.remove();
    if (entry.role === 'pm' || entry.role === 'system') removeTyping();
    addEntry(entry);
    if (entry.role !== 'pm' && entry.role !== 'system') updateTyping();
  };

  // ---- status ----------------------------------------------------------------------------------
  P.status = () => {
    if (!root) return;
    const st = statusNow();
    const s = st.status || 'starting';
    // The model, effort, restart, stop and new conversation controls are the main PM's: a project PM's chat has none of them.
    const main = !pmKeyNow();
    statusPill.className = 'pm-pill p-' + s;
    statusText.textContent = ({ idle: 'Idle', thinking: 'Thinking', starting: 'Starting', down: 'Down', asleep: 'Asleep', waking: 'Waking' })[s] || s;
    queueText.textContent = st.queue ? `${st.queue} queued` : '';
    queueText.classList.toggle('hidden', !st.queue);
    syncModel(main ? st.model : null);
    syncEffort(main ? st.model : null, st.effort);
    // The banner (and the Restart PM button inside it) shows only while the PM is down.
    downBanner.classList.toggle('hidden', !main || s !== 'down');
    // The local model's one-line banner (waking, blocked, or up with paused jobs). Empty for every other model.
    const localLine = localBannerText(st.local, main);
    localBanner.textContent = localLine;
    localBanner.classList.toggle('hidden', !localLine);
    // Stop shows only while the PM is thinking or has a queue, and is disabled when there is nothing to stop.
    stopBtn.classList.toggle('hidden', !main || (s !== 'thinking' && !st.queue));
    stopBtn.disabled = s !== 'thinking' && !st.queue;
    // The last group shows its newest step only while the PM is thinking, so it is repainted with the status.
    if (fold) paintFold(fold);
    updateTyping();
  };

  // The local Qwen4 model's banner text (its card state from pm.status's local field, see server/local-model.js). One line:
  // "Qwen4 waking...", why it is blocked, or what it paused while it is up. '' when there is nothing to say.
  function localBannerText(local, main) {
    if (!main || !local || typeof local !== 'object') return '';
    const gb = (mib) => `${Math.round((Number(mib) || 0) / 1024)} GB`;
    if (local.state === 'waking') return 'Qwen4 waking...';
    if (local.state === 'blocked' && local.blocked) {
      return `Qwen4 cannot start: it needs ${gb(local.blocked.needMiB)} and its card has ${gb(local.blocked.freeMiB)} free.`;
    }
    if (local.state === 'ready' && Array.isArray(local.paused) && local.paused.length) {
      return `Qwen4 ready, paused: ${local.paused.map((p) => p.name).join(' / ')}`;
    }
    return '';
  }

  // ---- model switch ----------------------------------------------------------------------------
  // The header chip is a dropdown. After choosing, it says "switching..." until pm.status reports the
  // new model (the backend waits for a running turn to finish first, so this can take a while).
  function setPending(model) {
    clearTimeout(pendingTimer);
    pendingModel = model;
    modelSel.disabled = !!model;
    modelPicker?.refresh();
    modelNote.classList.toggle('hidden', !model);
    if (model) {
      pendingTimer = setTimeout(() => {
        if (!pendingModel) return;
        A.toast('warn', 'The model switch is taking a while. It happens after the current reply finishes.');
        setPending(null);
        syncModel((A.state.pm || {}).model);
      }, 120000);
    }
  }
  function syncModel(model) {
    if (!modelSel) return;
    if (pendingModel) {
      if (model !== pendingModel) return;   // still the old model: keep waiting
      setPending(null);
    }
    if (!model) { modelSel.classList.add('hidden'); modelPicker?.refresh(); return; }
    modelSel.classList.remove('hidden');
    A.selectModel(modelSel, model);
    modelPicker?.refresh();
  }
  async function chooseModel() {
    const target = modelSel.value;
    if (!target || target === (A.state.pm || {}).model) return;
    setPending(target);
    const effort = A.modelPicker.saved(target, '');
    try { await A.put('/api/pm/model', { model: target, effort: A.modelPicker.variant(target) ? '' : effort }); } catch (err) {
      A.toast('error', 'Could not switch the model: ' + err.message);
      setPending(null);
      syncModel((A.state.pm || {}).model);
    }
  }

  // ---- effort ----------------------------------------------------------------------------------
  // The effort select sits next to the model. It shows the effort the PM runs at (pm.status's effort): Fable always has
  // one (low when Default), as do Opus and Sonnet 5.6 (medium). It is hidden for opencode models, which take no effort.
  // The models with no effort: opencode's and the local Qwen4 model (which runs on opencode).

  // Match the server when the PM changes back to Default.
  function effectiveEffort(model, choice) {
    if (choice) return choice;
    if (/^codex\//.test(model || '')) return 'high';
    if (/fable/i.test(model || '')) return 'low';
    return /^(?:claude2\/)?claude-(?:opus|sonnet)-5-6$/.test(model) ? 'medium' : '';
  }
  // Same shape as setPending: disabled and "switching..." until pm.status reports the new effort.
  function setEffortPending(effort) {
    clearTimeout(effortTimer);
    pendingEffort = effort;
    effortSel.disabled = effort !== null;
    effortNote.classList.toggle('hidden', effort === null);
    if (effort !== null) {
      effortTimer = setTimeout(() => {
        if (pendingEffort === null) return;
        A.toast('warn', 'The effort change is taking a while. It happens after the current reply finishes.');
        setEffortPending(null);
        syncEffort((A.state.pm || {}).model, (A.state.pm || {}).effort);
      }, 120000);
    }
  }
  function syncEffort(model, effort) {
    if (!effortSel) return;
    if (pendingEffort !== null) {
      if ((effort || '') !== pendingEffort) return;   // still the old effort: keep waiting
      setEffortPending(null);
    }
    const options = model ? A.modelPicker.levels(model) : [];
    if (!options.length) {
      effortSel.classList.add('hidden');
      if (model && A.modelPicker.variant(model)) modelPicker?.refresh();
      return;
    }
    if (effortSel.dataset.levels !== options.map(([key]) => key).join(',')) {
      effortSel.dataset.levels = options.map(([key]) => key).join(',');
      effortSel.replaceChildren(...options.map(([value, label]) => A.el('option', { value, text: label })));
    }
    effortSel.classList.remove('hidden');
    effortSel.value = effort || '';
    if (effort) A.modelPicker.remember(model, effort);
  }
  async function chooseEffort() {
    const st = A.state.pm || {};
    if (A.modelPicker.variant(st.model)) {
      modelSel.value = effortSel.value;
      A.modelPicker.remember(st.model, A.modelPicker.variant(effortSel.value));
      return chooseModel();
    }
    A.modelPicker.remember(st.model, effortSel.value);
    const expect = effectiveEffort(st.model, effortSel.value);
    // Only a visible change waits for pm.status. Picking the effort it already runs at (Default on Fable) just saves.
    const visible = expect !== (st.effort || '');
    if (visible) setEffortPending(expect);
    try { await A.put('/api/pm/effort', { effort: effortSel.value }); } catch (err) {
      A.toast('error', 'Could not change the effort: ' + err.message);
      setEffortPending(null);
      syncEffort(st.model, st.effort);
      return;
    }
    if (!visible) syncEffort(st.model, st.effort);
  }

  // ---- voice UI --------------------------------------------------------------------------------
  // Driving mode: the PM answers in short spoken sentences. The server keeps the flag at settings.pm.driving.
  function drivingOn() { return !!(A.state.settings.pm || {}).driving; }
  // Same shape as A.voice.setHandsFree: show the change at once, save it, and roll back if the save fails.
  async function setDriving(on) {
    const prev = drivingOn();
    A.state.settings.pm = { ...(A.state.settings.pm || {}), driving: on };
    A.emit('settings', A.state.settings);
    try { await A.put('/api/settings', { pm: { driving: on } }); } catch (err) {
      A.state.settings.pm = { ...(A.state.settings.pm || {}), driving: prev };
      A.emit('settings', A.state.settings);
      A.toast('error', 'Could not change driving mode: ' + err.message);
    }
  }

  P.voiceUI = () => {
    if (!root) return;
    const u = A.voice.ui;
    const vs = A.state.voice || {};
    const set = A.state.settings.voice || {};
    micBtn.classList.toggle('listening', u.listening);
    micBtn.classList.toggle('busy', u.starting || u.processing);
    micBtn.classList.toggle('unavailable', !vs.ready);
    micBtn.title = vs.ready ? 'Hold to talk' : 'Voice is not available' + (vs.error ? ': ' + vs.error : ' yet');
    micBtn.classList.toggle('cancelled', !!u.cancelled);
    micLabel.textContent = u.cancelled ? 'Cancelled' : u.listening ? 'Listening...' : u.processing ? 'Transcribing...' : u.starting ? 'Starting mic...' : 'Hold to talk';
    const showBar = u.listening || u.processing || u.starting || (u.handsFree && u.serverListening) || heardTimer;
    listenBar.classList.toggle('hidden', !showBar);
    listenBar.classList.toggle('hot', u.listening || (u.handsFree && u.serverListening));
    if (!heardTimer) {
      listenText.textContent = u.listening ? 'Listening...' : u.processing ? 'Transcribing...' : u.starting ? 'Starting the microphone...'
        : u.handsFree ? (drivingOn() ? 'Driving: listening' : 'Hands-free: listening') : '';
    }
    hfBtn.classList.toggle('on', !!set.handsFree);
    hfBtn.setAttribute('aria-pressed', set.handsFree ? 'true' : 'false');
    // The car app that driving mode is for is not part of this repo, so its button shows only while the mode is on (to turn it off).
    const driving = drivingOn();
    driveBtn.classList.toggle('hidden', !driving);
    driveBtn.classList.toggle('on', driving);
    driveBtn.setAttribute('aria-pressed', driving ? 'true' : 'false');
    // The speaker toggle shows its state as an icon, and its words are in a hidden span so the name is still read out.
    const speakOn = set.speak !== false;
    speakBtn.classList.toggle('on', speakOn);
    speakBtn.setAttribute('aria-pressed', speakOn ? 'true' : 'false');
    speakBtn.setAttribute('aria-label', speakOn ? 'Voice on' : 'Voice off');
    A.clear(speakBtn).append(A.icon(speakOn ? 'speaker' : 'speakerOff', 18), A.el('span', { class: 'sr', text: speakOn ? 'Voice on' : 'Voice off' }));
    stopSpeakBtn.disabled = !(u.speaking || u.generating);
    stopSpeakBtn.classList.toggle('active', u.speaking);
  };

  P.level = (v) => { if (meterFill) meterFill.style.transform = `scaleX(${Math.max(0.02, v).toFixed(3)})`; };

  P.heard = ({ text }) => {
    if (!root) return;
    if (!text) { A.toast('info', "I didn't catch that. Try again."); P.voiceUI(); return; }
    const set = A.state.settings.voice || {};
    if (set.autoSend === false) {
      input.value = (input.value.trim() ? input.value.trim() + ' ' : '') + text;
      autosize();
      input.focus();
      P.voiceUI();
      return;
    }
    clearTimeout(heardTimer);
    listenText.textContent = `Heard: "${text}"`;
    listenBar.classList.remove('hidden', 'hot');
    heardTimer = setTimeout(() => { heardTimer = null; P.voiceUI(); }, 3500);
  };

  // ---- sending ---------------------------------------------------------------------------------
  function autosize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.3) + 'px';
  }
  // ---- attachments in the composer --------------------------------------------------------------
  // What waits for the next message: pictures and files. Each one is { key, kind, file, status, prep, id, thumb, error,
  // progress }. kind is 'picture' (images.js) or 'file' (files.js). status is 'busy' (preparing or uploading), 'ready',
  // 'err' (retry or remove), or 'sending' (in the message on its way). progress is 0 to 1 while a file uploads.
  let pending = [];
  let pictureKey = 0;
  let uploads = Promise.resolve();   // one upload at a time, so a big batch does not fight itself
  let tray, sendBtn, sendIcon, sendSpin;
  const countOf = (kind) => pending.filter((x) => x.kind === kind).length;

  // Adds files to the tray and starts on each one. Pictures take the picture path, every other file the file path.
  // A file over the size limit, or anything past the room left in the message, gets a toast and is dropped.
  function attachFiles(files) {
    const list = Array.from(files || []);
    const pics = list.filter((f) => A.files.isPicture(f));
    const others = list.filter((f) => !A.files.isPicture(f));
    for (const f of others) if (f.size > A.files.MAX_BYTES) A.toast('warn', `${f.name} is over the ${Math.round(A.files.MAX_BYTES / 1048576)} MB limit.`);
    const fits = others.filter((f) => f.size <= A.files.MAX_BYTES);
    const picRoom = Math.max(0, A.images.MAX - countOf('picture'));
    if (pics.length > picRoom) A.toast('warn', `You can attach up to ${A.images.MAX} pictures to one message.`);
    const fileRoom = Math.max(0, A.files.MAX - countOf('file'));
    if (fits.length > fileRoom) A.toast('warn', `You can attach up to ${A.files.MAX} files to one message.`);
    for (const file of pics.slice(0, picRoom)) addItem('picture', file);
    for (const file of fits.slice(0, fileRoom)) addItem('file', file);
    renderTray();
  }
  function addItem(kind, file) {
    const item = { key: ++pictureKey, kind, file, status: 'busy', prep: null, id: null, thumb: null, error: '', progress: 0 };
    pending.push(item);
    queueUpload(item);
  }
  function queueUpload(item) { uploads = uploads.then(() => (item.kind === 'file' ? processFile(item) : processPicture(item))); }
  // Prepares (shrinks and encodes) a picture if that has not happened yet, then uploads it.
  async function processPicture(item) {
    if (!pending.includes(item)) return;   // removed before its turn
    item.status = 'busy';
    if (!item.prep) {
      try {
        item.prep = await A.images.prepare(item.file);
        item.thumb = item.prep.thumbUrl;
        renderTray();
      } catch (err) {
        pending = pending.filter((x) => x !== item);
        renderTray();
        A.toast('error', err.message);
        return;
      }
    }
    if (!pending.includes(item)) return;
    try {
      const r = await A.images.upload(item.prep, item.file.name);
      item.id = r.id;
      item.status = 'ready';
    } catch (err) {
      item.status = 'err';
      item.error = err.message;
      A.toast('error', "That picture didn't upload. " + err.message);
    }
    renderTray();
  }
  // Uploads a file in chunks (files.js) and shows its progress on the tile. A failure leaves a tile with Retry.
  async function processFile(item) {
    if (!pending.includes(item)) return;   // removed before its turn
    item.status = 'busy';
    item.progress = 0;
    renderTray();
    try {
      const r = await A.files.upload(item.file, (f) => { item.progress = f; renderTray(); });
      item.id = r.id;
      item.status = 'ready';
    } catch (err) {
      item.status = 'err';
      item.error = err.message;
      A.toast('error', `${item.file.name || 'That file'} didn't upload. ${err.message}`);
    }
    renderTray();
  }
  function retryItem(item) { queueUpload(item); renderTray(); }
  function removeItem(item) { pending = pending.filter((x) => x !== item); renderTray(); }

  // Draws the tray: one tile per picture or file, with its state, a retry on failure and a remove button.
  function renderTray() {
    if (!tray) return;
    A.clear(tray);
    tray.classList.toggle('hidden', !pending.length);
    pending.forEach((item, i) => tray.append(item.kind === 'file' ? fileTile(item) : pictureTile(item, i + 1)));
    updateSend();
  }
  function pictureTile(item, n) {
    return A.el('div', { class: 'att att-' + item.status, title: item.status === 'err' ? item.error : '' },
      item.thumb ? A.el('img', { class: 'att-img', src: item.thumb, alt: `Picture ${n}` }) : null,
      item.status === 'busy' ? A.el('span', { class: 'spin', 'aria-hidden': 'true' }) : null,
      item.status === 'err' ? A.el('button', { class: 'att-retry', type: 'button', 'aria-label': `Try picture ${n} again`, onclick: () => retryItem(item) }, 'Retry') : null,
      A.el('button', { class: 'att-x', type: 'button', 'aria-label': `Remove picture ${n}`, title: 'Remove', disabled: item.status === 'sending', onclick: () => removeItem(item) }, A.icon('x', 14)));
  }
  // A file tile: its icon, name and size (or the upload percentage), a bar while it uploads, Retry and a remove button.
  function fileTile(item) {
    const name = item.file.name || 'file';
    const pct = Math.round(item.progress * 100);
    const meta = item.status === 'busy' ? `Uploading ${pct}%` : item.status === 'err' ? 'Not sent' : A.files.size(item.file.size);
    return A.el('div', { class: 'att att-file att-' + item.status, title: item.status === 'err' ? item.error : name },
      A.icon('file', 22),
      A.el('div', { class: 'att-file-text' }, A.el('span', { class: 'att-file-name', text: name }), A.el('span', { class: 'att-file-meta', text: meta })),
      item.status === 'err' ? A.el('button', { class: 'att-retry', type: 'button', 'aria-label': `Try ${name} again`, onclick: () => retryItem(item) }, 'Retry') : null,
      item.status === 'busy' ? A.el('span', { class: 'att-bar', 'aria-hidden': 'true' }, A.el('i', { style: { width: pct + '%' } })) : null,
      A.el('button', { class: 'att-x', type: 'button', 'aria-label': `Remove ${name}`, title: 'Remove', disabled: item.status === 'sending', onclick: () => removeItem(item) }, A.icon('x', 14)));
  }
  // Send waits while an attachment is still busy: it is disabled and shows a spinner.
  function updateSend() {
    if (!sendBtn) return;
    const busy = pending.some((x) => x.status === 'busy');
    sendBtn.disabled = busy;
    sendBtn.title = busy ? 'Waiting for the uploads to finish' : A.touchInput() ? 'Send' : 'Send (Enter)';
    sendIcon.classList.toggle('hidden', busy);
    sendSpin.classList.toggle('hidden', !busy);
  }

  async function send() {
    const text = input.value.trim();
    if (pending.some((x) => x.status === 'busy')) { A.toast('info', 'Wait for the uploads to finish.', 2500); return; }
    const bad = pending.find((x) => x.status === 'err');
    if (bad) { A.toast('error', `${bad.kind === 'file' ? 'A file' : 'A picture'} did not upload. Retry it or remove it first.`); return; }
    const ready = pending.filter((x) => x.status === 'ready');
    if (!text && !ready.length) return;
    const ids = ready.filter((x) => x.kind === 'picture').map((x) => x.id);
    const fileIds = ready.filter((x) => x.kind === 'file').map((x) => x.id);
    ready.forEach((x) => { x.status = 'sending'; });
    input.value = '';
    autosize();
    renderTray();
    try {
      // The files list is sent only when there are files, so a picture-only or text-only message is unchanged.
      // The tab the owner has open goes along (null on the Project Manager tab); the server turns it into a note for the PM.
      const body = { text, source: 'typed', clientId: A.clientId, images: ids, view: A.tabs.viewContext() };
      if (fileIds.length) body.files = fileIds;
      await A.post('/api/pm/send', body);
      pending = pending.filter((x) => !ready.includes(x));
    } catch (err) {
      ready.forEach((x) => { x.status = 'ready'; });
      input.value = text;
      autosize();
      A.toast('error', 'Could not send: ' + err.message);
    }
    renderTray();
  }

  // Pictures and files in the clipboard are attached the same way the attach button attaches them.
  function pasteFiles(e) {
    const dt = e.clipboardData;
    if (!dt) return;
    const files = Array.from(dt.items || []).filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
    if (!files.length) return;
    attachFiles(files);
    // Text that came with the file still pastes; a file-only paste is taken care of here.
    if (!dt.getData('text/plain')) e.preventDefault();
  }
  const action = (path, okText) => async () => {
    try { await A.post(path); if (okText) A.toast('info', okText, 2500); } catch (err) { A.toast('error', err.message); }
  };

  // ---- secret boxes ----------------------------------------------------------------------------
  // A secret box (the secret_box tool; server/secretbox.js) is a card above the prompt box, with a paste box for a key,
  // token or password. Its text is transparent and masked, so nothing that is pasted or typed shows on screen. The page
  // keeps no copy: the text is read once, for the save call, and the box is cleared when the card goes. The only words
  // that show are the counts of lines and characters.
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  /** The live count under the paste box: lines and characters, nothing of the text itself. */
  const secretCount = (text) => {
    // The final line break does not start a new line, so a key of eight lines with its line break counts eight.
    const trimmed = text.replace(/\s+$/, '');
    const lines = trimmed === '' ? 0 : trimmed.split(/\r\n|\r|\n/).length;
    return `${plural(lines, 'line', 'lines')} · ${plural(Array.from(text).length, 'character', 'characters')}`;
  };

  /** Takes a card off the stack and clears its paste box. Safe to call for an id with no card. */
  function removeSecretCard(id) {
    const c = secretCards.get(id);
    if (c) {
      c.ta.value = '';
      c.card.remove();
      secretCards.delete(id);
    }
    if (secretStack) secretStack.classList.toggle('hidden', secretCards.size === 0);
  }

  /** Builds the card for one open box: its label, where the secret goes, the masked paste box, the counts, and the buttons. */
  function secretCardOf(box) {
    const ta = A.el('textarea', {
      class: 'secret-text', rows: 4, id: `secret-text-${box.id}`, 'aria-label': `Paste the secret for ${box.label}`,
      spellcheck: 'false', autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off',
      'data-gramm': 'false', 'data-lpignore': 'true', 'data-1p-ignore': 'true', 'data-form-type': 'other',
    });
    const count = A.el('span', { class: 'secret-count', 'aria-live': 'polite', text: secretCount('') });
    ta.addEventListener('input', () => { count.textContent = secretCount(ta.value); });
    const saveBtn = A.el('button', { class: 'btn primary small secret-save', type: 'button' }, A.icon('check', 16), 'Save');
    const cancelBtn = A.el('button', { class: 'btn small secret-cancel', type: 'button' }, 'Cancel');
    const busy = (on) => { saveBtn.disabled = on; cancelBtn.disabled = on; };

    // Save: the text goes to the backend once. Only after it is saved is the box cleared and the card taken away. A closed
    // box (saved already, expired, or cancelled) goes away too; any other failure keeps the text, so the owner can fix it.
    saveBtn.addEventListener('click', async () => {
      if (!ta.value.trim()) { A.toast('error', 'The box is empty. Paste the secret first.'); return; }
      busy(true);
      try {
        const r = await A.post(`/api/secret/${A.enc(box.id)}/save`, { content: ta.value });
        removeSecretCard(box.id);
        A.toast('info', `Saved to ${r.path} (${r.bytes} bytes, fp ${r.fingerprint})`, 6000);
      } catch (err) {
        if ([404, 409, 410].includes(err.status)) removeSecretCard(box.id);
        else busy(false);
        A.toast('error', err.message);
      }
    });
    cancelBtn.addEventListener('click', async () => {
      busy(true);
      try {
        await A.post(`/api/secret/${A.enc(box.id)}/cancel`);
        removeSecretCard(box.id);
      } catch (err) {
        if ([404, 410].includes(err.status)) removeSecretCard(box.id);
        else busy(false);
        A.toast('error', err.message);
      }
    });

    const card = A.el('div', { class: 'secret-card', role: 'group', 'aria-label': `Secret box: ${box.label}` },
      A.el('div', { class: 'secret-head' },
        A.el('span', { class: 'secret-title', text: 'Secret box' }),
        A.el('span', { class: 'secret-label', text: box.label })),
      A.el('div', { class: 'secret-path' }, 'Saves to ', A.el('code', { text: box.path }), ` (mode ${box.mode})`),
      ta,
      A.el('div', { class: 'secret-foot' }, count, A.el('div', { class: 'secret-buttons' }, cancelBtn, saveBtn)));
    return { box, card, ta, count, saveBtn, cancelBtn };
  }

  /** Puts a card on the stack for a box that is not shown yet. A card already shown keeps what was typed in it. */
  function addSecretCard(box) {
    if (!secretStack || secretCards.has(box.id)) return;
    const c = secretCardOf(box);
    secretCards.set(box.id, c);
    secretStack.append(c.card);
    secretStack.classList.remove('hidden');
  }

  /** Keeps the cards in step with the snapshot: a box the server no longer lists (closed while offline) goes away. */
  P.secretSync = () => {
    const open = new Set((A.state.secretBoxes || []).map((b) => b.id));
    for (const id of [...secretCards.keys()]) if (!open.has(id)) removeSecretCard(id);
    for (const b of A.state.secretBoxes || []) addSecretCard(b);
  };
  // A box the PM opened: its card goes up, and a toast says so (the box may be out of view on another tab).
  P.secretOpen = (box) => {
    addSecretCard(box);
    A.toast('info', `The Project Manager opened a secret box: ${box.label}`, 6000);
  };
  // A box closed on any device, or expired: its card goes, and the text in it is cleared.
  P.secretClose = ({ id }) => removeSecretCard(id);

  // ---- copy a key (secret_copy; server/secretcopy.js) ------------------------------------------
  // The PM hands the owner a key as a card with a Copy button. This page never holds the key: the desktop app copies it in its own
  // process, and a browser fetches it in one step and writes it to the clipboard (copyKey). The card keeps only the label,
  // the fingerprint and whether a copy went through.
  const copyCards = new Map(); // grant id -> the cards that show it ({ card, update })
  let copyClient = null;       // the random id this page sends with its tokens: made once per page load, kept here only

  function clientId() {
    if (!copyClient) {
      const bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      copyClient = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    return copyClient;
  }
  // An Error that carries the HTTP status (none for a network failure), so a card can tell an expired key from a failed copy.
  const copyError = (status, message) => Object.assign(new Error(message || 'The copy failed'), { status });
  // Keeps the page's copy of a grant's state in step (the card is built from it), with no value in it.
  const rememberCopy = (id, g) => { if (A.state.secretCopies) A.state.secretCopies[id] = g; };
  // A grant the snapshot does not list (the app restarted, or it is old) is expired. A copy that went through makes it "done".
  const copyStateOf = (g) => (!g || g.expired ? 'expired' : g.copies > 0 ? 'done' : 'ready');

  // The two requests of one browser copy: a one-time token, then the value for it. Resolves the answer { value, bytes, fingerprint }.
  async function revealKey(id) {
    const t = await A.post(`/api/secret-copy/${A.enc(id)}/token`, { client: clientId() });
    return A.post('/api/secret-copy/reveal', { token: t.token, client: clientId() });
  }
  // A browser copy. First choice: navigator.clipboard.write with a promise for the value, so the fetches run inside the click
  // (Safari on iOS needs the click's permission to still be live). If that write fails for a reason other than the server's
  // answer, a fresh token and writeText; then the textarea (A.copyThroughTextarea). The value is dropped as soon as it is written.
  async function copyInBrowser(id) {
    const clip = navigator.clipboard;
    if (clip && typeof clip.write === 'function' && window.ClipboardItem) {
      let serverError = null;
      const text = revealKey(id).then((r) => new Blob([r.value], { type: 'text/plain' }), (err) => { serverError = err; throw err; });
      text.catch(() => {}); // a write that fails early must not leave an unhandled rejection behind
      try {
        await clip.write([new ClipboardItem({ 'text/plain': text })]);
        return;
      } catch (err) {
        // A refused token or grant (410, 409, 403) is the answer; there is no second try for it.
        if (serverError) throw serverError;
      }
    }
    const r = await revealKey(id);
    if (clip && typeof clip.writeText === 'function') {
      try { await clip.writeText(r.value); return; } catch { /* the textarea below is the last try */ }
    }
    if (!A.copyThroughTextarea(r.value)) throw copyError(null, 'The browser blocked the copy.');
  }
  // One copy of a key. The desktop app copies it itself (window.anvil.secretCopy, see app/main.js); a browser uses copyInBrowser.
  // Resolves when the value is on the clipboard; throws an Error with .status for a server answer.
  async function copyKey(id) {
    if (window.anvil && typeof window.anvil.secretCopy === 'function') {
      const r = await window.anvil.secretCopy(id);
      if (r && r.ok) return;
      throw copyError(r && r.status, r && r.error);
    }
    return copyInBrowser(id);
  }

  /** Builds the card for a key the PM handed over: "Copy key", the label, the fingerprint, and the Copy button. */
  function copyCardOf(sc) {
    const id = String(sc.id);
    const known = (A.state.secretCopies || {})[id];
    let state = copyStateOf(known);
    let copies = (known && known.copies) || 0;
    const status = A.el('span', { class: 'copy-status', 'aria-live': 'polite' });
    const btn = A.el('button', { class: 'btn primary small copy-btn', type: 'button' });
    const card = A.el('div', { class: 'secret-card copy-card', role: 'group', 'aria-label': `Copy key: ${sc.label}` },
      A.el('div', { class: 'secret-head' },
        A.el('span', { class: 'secret-title', text: 'Copy key' }),
        A.el('span', { class: 'secret-label', text: String(sc.label) })),
      A.el('div', { class: 'copy-fp' }, 'fingerprint ', A.el('code', { text: String(sc.fingerprint) })),
      A.el('div', { class: 'secret-foot' }, status, A.el('div', { class: 'secret-buttons' }, btn)));

    // The words for each state. Expired and changed leave no button: the PM has to hand the key over again.
    const paint = () => {
      card.dataset.state = state;
      A.clear(status);
      if (state === 'expired') status.textContent = 'Expired: ask the PM again';
      else if (state === 'changed') status.textContent = 'The file changed: ask the PM again';
      else if (copies > 0) status.append(A.el('span', { class: 'copy-done' }, A.icon('check', 16), 'Copied'));
      btn.hidden = state === 'expired' || state === 'changed';
      btn.disabled = state === 'copying';
      btn.textContent = state === 'copying' ? 'Copying...' : copies > 0 ? 'Copy again' : 'Copy';
    };
    btn.addEventListener('click', async () => {
      if (state === 'copying') return;
      state = 'copying';
      paint();
      try {
        await copyKey(id);
        copies += 1;
        state = 'done';
        rememberCopy(id, { copies, expired: false });
      } catch (err) {
        if (err.status === 404 || err.status === 410) { state = 'expired'; rememberCopy(id, { copies, expired: true }); }
        else if (err.status === 409) state = 'changed';
        else { state = copies > 0 ? 'done' : 'ready'; A.toast('error', err.message); }
      }
      paint();
    });
    // A copy on any device (secretcopy.state): the same words here. A card that is no longer on the page is let go.
    const rec = {
      card,
      update: (g) => {
        copies = g.copies || 0;
        if (g.expired) state = 'expired';
        else if (state !== 'copying' && state !== 'changed') state = copyStateOf({ copies, expired: false });
        paint();
      },
    };
    paint();
    if (!copyCards.has(id)) copyCards.set(id, new Set());
    copyCards.get(id).add(rec);
    return card;
  }
  // The server says a grant was copied (or expired): every card that shows it updates. Only the count and the expiry travel.
  P.copyState = ({ id, copies, expired }) => {
    const g = { copies: copies || 0, expired: !!expired };
    rememberCopy(String(id), g);
    const list = copyCards.get(String(id));
    if (!list) return;
    for (const rec of [...list]) {
      if (rec.card.isConnected) rec.update(g);
      else list.delete(rec);
    }
  };

  // ---- build -----------------------------------------------------------------------------------
  P.build = () => {
    const modelOptions = () => A.PM_MODELS.map(([id, label]) => A.el('option', { value: id, text: label }));
    modelSel = A.el('select', { class: 'model-select hidden', id: 'pm-model', title: 'Switch the Project Manager model', 'aria-label': 'Project Manager model' },
      modelOptions());
    modelSel.addEventListener('change', chooseModel);
    // The list changed: the menu is filled again, with the model on show still picked.
    A.on('pm.models', () => {
      const shown = modelSel.value;
      modelSel.replaceChildren(...modelOptions());
      if (shown) A.selectModel(modelSel, shown);
    });
    modelNote = A.el('span', { class: 'model-note hidden', id: 'pm-model-note', text: 'switching...' });
    effortSel = A.el('select', { class: 'model-select hidden', id: 'pm-effort', title: 'Thinking effort', 'aria-label': 'Project Manager effort' },
      [['', 'Default'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'XHigh'], ['max', 'Max']].map(([id, label]) => A.el('option', { value: id, text: label })));
    effortSel.addEventListener('change', chooseEffort);
    effortNote = A.el('span', { class: 'model-note hidden', id: 'pm-effort-note', text: 'switching...' });
    statusText = A.el('span');
    queueText = A.el('span', { class: 'queue hidden' });
    statusPill = A.el('span', { class: 'pm-pill p-starting', id: 'pm-status' }, A.el('i', { class: 'dot' }), statusText, queueText);
    stopBtn = A.el('button', { class: 'ghost-btn hidden', id: 'pm-stop', type: 'button', title: 'Stop what the PM is doing' }, A.icon('stop', 14), 'Stop');
    stopBtn.addEventListener('click', action('/api/pm/stop'));

    modelPicker = A.modelPicker.attach(modelSel, {
      effort: effortSel, above: true, onPick: (model, effort) => {
        if (model === (A.state.pm || {}).model && effort !== undefined && !A.modelPicker.variant(model)) {
          effortSel.value = effort;
          chooseEffort();
        } else chooseModel();
      },
    });

    // The restart button lives in the down banner at the top of the view. P.status shows the banner only when the PM is down.
    restartBtn = A.el('button', { class: 'btn primary small', id: 'pm-restart', type: 'button' }, A.icon('refresh', 16), 'Restart PM');
    restartBtn.addEventListener('click', action('/api/pm/restart', 'Restarting the Project Manager.'));
    downBanner = A.el('div', { class: 'banner error hidden', id: 'pm-down' },
      A.el('span', { text: 'The Project Manager process is down. Anvil restarts it automatically; use Restart PM if it stays down.' }), restartBtn);
    localBanner = A.el('div', { class: 'banner hidden', id: 'pm-local' });

    list = A.el('div', { class: 'transcript' });
    scroll = A.el('div', { class: 'transcript-scroll', id: 'pm-scroll' }, list);
    scroll.addEventListener('scroll', () => {
      const down = scroll.scrollTop > lastTop;
      // A smooth follow only ever moves down. A move up while it runs is the owner scrolling away (or a jump to an older reply), so
      // the follow ends there: it must not pull the chat back to the newest entry when it lands.
      if (following && scroll.scrollTop < lastTop - 1) { following = false; clearTimeout(followTimer); }
      lastTop = scroll.scrollTop;
      // While the owner reads something he opened, only his own scroll down to the end sticks the chat again. A move up does not:
      // the chat also moves up by itself when the typing line goes.
      if (!following) stick = below() < 80 && (!holding || down);
      if (stick) holding = false;
      if (stick) unseen = 0;
      updateJump();
    });
    scroll.addEventListener('scrollend', endFollow);
    // Keep the newest message in view when the layout changes (the listening bar appearing, window resize).
    const keepStuck = new ResizeObserver(() => { if (stick) scroll.scrollTop = scroll.scrollHeight; else updateJump(); });
    keepStuck.observe(scroll);
    keepStuck.observe(list);
    // The round Latest button over the chat's bottom right: an arrow, and a badge with the count of new replies.
    jumpCount = A.el('span', { class: 'jump-count hidden', 'aria-hidden': 'true' });
    jumpBtn = A.el('button', { class: 'jump-latest hidden', type: 'button', title: 'Latest message', 'aria-label': 'Latest message' }, A.icon('arrowDown', 20), jumpCount);
    jumpBtn.addEventListener('click', () => scrollDown(true));
    qAboveText = A.el('span', { class: 'q-above-text' });
    qAboveBtn = A.el('button', { class: 'q-above hidden', id: 'pm-q-above', type: 'button', title: 'Jump to oldest open question above' },
      A.el('span', { class: 'q-above-dot', 'aria-hidden': 'true' }), qAboveText);
    qAboveBtn.addEventListener('click', () => jumpOldestQuestionAbove());

    // listening bar with live meter
    meterFill = A.el('i', { class: 'meter-fill' });
    listenText = A.el('span', { class: 'listen-text' });
    listenBar = A.el('div', { class: 'listen-bar hidden' }, A.el('span', { class: 'rec-dot' }), listenText, A.el('div', { class: 'meter' }, meterFill));

    input = A.el('textarea', { id: 'pm-input', rows: 1, placeholder: 'Message the Project Manager', 'aria-label': 'Message the Project Manager' });
    input.addEventListener('input', autosize);
    input.addEventListener('keydown', (e) => {
      if (A.enterSends(e)) { e.preventDefault(); send(); }
    });
    input.addEventListener('paste', pasteFiles);
    // The prompt box is the bordered panel around the text box; the border brightens on focus (see chat.css).
    const inputBox = A.el('div', { class: 'input-box' }, input);

    // Attachments: the attach button opens the gallery or any file (on a phone too); the camera button, shown only on a
    // phone or touch screen in the browser, opens the camera.
    tray = A.el('div', { class: 'att-tray hidden', id: 'pm-tray' });
    const fileIn = A.el('input', { type: 'file', multiple: true, id: 'pm-file', class: 'hidden', tabindex: '-1' });
    const camIn = A.el('input', { type: 'file', accept: 'image/*', capture: 'environment', id: 'pm-camera-input', class: 'hidden', tabindex: '-1' });
    const attachBtn = A.el('button', { class: 'attach-btn', id: 'pm-attach', type: 'button', title: 'Attach files', 'aria-label': 'Attach files' }, A.icon('paperclip', 22));
    attachBtn.addEventListener('click', () => fileIn.click());
    const camBtn = A.el('button', { class: 'attach-btn hidden', id: 'pm-camera', type: 'button', title: 'Take a photo', 'aria-label': 'Take a photo' }, A.icon('camera', 22));
    camBtn.addEventListener('click', () => camIn.click());
    const cameraQuery = window.matchMedia('(pointer: coarse), (max-width: 820px)');
    const showCamera = () => camBtn.classList.toggle('hidden', !(window.anvil && window.anvil.web && cameraQuery.matches));
    cameraQuery.addEventListener('change', showCamera);
    showCamera();
    for (const inp of [fileIn, camIn]) {
      inp.addEventListener('change', () => { attachFiles(inp.files); inp.value = ''; });
    }

    // Left half of the split button. Its spinner shows while an upload is busy (see updateSend).
    sendSpin = A.el('span', { class: 'spin hidden', 'aria-hidden': 'true' });
    sendIcon = A.icon('send', 16);
    sendBtn = A.el('button', { class: 'split-send', id: 'pm-send', type: 'button', title: A.touchInput() ? 'Send' : 'Send (Enter)' }, sendIcon, sendSpin, 'Send');
    sendBtn.addEventListener('click', send);

    // Right half of the split button: hold to talk. Its label changes with the voice state (see P.voiceUI).
    micLabel = A.el('span', { class: 'mic-label', text: 'Hold to talk' });
    micBtn = A.el('button', { class: 'split-talk mic', id: 'mic-btn', type: 'button', 'aria-label': 'Hold to talk' }, A.icon('mic', 16), micLabel);
    const down = (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      try { micBtn.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }
      A.voice.pttDown();
    };
    micBtn.addEventListener('pointerdown', down);
    micBtn.addEventListener('pointerup', () => A.voice.pttUp());
    micBtn.addEventListener('pointercancel', () => A.voice.pttUp());
    // Sliding a finger or pen off the button cancels the hold. The pointer is captured, so moves keep coming.
    micBtn.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'mouse') return;
      if (!A.voice.pttHeld()) return;
      const r = micBtn.getBoundingClientRect();
      const slack = 8;
      if (e.clientX < r.left - slack || e.clientX > r.right + slack || e.clientY < r.top - slack || e.clientY > r.bottom + slack) A.voice.pttCancel();
    });
    micBtn.addEventListener('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); A.voice.pttDown(); } });
    micBtn.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); A.voice.pttUp(); } });
    micBtn.addEventListener('contextmenu', (e) => e.preventDefault());

    // The voice toggles are round icon buttons. Their words are in a hidden span (and aria-label) so the names are still read.
    hfBtn = A.el('button', { class: 'icon-toggle', id: 'hf-btn', type: 'button', title: 'Keep listening and send each sentence when you pause', 'aria-label': 'Hands-free' },
      A.icon('hands', 18), A.el('span', { class: 'sr', text: 'Hands-free' }));
    hfBtn.addEventListener('click', () => A.voice.setHandsFree(!(A.state.settings.voice || {}).handsFree));
    driveBtn = A.el('button', { class: 'icon-toggle hidden', id: 'drive-btn', type: 'button', title: 'Driving mode: short spoken answers, one topic at a time', 'aria-label': 'Driving mode' },
      A.icon('car', 18), A.el('span', { class: 'sr', text: 'Driving mode' }));
    driveBtn.addEventListener('click', () => setDriving(!drivingOn()));
    speakBtn = A.el('button', { class: 'icon-toggle', id: 'speak-btn', type: 'button', title: 'Speak the PM\'s replies out loud' });
    speakBtn.addEventListener('click', () => A.voice.setSpeak((A.state.settings.voice || {}).speak === false));
    stopSpeakBtn = A.el('button', { class: 'icon-toggle', id: 'stop-speak-btn', type: 'button', title: 'Stop speaking now', 'aria-label': 'Stop speaking' },
      A.icon('mute', 18), A.el('span', { class: 'sr', text: 'Stop speaking' }));
    stopSpeakBtn.addEventListener('click', () => A.voice.stopSpeaking());

    // Under the prompt box: the split button and the attach buttons on the left, the status and the rest on the right.
    const attachGroup = A.el('div', { class: 'attach-group' }, attachBtn, camBtn, fileIn, camIn);
    const splitBtn = A.el('div', { class: 'split-btn' }, sendBtn, micBtn);
    const controlLeft = A.el('div', { class: 'control-left' }, splitBtn, attachGroup);
    const controlRight = A.el('div', { class: 'control-right' }, statusPill, stopBtn, driveBtn, hfBtn, speakBtn, stopSpeakBtn,
      A.el('span', { class: 'ctl-div', 'aria-hidden': 'true' }), modelPicker.node, modelNote, effortSel, effortNote);
    const controlRow = A.el('div', { class: 'control-row' }, controlLeft, controlRight);
    // On a phone Enter makes a new line and the Send button sends, so the hint says that (see A.enterSends).
    const hintWords = A.touchInput() ? 'Tap Send to send · Enter for a new line · ' : 'Enter to send · Shift+Enter for a new line · ';
    const hint = A.el('div', { class: 'composer-hint' }, hintWords, A.el('span', { id: 'ptt-hint' }));
    // The secret boxes sit at the top of the composer, above the listen bar: hidden until one is open.
    secretStack = A.el('div', { class: 'secret-stack hidden', id: 'secret-stack' });
    const composer = A.el('div', { class: 'composer', id: 'pm-composer' }, secretStack, listenBar, tray, inputBox, controlRow, hint);

    // Files dragged over the composer light it up; dropping them attaches them. The counter keeps the
    // highlight steady while the pointer moves over the composer's children.
    let dragDepth = 0;
    composer.addEventListener('dragenter', (e) => { if (!A.images.hasFiles(e)) return; e.preventDefault(); dragDepth++; composer.classList.add('drop-hot'); });
    composer.addEventListener('dragover', (e) => { if (!A.images.hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
    composer.addEventListener('dragleave', (e) => {
      if (!A.images.hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) composer.classList.remove('drop-hot');
    });
    composer.addEventListener('drop', (e) => {
      if (!A.images.hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      composer.classList.remove('drop-hot');
      attachFiles(e.dataTransfer.files);
    });
    updateSend();

    const main = A.el('div', { class: 'pm-main' }, downBanner, localBanner,
      A.el('div', { class: 'transcript-wrap' }, qAboveBtn, scroll, jumpBtn), composer);
    const mediaNodes = A.pmMedia && typeof A.pmMedia.build === 'function' ? A.pmMedia.build() : [];
    root = A.el('div', { class: 'view pm-view', id: 'view-pm' }, main, mediaNodes);
    // The day dividers are worded again when midnight passes (see relabelDays).
    todayKey = P.dayKey(Date.now());
    setInterval(relabelDays, 30000);

    A.on('pm.status', P.status);
    A.on('ppm.status', P.status);
    A.on('pm.entry', P.entry);
    A.on('pm.partial', P.partial);
    A.on('pm.unread', P.unreadRefresh);
    A.on('pm.questions', P.questionsRefresh);
    A.on('pmPane.layout', updateQuestionsAbove);
    A.on('pm.pins', P.pinsRefresh);
    A.on('agents', P.agentsRefresh);
    A.on('secret.open', P.secretOpen);
    A.on('secret.close', P.secretClose);
    A.on('secretcopy.state', P.copyState);
    A.on('snapshot', () => { P.renderAll(); P.status(); P.voiceUI(); P.hint(); P.secretSync(); });
    A.on('voice.ui', P.voiceUI);
    A.on('voice.level', P.level);
    A.on('voice.transcript', P.heard);
    A.on('settings', () => { P.voiceUI(); P.hint(); });
    A.on('voice.status', P.voiceUI);
    P.renderAll(); P.status(); P.voiceUI(); P.hint(); P.secretSync();
    return root;
  };

  P.hint = () => {
    const h = document.getElementById('ptt-hint');
    if (h) h.textContent = `Hold ${(A.state.settings.voice || {}).pttKey || 'F8'} anywhere to talk`;
  };
  P.activate = () => { setTimeout(() => { if (input) input.focus(); scrollDown(false); }, 0); };
  P.focusInput = () => input && input.focus();
})(window.A);
