'use strict';
// Anvil renderer: startup and the control socket. Keeps A.state in step with the backend (snapshot on
// connect, then live messages), shows the "server isn't running" screen when it cannot connect, and
// alerts the owner directly when no PM takes an agent request. A focus message brings an agent's tab or a
// shared doc's tab to the front (the PM's show_agent and doc_open). Also keeps --topbar-h on the
// page in step with the top bar's height, so the drawer and the usage panel start below it.
(function (A) {
  let control = null;
  let downTimer = null;
  let wasDown = false;
  let lastMsgAt = Date.now();
  let snapTimer = null;   // gives the snapshot a short time to arrive after the socket opens
  let probeTimer = null;  // checks the reply to a ping sent when the page comes back
  let lastPingAt = 0;     // when we last sent our own ping (0: none sent on this socket yet)
  // Link timings in ms: ping every 10 s, a ping with no pong within 15 s means the link is dead, the snapshot must come within 10 s.
  const PING_EVERY = 10000, PONG_WAIT = 15000, SNAPSHOT_WAIT = 10000;

  // ---- backend-down screen -----------------------------------------------------------------------
  // The browser client says the same things in plain words. It cannot run commands on the home PC, so it
  // shows no command at all.
  async function diagnoseWeb() {
    const title = A.$('#down-title'), text = A.$('#down-text'), cmd = A.$('#down-cmd');
    cmd.textContent = '';
    if (!A.token) {
      title.textContent = 'This page is missing its access key';
      text.textContent = 'Reload the page. If it says this again, open Anvil again from the link you normally use.';
      return;
    }
    try {
      await A.get('/api/health');
    } catch {
      title.textContent = "The Anvil server on the home PC isn't answering";
      text.textContent = 'Check that the home PC is switched on and Anvil is running on it. This page keeps trying and reconnects by itself.';
      return;
    }
    try {
      await A.get('/api/settings');
      title.textContent = 'Connecting to the Anvil server...';
      text.textContent = 'The server is up; waiting for the live connection.';
    } catch (err) {
      if (err.status === 401) {
        title.textContent = 'This page\'s access key has expired';
        text.textContent = 'Reload the page to get a new one.';
      } else {
        title.textContent = 'The Anvil server on the home PC is not answering properly';
        text.textContent = 'It is running but returned an error: ' + err.message;
      }
    }
  }

  async function diagnose() {
    if (window.anvil.web) return diagnoseWeb();
    const title = A.$('#down-title'), text = A.$('#down-text'), cmd = A.$('#down-cmd');
    if (!A.token) {
      title.textContent = 'Anvil cannot read its access token';
      text.textContent = `The app needs the token file ${window.anvil.tokenFile || '/etc/anvil/client-token'}. Run the installer again, then reopen Anvil:`;
      cmd.textContent = 'sudo ./scripts/install.sh (from the Anvil folder)';
      return;
    }
    try {
      await A.get('/api/health');
    } catch {
      title.textContent = "Anvil server isn't running";
      text.textContent = 'Start it with:';
      cmd.textContent = 'sudo systemctl start anvil';
      return;
    }
    try {
      await A.get('/api/settings');
      title.textContent = 'Connecting to the Anvil server...';
      text.textContent = 'The server is up; waiting for the live connection.';
      cmd.textContent = 'sudo journalctl -u anvil -n 30';
    } catch (err) {
      if (err.status === 401) {
        title.textContent = 'The Anvil server rejected the access token';
        text.textContent = `The token in ${window.anvil.tokenFile || '/etc/anvil/client-token'} does not match the server's. Restart the server so the files match, then reopen Anvil:`;
        cmd.textContent = 'sudo systemctl restart anvil';
      } else {
        title.textContent = 'The Anvil server is not answering properly';
        text.textContent = 'It is running but returned an error: ' + err.message;
        cmd.textContent = 'sudo journalctl -u anvil -n 30';
      }
    }
  }
  function showDown() {
    wasDown = true;
    A.$('#down-retry').textContent = 'Retrying every 3 seconds...';
    A.$('#down').classList.remove('hidden');
    diagnose();
  }
  function hideDown() {
    A.$('#down').classList.add('hidden');
    if (wasDown) { wasDown = false; A.toast('info', 'Reconnected to the Anvil server.', 2500); }
  }

  // ---- state updates -------------------------------------------------------------------------------
  function upsertAgent(agent) {
    const list = A.state.agents;
    const i = list.findIndex((a) => a.id === agent.id);
    const prev = i >= 0 ? list[i] : null;
    if (i >= 0) list[i] = agent; else list.push(agent);
    return prev;
  }

  // The full agent (its task and last message are not cut, see snapshotCopy in server/agents.js), fetched when the snapshot's
  // copy is clipped. It replaces the clipped copy in the list, unless an agent.update has already put a newer one there.
  A.fullAgent = async (id) => {
    const full = await A.get(`/api/agents/${A.enc(id)}`);
    const i = A.state.agents.findIndex((a) => a.id === id);
    if (i >= 0 && A.state.agents[i].clipped) {
      A.state.agents[i] = full;
      A.emit('agents');
    }
    return full;
  };

  // Keep the last alert across metadata updates while the agent waits. Leaving attention ends the run.
  const lastManual = new WeakMap();

  function notifyAttention(agent) {
    A.toast('warn', `${agent.name} needs you${agent.attention ? ': ' + agent.attention : ''}`, 9000);
    if (!document.hasFocus()) {
      try {
        const n = new Notification(`${agent.name} needs you`, { body: agent.attention || 'It is waiting for permission.' });
        n.onclick = () => { window.focus(); A.tabs.open(agent.id); };
      } catch { /* notifications are optional */ }
    }
  }

  // Brings a shared doc's tab to the front, on the page the server named (a doc id), or on Main when there is none. The tab is
  // kept to one per doc: the tabs message that comes with the focus may have opened it already, and openDoc shows the tab it has.
  function focusDoc(docId, page) {
    if (!A.docs.exists(docId)) return;
    const root = A.docs.topOf(docId);
    A.tabs.openDoc(root, true, page);
    // Main when no sub-page is given: openDoc keeps a page the tab already shows, so this sets it back to Main.
    A.tabs.setPage(root, page || root);
    A.tabs.activate(root);
  }

  function onMessage(raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    lastMsgAt = Date.now();
    const S = A.state;
    switch (m.type) {
      case 'snapshot':
        // The rows already loaded (older ones from "Show earlier messages") stay when they still join the newest rows sent;
        // A.pm.joinRows (pm.js) says how many were kept, and the "more" flag follows the first row on show.
        const joined = A.pm.joinRows(S.transcript, m.transcript || []);
        Object.assign(S, {
          projects: m.projects || [], agents: m.agents || [], carrierQueue: m.carrierQueue || [], pm: m.pm || S.pm, transcript: joined.rows,
          transcriptMore: joined.head > 0 ? !!S.transcriptMore : !!m.transcriptMore,
          settings: m.settings || S.settings, voice: m.voice || S.voice, usage: m.usage || null, unread: m.unread || S.unread,
          questions: m.questions || S.questions || { items: [], count: 0 },
          pins: m.pins || S.pins, docs: m.docs || S.docs, secretBoxes: m.secretBoxes || [], secretCopies: m.secretCopies || {}, connected: true,
        });
        A.setExtras(m.extras);
        A.addPmModels(m.pmModels);
        // The server's copy of the open tabs (null: never saved). Each device reads it, see the tab saving in tabs.js.
        if ('tabs' in m) S.tabs = m.tabs;
        // A new connection says which build the server runs; a page that was loaded before an update shows the banner (build-watch.js).
        A.buildWatch.seen(m.build);
        clearTimeout(snapTimer);
        hideDown();
        A.emit('snapshot');
        break;
      case 'projects': S.projects = m.projects || []; A.emit('projects'); break;
      // Shared docs: the list changes after any write to a doc, and a doc's changes go to its open view (docs.js).
      case 'doc.list': S.docs = m.docs || []; A.emit('docs'); break;
      case 'doc.update': A.emit('doc.update', m); break;
      case 'agent.update': {
        const prev = upsertAgent(m.agent);
        A.emit('agent.update', m.agent);
        A.emit('agents');
        if (m.agent.status === 'attention') {
          const last = lastManual.get(prev);
          const prompt = m.agent.attentionId ?? m.agent.attention ?? '';
          // Older servers omit pmNotified. Keep their original status transition behavior.
          const manual = m.agent.pmNotified === false || (m.agent.pmNotified == null && prev?.status !== 'attention');
          if (manual && prompt !== last) notifyAttention(m.agent);
          lastManual.set(m.agent, manual ? prompt : last);
        } else if (m.agent.status === 'error' && prev && prev.status !== 'error') A.toast('error', `${m.agent.name} failed${m.agent.lastMessage ? ': ' + A.firstLine(m.agent.lastMessage) : ''}`);
        break;
      }
      case 'agent.removed':
        S.agents = S.agents.filter((a) => a.id !== m.id);
        A.emit('agent.removed', { id: m.id });
        A.emit('agents');
        break;
      case 'agents.queue':
        S.carrierQueue = Array.isArray(m.queue) ? m.queue : [];
        A.emit('agents.queue');
        break;
      case 'usage': S.usage = m.usage; A.emit('usage'); break;
      case 'pm.status': S.pm = m.status; A.emit('pm.status'); break;
      case 'pm.entry':
        // A project PM's row (Harbor Demo pilot) is kept apart from the main PM's transcript (ppm.js); its chat draws it.
        if (m.entry.pm) { if (A.ppm.addRow(m.entry)) A.emit('pm.entry', m.entry); break; }
        if (!S.transcript.find((e) => e.id === m.entry.id)) {
          S.transcript.push(m.entry);
          // Over 600 rows the oldest go; they can be asked for again ("Show earlier messages").
          if (S.transcript.length > 600) { S.transcript.splice(0, S.transcript.length - 600); S.transcriptMore = true; }
          // A new key card (secret_copy): its grant is new and not in the snapshot yet, so it starts ready.
          const sc = m.entry.secretCopy;
          if (sc && sc.id) S.secretCopies = { [sc.id]: { copies: 0, expired: false }, ...(S.secretCopies || {}) };
          A.emit('pm.entry', m.entry);
        }
        break;
      // A signed-in CLI listed its models (server/carrier-models.js).
      case 'pm.models': A.addPmModels(m.models); break;
      case 'pm.partial': A.emit('pm.partial', m); break;
      // A project PM's state (asleep, waking, idle, thinking): its tab, its drawer chip and its chat's header (ppm.js).
      case 'ppm.status': A.ppm.setStatus(m.status); break;
      case 'pm.unread': S.unread = m.unread || S.unread; A.emit('pm.unread'); break;
      case 'pm.questions': S.questions = m.questions || { items: [], count: 0 }; A.emit('pm.questions'); break;
      // Guest notes: the counts of unseen notes (guest-share.js draws them on the Share buttons and the doc tabs).
      case 'guest.notes': A.emit('guest.notes', m); break;
      case 'pm.pins': S.pins = m.pins || S.pins; A.emit('pm.pins'); break;
      // Secret boxes (server/secretbox.js): a box the PM opened, and a box that closed (saved, cancelled or expired). The
      // message never carries the secret itself, only the box's label and path, or its id and how it closed.
      case 'secret.open':
        S.secretBoxes = [...(S.secretBoxes || []).filter((b) => b.id !== m.box.id), m.box];
        A.emit('secret.open', m.box);
        break;
      case 'secret.close':
        S.secretBoxes = (S.secretBoxes || []).filter((b) => b.id !== m.id);
        A.emit('secret.close', m);
        break;
      // Key cards (secret_copy, server/secretcopy.js): a copy on any device, or a grant that expired. Only the count and the
      // expiry come here; the key itself never does.
      case 'secretcopy.state':
        A.emit('secretcopy.state', { id: m.id, copies: m.copies, expired: m.expired });
        break;
      case 'settings': S.settings = m.settings; A.emit('settings', S.settings); break;
      // The open tabs changed on some device (this one included, as an echo). tabs.js opens and closes to match.
      case 'tabs': S.tabs = m.tabs; A.emit('tabs.list', m.tabs); break;
      case 'toast': A.toast(m.level || 'info', m.text); break;
      case 'recording.request': A.emit('recording.request', m); break;
      case 'recording.stop': A.emit('recording.stop', m); break;
      case 'recording.state': A.emit('recording.state', m); break;
      // The Studio workspace changed (studio-web.js redraws), the PM switched the mode or a pane, or the preview key changed.
      case 'studio.state': A.emit('studio.state', m.state); break;
      case 'studio.mode': if (A.studio && typeof m.mode === 'string') A.studio.setMode(m.mode); break;
      case 'studio.ui': if (A.studio && typeof m.pane === 'string') A.studio.setPane(m.pane, !!m.open); break;
      case 'studio.key': A.emit('studio.key'); break;
      // Image mode: the server asks an open page for pixel work (studio-image.js answers).
      case 'studio.image_op': A.emit('studio.image_op', m); break;
      // The PM brought an Iteration Viewer to the front: the viewer is remembered for this device, and the page shows the Views mode.
      case 'iterations.show': if (A.iterations && A.studio && typeof m.id === 'string') { A.iterations.show(m.id); A.studio.setMode('views'); } break;
      case 'focus': {
        if (m.docId) { focusDoc(m.docId, m.page); break; }
        A.tabs.open(m.agentId);
        const a = S.agents.find((x) => x.id === m.agentId);
        if (m.popout && window.anvil.popout) window.anvil.popout(m.agentId, a ? a.name : m.agentId);
        break;
      }
      default: break; // pong, voice.transcript (the audio socket already handled it)
    }
  }

  // Checks the link when the page comes back (network returns, laptop wakes, tab shown again). A dead link is restarted now,
  // not at the next ping. A quiet link gets a ping; if no reply comes, it is restarted.
  function checkLink() {
    if (!control) return;
    if (!control.open) { control.kick(); return; }
    if (Date.now() - lastMsgAt <= 5000) return;
    const sentAt = Date.now();
    control.sendJson({ type: 'ping' });
    clearTimeout(probeTimer);
    probeTimer = setTimeout(() => { if (control.open && lastMsgAt < sentAt) control.restart('no reply'); }, 4000);
  }

  function connect() {
    control = new A.Sock({
      path: '/ws',
      onOpen: (s) => {
        lastMsgAt = Date.now();
        lastPingAt = 0;
        s.sendJson({ type: 'ping' });
        // The server sends the snapshot right after it accepts us. If it does not come, start the socket over,
        // but only if this socket is still the current one and still open.
        clearTimeout(snapTimer);
        snapTimer = setTimeout(() => { if (control === s && s.open) s.restart('no snapshot'); }, SNAPSHOT_WAIT);
      },
      onMessage: onMessage,
      onClose: (code, wasOpen) => {
        A.state.connected = false;
        clearTimeout(downTimer);
        clearTimeout(snapTimer);
        clearTimeout(probeTimer);
        // A lost live connection gets a moment to come back before the full screen appears.
        if (wasOpen) downTimer = setTimeout(() => { if (!A.state.connected) showDown(); }, 1200);
        else showDown();
      },
    });
    // Our own ping so a half-dead socket is noticed. The server answers each ping with a pong. Staleness is measured from
    // our last ping, not from the last message, so a hidden tab (timers slowed to about 1 a minute) does not drop a healthy link.
    setInterval(() => {
      if (!control.open) return;
      // A ping with no reply yet: keep the clock on the first one, so a dead link is caught PONG_WAIT after it was sent.
      const waiting = lastPingAt && lastMsgAt < lastPingAt;
      if (waiting && Date.now() - lastPingAt > PONG_WAIT) { control.restart('stale'); return; }
      if (!waiting) lastPingAt = Date.now();
      control.sendJson({ type: 'ping' });
    }, PING_EVERY);
    window.addEventListener('online', checkLink);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkLink(); });
  }

  // Voice models can finish loading after we connect, and nothing pushes that, so poll while not ready.
  function watchVoice() {
    setInterval(async () => {
      if (!A.state.connected || (A.state.voice && A.state.voice.ready)) return;
      try {
        const r = await A.get('/api/state');
        if (r && r.voice) { A.state.voice = r.voice; A.emit('voice.status'); }
      } catch { /* try again later */ }
    }, 5000);
  }

  // The top bar's live height goes into --topbar-h on the page. The drawer, its backdrop and the usage panel start
  // below it, and the bar grows when its usage strip wraps (on a phone it stays one row).
  function trackTopbar() {
    const bar = A.$('#topbar');
    const set = () => document.documentElement.style.setProperty('--topbar-h', bar.offsetHeight + 'px');
    set();
    if (window.ResizeObserver) new ResizeObserver(set).observe(bar);
    else window.addEventListener('resize', set);
  }

  document.addEventListener('DOMContentLoaded', () => {
    trackTopbar();
    A.settings.apply();
    // The first-run flow covers the page until setup is done (setup.js); the normal UI starts under it either way.
    A.setup.check();
    A.agentsUI.init();
    A.todos.init();
    A.tabs.init();
    // After the tabs, so the PM view exists when a saved Studio mode docks the chat beside its workspace.
    A.studio.init();
    A.voice.init();
    A.$('#btn-retry').addEventListener('click', () => { if (control) control.kick(); diagnose(); });
    connect();
    watchVoice();
  });
})(window.A);
