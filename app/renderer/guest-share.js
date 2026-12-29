'use strict';
// Anvil renderer: sharing a doc with a friend. The Share button in the doc toolbar (docview.js) opens A.guestShare.open(docId),
// a dialog with two tabs. Friends: the invites for the doc's tree (name, status, expiry, last visit, note counts, Revoke), a form
// to make one (its link is shown once, with Copy), and the Wrappit pages linked in the doc: the owner ticks the private ones to share
// each read-only (POST /api/guest/pages/share). Notes: the review tray, the pending notes a guest left on the tree: approve as a
// comment or a block, edit then approve, or reject. Opening the tray marks them seen. The server's counts of unseen notes (GET
// /api/guest/attention at start, and the guest.notes websocket message) put a count on the Share button and a dot on the doc's
// tab. Everything from the server is drawn with textContent, never as HTML. The routes are in server/guest.js.
(function (A) {
  const G = (A.guestShare = {});
  const DAYS = [1, 3, 7, 14, 30];   // the expiry choices, in days
  const DEFAULT_DAYS = 7;
  const NAME_MAX = 40;              // the longest friend name
  const NOTE_MAX = 1000;            // the longest text a note may have when the owner edits it
  const STATUS_WORDS = { active: 'Active', expired: 'Expired', revoked: 'Revoked' };
  // The limits an invite has, with the hard ceiling the server keeps to (guest.js). The owner may set each one from 0 up to its ceiling.
  const LIMITS = [
    { key: 'notesPerMin', label: 'Notes a minute', def: 6, max: 20 },
    { key: 'notesPerHour', label: 'Notes an hour', def: 30, max: 200 },
    { key: 'notesPerDay', label: 'Notes a day', def: 100, max: 500 },
    { key: 'dictatedPerDay', label: 'Dictated notes a day', def: 20, max: 100 },
    { key: 'maxPending', label: 'Notes waiting for review', def: 50, max: 100 },
    { key: 'chatPerHour', label: 'Chat messages an hour', def: 12, max: 60 },
    { key: 'chatPerDay', label: 'Chat messages a day', def: 30, max: 200 },
    { key: 'chatMaxChars', label: 'Longest chat message (characters)', def: 1000, max: 2000 },
    { key: 'chatCooldownSec', label: 'Seconds between chat messages', def: 5, min: 2, max: 120 },
  ];

  // What the server last said: the pending notes, the unseen ones, and the unseen count of each doc.
  let attention = { pending: 0, unseen: 0, docs: {} };
  const badges = new Set();  // the Share buttons that show a count: { btn, badge, docId, label }
  let dlg = null;            // the open dialog's hooks, or null

  // ---- counts: the Share button and the doc tabs ----------------------------------------------------
  // The doc and every doc below it: the tree an invite gives.
  const treeOf = (root) => [root, ...A.docs.descendantsOf(root)];
  // The unseen notes waiting for the owner on a doc's tree.
  G.unseenIn = (docId) => treeOf(docId).reduce((n, id) => n + (attention.docs[id] || 0), 0);
  // Shows the count on one Share button, and says it in its name for a screen reader.
  function paintBadge(b) {
    const n = G.unseenIn(b.docId);
    b.badge.textContent = n > 99 ? '99+' : String(n);
    b.badge.hidden = !n;
    b.btn.setAttribute('aria-label', n ? `${b.label}, ${n} new` : b.label);
  }
  // Puts an amber dot after the name of each doc tab whose tree has unseen notes, and takes it off the others.
  function paintTabs() {
    const bar = A.$('#tabbar');
    if (!bar) return;
    for (const tab of bar.querySelectorAll('.tab')) {
      const on = A.docs.exists(tab.dataset.id) && G.unseenIn(tab.dataset.id) > 0;
      const dot = tab.querySelector('.guest-tab-dot');
      const name = tab.querySelector('.tab-name');
      if (on && !dot && name) name.after(A.el('i', { class: 'guest-tab-dot', title: 'New notes from a guest', 'aria-hidden': 'true' }));
      else if (!on && dot) dot.remove();
    }
  }
  // Redraws every count. A button that has left the page is dropped.
  function paint() {
    for (const b of [...badges]) {
      if (b.btn.isConnected) paintBadge(b);
      else badges.delete(b);
    }
    paintTabs();
  }
  // Takes the server's counts (from the attention answer or a guest.notes message) and shows them.
  function setAttention(a) {
    attention = { pending: a.pending || 0, unseen: a.unseen || 0, docs: a.docs && typeof a.docs === 'object' ? a.docs : {} };
    paint();
    if (dlg) dlg.attention();
  }
  // Asks the server for the counts. A failure is quiet: the next guest.notes message or snapshot brings them.
  G.loadAttention = () => A.get('/api/guest/attention').then(setAttention, () => {});
  A.on('guest.notes', setAttention);
  A.on('snapshot', G.loadAttention);
  // The doc tabs come and go with the tab strip, so the dots are drawn again when it changes.
  const bar = A.$('#tabbar');
  if (bar) new MutationObserver(paintTabs).observe(bar, { childList: true });
  G.loadAttention();

  // Puts a count on a doc view's Share button (docview.js calls this once, for the button it makes). The count is the unseen notes
  // of the doc's tree. The button is in the page when a view is made, so its count is drawn at once.
  G.watch = (btn, docId) => {
    const badge = A.el('span', { class: 'guest-badge', 'aria-hidden': 'true', hidden: true });
    btn.append(badge);
    const b = { btn, badge, docId, label: btn.getAttribute('aria-label') || 'Share' };
    badges.add(b);
    paintBadge(b);
    return btn;
  };

  // ---- labels ----------------------------------------------------------------------------------------
  // How long an invite has left, or when it ended, in plain words.
  function expiryText(inv) {
    if (inv.status === 'revoked') return 'revoked ' + A.ago(inv.revoked);
    if (inv.status === 'expired') return 'expired ' + A.ago(inv.expires);
    const hours = Math.max(1, Math.round((Date.parse(inv.expires) - Date.now()) / 3600000));
    if (hours < 48) return `expires in ${hours} hour${hours === 1 ? '' : 's'}`;
    const days = Math.round(hours / 24);
    return `expires in ${days} days`;
  }
  // The last visit, or that the link has not been opened yet.
  const visitText = (inv) => (inv.lastUsed ? 'last opened ' + A.ago(inv.lastUsed) : 'not opened yet');
  // Where a note sits: the page it is on, and whether it is tied to words.
  const whereText = (n) => `On ${A.docs.titleOf(n.doc)}${n.quote ? '' : ', not tied to any words'}`;
  // A page can be shared by its checkbox only when it has a name Anvil knows and it is not shared yet.
  const canTick = (p) => !!p.name && !p.shared && p.kind !== 'owner';
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  // Today's date on this computer as YYYY-MM-DD: the server keeps a guest's day counts by its local day.
  const todayKey = () => {
    const d = new Date();
    return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
  };
  // The usage line: the totals, then today's counts against the day's limits.
  function usageText(inv) {
    const u = inv.usage || {};
    const t = u.today && u.today.date === todayKey() ? u.today : { notes: 0, dictated: 0 };
    const c = u.chat || {};
    const ct = c.today && c.today.date === todayKey() ? c.today : { messages: 0 };
    const lim = inv.limits || {};
    return `${u.notes || 0} notes and ${u.dictated || 0} dictated in all. Today ${t.notes || 0} of ${lim.notesPerDay ?? '?'} notes, ${t.dictated || 0} of ${lim.dictatedPerDay ?? '?'} dictated. Chat today ${ct.messages || 0} of ${lim.chatPerDay ?? '?'}.`;
  }

  // ---- the dialog --------------------------------------------------------------------------------------
  // Opens the dialog for a doc's tree. tab: 'notes' opens the review tray; anything else opens the friends.
  G.open = (docId, tab) => {
    if (dlg) dlg.close();
    const root = docId;
    const state = { tab: tab === 'notes' ? 'notes' : 'friends', invites: [], pages: [], ticked: new Set(), notes: [], activity: [], applying: false };
    let marking = false;   // the seen marks are being sent (see markSeen)

    // The two tabs, and the panels under them.
    const friendsBtn = A.el('button', { class: 'toggle-btn tiny', type: 'button', dataset: { testid: 'guest-tab-friends' } }, 'Friends');
    const notesCount = A.el('span', { class: 'guest-count', hidden: true });
    const notesBtn = A.el('button', { class: 'toggle-btn tiny', type: 'button', dataset: { testid: 'guest-tab-notes' } }, 'Notes ', notesCount);
    const tabs = A.el('div', { class: 'guest-tabs', role: 'group', 'aria-label': 'Friends or notes' }, friendsBtn, notesBtn);
    friendsBtn.addEventListener('click', () => showTab('friends'));
    notesBtn.addEventListener('click', () => showTab('notes'));

    // ---- friends: the invites ----
    const invList = A.el('div', { class: 'guest-list', dataset: { testid: 'guest-invites' } });
    const rows = new Map();    // invite id -> its row (see paintInvites)
    const invEmpty = A.el('p', { class: 'guest-empty', hidden: true }, 'No friend has a link to this doc yet.');
    const nameIn = A.el('input', { class: 'input', type: 'text', maxlength: String(NAME_MAX), placeholder: 'Their name', autocomplete: 'off', 'aria-label': 'Name of the friend', dataset: { testid: 'guest-name' } });
    const daysSel = A.el('select', { class: 'input', 'aria-label': 'How long the link works', dataset: { testid: 'guest-days' } },
      DAYS.map((d) => A.el('option', { value: String(d), selected: d === DEFAULT_DAYS }, d === 1 ? '1 day' : `${d} days`)));
    const createErr = A.el('div', { class: 'form-error hidden', role: 'alert' });
    const createBtn = A.el('button', { class: 'btn primary small', type: 'submit', dataset: { testid: 'guest-create' } }, 'Create link');
    const createForm = A.el('form', { class: 'guest-create', novalidate: true },
      A.field('Friend', nameIn),
      A.field('The link works for', daysSel),
      createErr,
      A.el('div', { class: 'modal-actions' }, createBtn));
    // The new link, shown once. It is cleared when the dialog closes, so it is not kept on the page.
    const linkIn = A.el('input', { class: 'input guest-link-input', type: 'text', readonly: true, 'aria-label': 'The link to send', dataset: { testid: 'guest-link' } });
    const linkWho = A.el('p', { class: 'guest-hint' });
    const copyBtn = A.el('button', { class: 'btn small', type: 'button', dataset: { testid: 'guest-copy' } }, 'Copy');
    const linkBox = A.el('div', { class: 'guest-link-box', hidden: true, dataset: { testid: 'guest-link-box' } },
      A.el('p', { class: 'guest-warn' }, 'Shown once. Treat this link like a password: anyone who has it can read this doc until it expires or you revoke it. Send it privately.'),
      linkWho,
      A.el('div', { class: 'guest-link-row' }, linkIn, copyBtn));

    // ---- friends: the Wrappit pages ----
    const pageList = A.el('div', { class: 'guest-list', dataset: { testid: 'guest-pages' } });
    const pageEmpty = A.el('p', { class: 'guest-empty', hidden: true }, 'No Wrappit pages are linked in this doc.');
    const pageMsg = A.el('p', { class: 'guest-result', role: 'status', 'aria-live': 'polite' });
    const applyBtn = A.el('button', { class: 'btn primary small', type: 'button', disabled: true, dataset: { testid: 'guest-pages-apply' } }, 'Apply');

    const friendsPanel = A.el('section', { class: 'guest-panel', dataset: { panel: 'friends' } },
      A.el('p', { class: 'guest-intro' }, 'A friend gets a read-only copy of this doc and its sub-pages, and can leave sticky notes for you. They see nothing else, and you review every note before it goes into the doc.'),
      invList, invEmpty,
      A.el('h3', { class: 'guest-head' }, 'Invite a friend'),
      createForm, linkBox,
      // Only where the wrappit command is installed.
      ...(A.extras.wrappit ? [
        A.el('h3', { class: 'guest-head' }, 'Wrappit pages in this doc'),
        A.el('p', { class: 'guest-hint' }, 'A Wrappit page opens straight from Wrappit. Anvil does not pass it on, and the guest gets no Wrappit login. Tick a private page to make a read-only link to it. Only the ticked ones are shared.'),
        pageList, pageEmpty,
        A.el('div', { class: 'guest-apply' }, applyBtn, pageMsg),
      ] : []));

    // ---- notes: the review tray ----
    const trayList = A.el('div', { class: 'guest-list', dataset: { testid: 'guest-tray' } });
    const trayEmpty = A.el('p', { class: 'guest-empty', hidden: true }, 'No notes from your friends are waiting.');
    const cards = new Map();   // note id -> its card on the tray (see paintTray)
    // The activity: what guests asked the helper, what it said, and the notes it suggested. Above the notes; hidden when empty.
    const activityHead = A.el('h3', { class: 'guest-head', hidden: true }, 'Activity');
    const activityList = A.el('div', { class: 'guest-list', hidden: true, dataset: { testid: 'guest-activity' } });
    const notesPanel = A.el('section', { class: 'guest-panel', hidden: true, dataset: { panel: 'notes' } },
      A.el('p', { class: 'guest-intro' }, 'Notes your friends left on this doc and its sub-pages. Approve one to put it into the doc as a comment or a paragraph (edit it first if you like), or reject it. A rejected note disappears for the guest.'),
      activityHead, activityList,
      A.el('h3', { class: 'guest-head' }, 'Notes to review'),
      trayList, trayEmpty);

    // Shows one tab: its button is pressed and its panel is on screen. The notes tab reads the tray (and marks the notes seen).
    function showTab(name) {
      state.tab = name;
      friendsBtn.setAttribute('aria-pressed', name === 'friends' ? 'true' : 'false');
      notesBtn.setAttribute('aria-pressed', name === 'notes' ? 'true' : 'false');
      friendsPanel.hidden = name !== 'friends';
      notesPanel.hidden = name !== 'notes';
      if (name === 'notes') loadTray(true);
    }

    // ---- friends: drawing and changing ----------------------------------------------------------------
    // Asks for the invites of the tree and draws them.
    async function loadInvites() {
      try {
        const r = await A.get(`/api/guest/invites?doc=${A.enc(root)}`);
        state.invites = r.invites || [];
        paintInvites();
      } catch (err) {
        A.toast('error', "Couldn't load the friends: " + err.message);
      }
      return state.invites;
    }
    // Draws the invites. A row is made once and kept, so an edit the owner is typing in its limits is not drawn again when the counts
    // change; only its usage and meta lines are updated in place. A row is made again when its name, status, pause or limits change.
    function paintInvites() {
      const here = new Set(state.invites.map((i) => i.id));
      for (const id of [...rows.keys()]) if (!here.has(id)) rows.delete(id);
      invList.replaceChildren(...state.invites.map((inv) => {
        const sig = JSON.stringify([inv.name, inv.status, !!inv.paused, inv.limits || null]);
        const old = rows.get(inv.id);
        let r = old;
        if (!old || old.sig !== sig) {
          r = makeRow(inv, old ? old.details.open : false);
          r.sig = sig;
          rows.set(inv.id, r);
        }
        r.meta.textContent = [expiryText(inv), visitText(inv), noteCounts(inv)].join(' · ');
        if (r.usage) r.usage.textContent = usageText(inv);
        return r.node;
      }));
      invEmpty.hidden = state.invites.length > 0;
    }
    // Puts one invite's new answer from the server in the list.
    function replaceInvite(inv) {
      state.invites = state.invites.map((x) => (x.id === inv.id ? inv : x));
      paintInvites();
    }
    // The note counts of an invite, in words.
    function noteCounts(inv) {
      const notes = inv.notes || {};
      return notes.total ? `${plural(notes.pending || 0, 'note')} waiting, ${notes.total} in all` : 'no notes yet';
    }
    // One invite's row. A live invite also has its usage line, the Pause guest switch, the Limits expander and Revoke. The
    // switch saves at once; Save in the limits saves the five numbers. A row keeps the handles the paint needs (see paintInvites).
    function makeRow(inv, wasOpen) {
      const live = inv.status === 'active';
      const err = A.el('p', { class: 'form-error hidden', role: 'alert' });
      const fail = (text) => { err.textContent = text; err.classList.remove('hidden'); };
      const meta = A.el('div', { class: 'guest-row-meta' });
      const kids = [
        A.el('div', { class: 'guest-row-main' },
          A.el('span', { class: 'guest-name', text: inv.name }),
          A.el('span', { class: 'guest-chip s-' + inv.status, text: STATUS_WORDS[inv.status] || inv.status }),
          live && inv.paused ? A.el('span', { class: 'guest-chip s-paused', text: 'Paused', dataset: { testid: 'guest-paused' } }) : null),
        meta,
      ];
      let usage = null;
      let details = null;
      if (live) {
        usage = A.el('p', { class: 'guest-usage', dataset: { testid: 'guest-usage' } });
        kids.push(usage);
        // Pause guest: the switch saves at once.
        const sw = A.el('input', { type: 'checkbox', role: 'switch', dataset: { testid: 'guest-pause' } });
        sw.checked = !!inv.paused;
        sw.addEventListener('change', async () => {
          const want = sw.checked;
          sw.disabled = true;
          try {
            const r = await A.post(`/api/guest/invites/${A.enc(inv.id)}/update`, { paused: want });
            A.toast('info', want ? `${inv.name} is paused` : `${inv.name} can read again`);
            replaceInvite(r.invite);
          } catch (e) {
            sw.checked = !want;
            fail(`Couldn't change that: ${e.message}`);
          } finally {
            sw.disabled = false;
          }
        });
        kids.push(A.el('label', { class: 'guest-switch' }, sw, A.el('span', { text: 'Pause guest' })));
        // Chat: the guest may talk to the helper (limits.chatEnabled). Saves at once, like the pause switch.
        const chat = A.el('input', { type: 'checkbox', role: 'switch', dataset: { testid: 'guest-chat-switch' } });
        chat.checked = !!(inv.limits || {}).chatEnabled;
        chat.addEventListener('change', async () => {
          const want = chat.checked;
          chat.disabled = true;
          try {
            const r = await A.post(`/api/guest/invites/${A.enc(inv.id)}/update`, { limits: { chatEnabled: want } });
            A.toast('info', want ? `${inv.name} can chat now` : `${inv.name} can no longer chat`);
            replaceInvite(r.invite);
          } catch (e) {
            chat.checked = !want;
            fail(`Couldn't change that: ${e.message}`);
          } finally {
            chat.disabled = false;
          }
        });
        kids.push(A.el('label', { class: 'guest-switch' }, chat, A.el('span', { text: 'Chat' })));
        // Limits: five numbers, each with its ceiling. Save sends them all; the server keeps to the ceilings too.
        const fields = LIMITS.map((f) => {
          const input = A.el('input', { class: 'input guest-limit-in', type: 'number', min: '0', max: String(f.max), step: '1', 'aria-label': f.label, dataset: { testid: 'guest-limit', key: f.key } });
          input.value = String((inv.limits || {})[f.key] ?? f.def);
          return { f, input, field: A.field(f.label, input, f.min !== undefined ? `From ${f.min} to ${f.max}` : `Ceiling ${f.max}`) };
        });
        const save = A.el('button', { class: 'btn small', type: 'button', dataset: { testid: 'guest-limits-save' } }, 'Save limits');
        save.addEventListener('click', async () => {
          const limits = {};
          for (const { f, input } of fields) {
            const v = Number(input.value);
            const lo = f.min ?? 0;
            if (input.value.trim() === '' || !Number.isInteger(v) || v < lo || v > f.max) {
              fail(`${f.label}: use a whole number from ${lo} to ${f.max}.`);
              return;
            }
            limits[f.key] = v;
          }
          err.classList.add('hidden');
          save.disabled = true;
          try {
            const r = await A.post(`/api/guest/invites/${A.enc(inv.id)}/update`, { limits });
            A.toast('info', `Limits saved for ${inv.name}`);
            replaceInvite(r.invite);
          } catch (e) {
            fail(`Couldn't save the limits: ${e.message}`);
          } finally {
            save.disabled = false;
          }
        });
        details = A.el('details', { class: 'guest-limits', dataset: { testid: 'guest-limits' } },
          A.el('summary', { text: 'Limits' }),
          A.el('div', { class: 'guest-limit-grid' }, fields.map((x) => x.field)),
          A.el('div', { class: 'modal-actions' }, save));
        details.open = !!wasOpen;
        kids.push(details);
      }
      const revoke = A.el('button', { class: 'btn small quiet', type: 'button', dataset: { testid: 'guest-revoke' } }, 'Revoke');
      revoke.addEventListener('click', () => revokeInvite(inv));
      if (live) kids.push(revoke);
      kids.push(err);
      const node = A.el('div', { class: 'guest-row', dataset: { testid: 'guest-invite', id: inv.id, status: inv.status, paused: inv.paused ? 'true' : 'false' } }, kids);
      return { node, meta, usage, details, err };
    }
    async function revokeInvite(inv) {
      const ok = await A.confirm('Revoke this link?', `${inv.name} loses access right away. Their notes stay here until you act on them.`, 'Revoke');
      if (!ok) return;
      try {
        await A.post(`/api/guest/invites/${A.enc(inv.id)}/revoke`);
        A.toast('info', `${inv.name}'s link is revoked`);
        await loadInvites();
      } catch (err) {
        A.toast('error', "Couldn't revoke it: " + err.message);
      }
    }
    createForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = nameIn.value.trim();
      createErr.classList.add('hidden');
      if (!name) {
        createErr.textContent = 'Give the friend a name, so you know who the notes are from.';
        createErr.classList.remove('hidden');
        return;
      }
      createBtn.disabled = true;
      try {
        const r = await A.post('/api/guest/invites', { doc: root, name, days: Number(daysSel.value) });
        linkIn.value = r.link;
        linkWho.textContent = `For ${r.invite.name}. It works until ${new Date(r.invite.expires).toLocaleString()}.`;
        linkBox.hidden = false;
        nameIn.value = '';
        await loadInvites();
      } catch (err) {
        createErr.textContent = err.message;
        createErr.classList.remove('hidden');
      } finally {
        createBtn.disabled = false;
      }
    });
    copyBtn.addEventListener('click', async () => {
      linkIn.select();
      try {
        await navigator.clipboard.writeText(linkIn.value);
        A.toast('info', 'Link copied');
      } catch {
        A.toast('info', 'Select the link and copy it');
      }
    });

    // ---- friends: the Wrappit pages ----------------------------------------------------------------------
    // Asks for the Wrappit pages linked in the tree and draws them. A ticked page that is gone or shared is unticked.
    async function loadPages() {
      if (!A.extras.wrappit) return;
      try {
        const r = await A.get(`/api/guest/pages?doc=${A.enc(root)}`);
        state.pages = r.pages || [];
        for (const name of [...state.ticked]) {
          if (!state.pages.some((p) => p.name === name && canTick(p))) state.ticked.delete(name);
        }
        pageList.replaceChildren(...state.pages.map(pageRow));
        pageEmpty.hidden = state.pages.length > 0;
        paintApply();
      } catch (err) {
        A.toast('error', "Couldn't load the Wrappit pages: " + err.message);
      }
    }
    // One page: its name, what it is now, and the tick (or the warning and the link, when it is not Anvil's to share).
    function pageRow(p) {
      const row = A.el('div', { class: 'guest-row', dataset: { testid: 'guest-page', name: p.name || '' } });
      let chip = 'Private';
      if (p.kind === 'owner') chip = 'Owner link';
      else if (p.shared) chip = 'Shared';
      else if (p.viewersWrite) chip = 'Viewers can save';
      else if (p.state === 'link') chip = 'Link';
      row.append(A.el('div', { class: 'guest-row-main' },
        A.el('span', { class: 'guest-name', text: p.name || 'Wrappit link' }),
        A.el('span', { class: 'guest-chip', text: chip })));
      if (p.kind === 'owner') {
        row.append(A.el('p', { class: 'guest-hint', text: 'This is your own Wrappit link. Guests never get it; in the doc they see "' + A.ownerCap() + " hasn't shared this page yet\"." }));
      } else if (p.shared) {
        row.append(A.el('p', { class: 'guest-hint', text: 'Shared read-only. A guest opens it straight from Wrappit.' }));
        if (p.url) row.append(A.el('span', { class: 'guest-url', text: p.url }));
      } else if (canTick(p)) {
        if (p.viewersWrite) {
          row.append(A.el('p', { class: 'guest-warn', text: "Viewers can save data on this page. Guests won't see it until you make it read-only." }));
        }
        const tick = A.el('input', { type: 'checkbox', dataset: { testid: 'guest-page-tick' } });
        tick.checked = state.ticked.has(p.name);
        tick.addEventListener('change', () => {
          if (tick.checked) state.ticked.add(p.name);
          else state.ticked.delete(p.name);
          paintApply();
        });
        row.append(A.el('label', { class: 'guest-tick' }, tick,
          A.el('span', { text: p.viewersWrite ? 'make read-only and share' : 'share with link (read-only)' })));
      } else {
        row.append(A.el('p', { class: 'guest-hint', text: "Anvil can't tell which page this is, so it can't share it from here." }));
      }
      return row;
    }
    // Apply is off until a page is ticked, and while the ticks are being sent.
    function paintApply() {
      applyBtn.disabled = state.applying || state.ticked.size === 0;
    }
    // Shares each ticked page, one after the other, read-only. The result says which went through and which did not.
    async function applyPages() {
      const names = [...state.ticked];
      if (!names.length) return;
      state.applying = true;
      paintApply();
      const done = [];
      const failed = [];
      for (const name of names) {
        try {
          await A.post('/api/guest/pages/share', { name, doc: root, confirm: true });
          done.push(name);
        } catch (err) {
          failed.push(`${name} (${err.message})`);
        }
      }
      state.ticked.clear();
      state.applying = false;
      const parts = [];
      if (done.length) parts.push(`Shared ${plural(done.length, 'page')} read-only: ${done.join(', ')}.`);
      if (failed.length) parts.push(`Not shared: ${failed.join('; ')}.`);
      pageMsg.textContent = parts.join(' ');
      await loadPages();
    }
    applyBtn.addEventListener('click', applyPages);

    // ---- notes: the tray ----------------------------------------------------------------------------------
    // Asks for the pending notes of the tree and draws them. The notes shown are the ones of this tree's pages, or of its invites
    // (a note whose page was deleted still belongs to its invite). markNow: the notes the owner sees now are marked seen.
    async function loadTray(markNow) {
      loadActivity();
      try {
        const invites = await loadInvites();
        const mine = new Set(invites.map((i) => i.id));
        const r = await A.get(`/api/guest/notes?doc=${A.enc(root)}&status=pending`);
        state.notes = (r.notes || []).filter((n) => A.docs.isUnder(n.doc, root) || mine.has(n.invite));
        paintTray();
        const unseen = state.notes.filter((n) => !n.seen);
        if (markNow && unseen.length) await markSeen(unseen);
      } catch (err) {
        A.toast('error', "Couldn't load the notes: " + err.message);
      }
    }
    // Tells the server the owner has seen these notes, once for the root and once for each page they are on. The counts come back.
    // While this runs, the counts do not read the tray again (the marking would come back to here).
    async function markSeen(notes) {
      const docs = [...new Set([root, ...notes.map((n) => n.doc)])];
      marking = true;
      for (const doc of docs) {
        try {
          setAttention(await A.post('/api/guest/notes/seen', { doc }));
        } catch {
          /* the next look tries again */
        }
      }
      marking = false;
    }
    // Asks for the activity of the tree (what guests asked the helper, and the notes it suggested) and draws it. The newest 20 show.
    // A failure hides the section: it is a summary, and the notes still load.
    async function loadActivity() {
      try {
        const r = await A.get(`/api/guest/activity?doc=${A.enc(root)}`);
        state.activity = (r.activity || []).slice().sort((a, b) => String(b.ts).localeCompare(String(a.ts))).slice(0, 20);
      } catch {
        state.activity = [];
      }
      paintActivity();
    }
    function paintActivity() {
      const list = state.activity || [];
      activityList.replaceChildren(...list.map(activityItem));
      activityHead.hidden = !list.length;
      activityList.hidden = !list.length;
    }
    // One activity record: "<Guest> asked", "Helper replied", and how many notes it suggested.
    function activityItem(a) {
      const ids = Array.isArray(a.noteIds) ? a.noteIds.length : 0;
      return A.el('div', { class: 'guest-row guest-act', dataset: { testid: 'guest-activity-item', id: a.id || '' } },
        a.asked ? A.el('p', { class: 'guest-act-line' }, A.el('strong', { text: `${a.guest || 'Guest'} asked: ` }), A.el('span', { text: a.asked })) : null,
        A.el('p', { class: 'guest-act-line' }, A.el('strong', { text: 'Helper replied: ' }), A.el('span', { text: a.reply || '(no reply)' })),
        A.el('div', { class: 'guest-row-meta', text: [A.ago(a.ts), ids ? `suggested ${plural(ids, 'note')}` : ''].filter(Boolean).join(' · ') }));
    }

    // Draws the tray: the count on its tab, and the cards (or the line that says there are none). A card is made once and kept while
    // its note is on the tray, so a text the owner is editing is not drawn again when the counts change.
    function paintTray() {
      const here = new Set(state.notes.map((n) => n.id));
      for (const id of [...cards.keys()]) if (!here.has(id)) cards.delete(id);
      trayList.replaceChildren(...state.notes.map((n) => {
        if (!cards.has(n.id)) cards.set(n.id, noteCard(n));
        return cards.get(n.id);
      }));
      trayEmpty.hidden = state.notes.length > 0;
      notesCount.textContent = state.notes.length ? String(state.notes.length) : '';
      notesCount.hidden = !state.notes.length;
    }
    // Takes a note off the tray once it is decided here.
    function dropNote(id) {
      state.notes = state.notes.filter((n) => n.id !== id);
      paintTray();
    }
    // One note, on a sticky note: the guest's name, when and how it was written, the words it is about, its text, and the actions.
    // Edit then approve opens the text for changes; the approve buttons then send the edited text.
    function noteCard(n) {
      let editing = false;
      const err = A.el('p', { class: 'form-error hidden', role: 'alert' });
      const edit = A.el('textarea', { class: 'input guest-edit', rows: '3', maxlength: String(NOTE_MAX), hidden: true, 'aria-label': 'Edit the note before it goes into the doc', dataset: { testid: 'guest-edit' } });
      edit.value = n.text;
      const asComment = A.el('button', { class: 'btn small', type: 'button', dataset: { testid: 'guest-approve-comment' } }, 'Approve as comment');
      const asBlock = A.el('button', { class: 'btn small', type: 'button', dataset: { testid: 'guest-approve-block' } }, 'Approve as block');
      const editBtn = A.el('button', { class: 'btn small quiet', type: 'button', dataset: { testid: 'guest-edit-toggle' } }, 'Edit then approve');
      const reject = A.el('button', { class: 'btn small quiet', type: 'button', dataset: { testid: 'guest-reject' } }, 'Reject');
      const buttons = [asComment, asBlock, editBtn, reject];
      const busy = (on) => { for (const b of buttons) b.disabled = on; };
      const fail = (text) => { err.textContent = text; err.classList.remove('hidden'); busy(false); };

      editBtn.addEventListener('click', () => {
        editing = !editing;
        edit.hidden = !editing;
        editBtn.textContent = editing ? 'Cancel edit' : 'Edit then approve';
        if (editing) edit.focus();
      });
      // Approves as a comment or a block. With an edit open, the edited text is what goes in.
      async function approve(as) {
        const text = editing ? edit.value.trim() : undefined;
        if (editing && !text) {
          fail('The note needs some text. Cancel the edit to approve it as it was.');
          return;
        }
        err.classList.add('hidden');
        busy(true);
        try {
          await A.post(`/api/guest/notes/${A.enc(n.id)}/approve`, text === undefined ? { as } : { as, text });
          dropNote(n.id);
          A.toast('info', as === 'block' ? 'Added to the doc as a paragraph' : 'Added to the doc as a comment');
        } catch (e) {
          fail(`Couldn't approve it: ${e.message}`);
        }
      }
      asComment.addEventListener('click', () => approve('comment'));
      asBlock.addEventListener('click', () => approve('block'));
      reject.addEventListener('click', async () => {
        err.classList.add('hidden');
        busy(true);
        try {
          await A.post(`/api/guest/notes/${A.enc(n.id)}/reject`);
          dropNote(n.id);
          A.toast('info', 'Note rejected');
        } catch (e) {
          fail(`Couldn't reject it: ${e.message}`);
        }
      });

      return A.el('article', { class: 'guest-note', dataset: { testid: 'guest-note', id: n.id, doc: n.doc, via: n.via || '' } },
        A.el('div', { class: 'guest-note-head' },
          A.el('span', { class: 'guest-name-chip', text: n.guest || 'Guest' }),
          n.seen ? null : A.el('span', { class: 'guest-new', text: 'New' }),
          n.via === 'pm' ? A.el('span', { class: 'guest-tag', text: 'suggested by the assistant', dataset: { testid: 'guest-via-pm' } }) : null,
          n.dictated ? A.el('span', { class: 'guest-tag', text: 'dictated' }) : null,
          A.el('span', { class: 'guest-time', text: A.ago(n.ts) })),
        A.el('p', { class: 'guest-where', text: whereText(n) }),
        n.quote ? A.el('blockquote', { class: 'guest-quote', text: n.quote }) : null,
        A.el('p', { class: 'guest-text', text: n.text }),
        edit,
        A.el('div', { class: 'guest-actions' }, asComment, asBlock, editBtn, reject),
        err);
    }

    // ---- the dialog itself ---------------------------------------------------------------------------------
    const body = A.el('div', { class: 'modal-body guest-body' }, tabs, friendsPanel, notesPanel);
    const m = A.modal({
      title: `Share "${A.docs.titleOf(root)}"`,
      body,
      wide: true,
      onClose: () => {
        linkIn.value = '';
        dlg = null;
      },
    });
    dlg = {
      close: () => m.close(),
      // A new count from the server: the tray is read again (marked seen when it is the tab on screen).
      attention: () => { if (!marking) loadTray(state.tab === 'notes'); },
    };
    showTab(state.tab);
    loadInvites();
    loadPages();
  };
})(window.A);
