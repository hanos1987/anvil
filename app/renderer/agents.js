'use strict';
// Anvil renderer: the two panels inside the drawer and their dialogs. Left: the project list (click to filter the
// agents, + for a new project or an existing folder, Settings at the foot). Right: the agent list (click opens its
// tab and closes the drawer, + Agent starts one).
(function (A) {
  const G = (A.agentsUI = {});
  const byProject = (p) => A.state.agents.filter((a) => a.projectPath === p.path);

  // One status for a group of agents: attention beats working beats idle.
  function groupStatus(list) {
    if (list.some((a) => a.status === 'attention')) return 'attention';
    if (list.some((a) => a.status === 'working' || a.status === 'starting')) return 'working';
    return 'idle';
  }

  // ---- projects --------------------------------------------------------------------------------
  const sortMode = () => (A.local.get('projectSort', 'recent') === 'az' ? 'az' : 'recent');
  const worked = (p) => { const t = p.lastWorked ? new Date(p.lastWorked).getTime() : NaN; return Number.isFinite(t) ? t : -Infinity; };
  // Rows step in by --indent for each level of the tree, up to this many levels, so the names keep their room.
  const MAX_DEPTH = 6;
  // Fold state, remembered on this machine: { 'g:Group/Group Model': true, 'p:/opt/my-project': true }. Missing means open.
  const folds = () => { const f = A.local.get('projectFolds', {}); return f && typeof f === 'object' && !Array.isArray(f) ? f : {}; };
  // A project's group path as a list, outermost first. Junk entries are dropped.
  const groupParts = (p) => (Array.isArray(p.group) ? p.group : []).map(String).filter(Boolean);

  // The tree the list is drawn from. A project nests under its partOf parent when that parent is in the list (its own
  // group is ignored then). Otherwise it sits under its group, or at the top. Groups are nodes too, keyed by their path.
  function buildTree(list) {
    const byPath = new Map(list.map((p) => [p.path, p]));
    const parentOf = new Map(); // project path -> parent project
    for (const p of list) {
      if (p.partOf && p.partOf !== p.path && byPath.has(p.partOf)) parentOf.set(p.path, byPath.get(p.partOf));
    }
    // Cycle guard: walking up from a project must never come back to a project already passed. If it does, cut the
    // link that closed the loop, so the walk always ends.
    for (const p of list) {
      const seen = new Set([p.path]);
      let cur = p;
      while (parentOf.has(cur.path)) {
        const up = parentOf.get(cur.path);
        if (seen.has(up.path)) { parentOf.delete(cur.path); break; }
        seen.add(up.path);
        cur = up;
      }
    }
    const nodes = new Map(); // project path -> node
    for (const p of list) nodes.set(p.path, { kind: 'project', key: 'p:' + p.path, p, children: [] });
    const groups = new Map(); // joined group path -> node
    const roots = [];
    // The node for a group path, made once. A nested group hangs under the group one level out, which is made too.
    const groupAt = (parts) => {
      const key = parts.join('/');
      if (!groups.has(key)) {
        const g = { kind: 'group', key: 'g:' + key, name: parts[parts.length - 1], children: [] };
        groups.set(key, g);
        (parts.length > 1 ? groupAt(parts.slice(0, -1)).children : roots).push(g);
      }
      return groups.get(key);
    };
    for (const p of list) {
      const node = nodes.get(p.path);
      const parent = parentOf.get(p.path);
      const parts = groupParts(p);
      if (parent) nodes.get(parent.path).children.push(node);
      else if (parts.length) groupAt(parts).children.push(node);
      else roots.push(node);
    }
    return { roots, parentOf };
  }

  // A project shows when it is active, or when it is archived and has an active project under it (a dimmed context
  // row). A group shows when something inside it shows, so an empty group is not drawn.
  function shows(node) {
    if (node.kind === 'project' && !node.p.archived) return true;
    return node.children.some(shows);
  }
  // Every active project under a node, the node itself included.
  function activeIn(node, out = []) {
    if (node.kind === 'project' && !node.p.archived) out.push(node.p);
    for (const k of node.children) activeIn(k, out);
    return out;
  }
  // The newest lastWorked anywhere in a node's family (active rows only). A family never worked on is -Infinity.
  const familyWorked = (node) => activeIn(node).reduce((m, p) => Math.max(m, worked(p)), -Infinity);
  const nodeName = (n) => (n.kind === 'group' ? n.name : n.p.name);
  const byName = (a, b) => nodeName(a).localeCompare(nodeName(b), undefined, { sensitivity: 'base' });
  // Sorts one family of siblings (groups and projects mixed) and nothing else. Recent: the newest family first,
  // never-worked last, ties by name. A to Z: by name. The children of each node are sorted the same way when drawn.
  function ordered(list) {
    const out = [...list];
    if (sortMode() === 'az') return out.sort(byName);
    const at = new Map(out.map((n) => [n, familyWorked(n)]));
    return out.sort((a, b) => (at.get(b) > at.get(a) ? 1 : at.get(b) < at.get(a) ? -1 : 0) || byName(a, b));
  }
  // The children of a node that show, in order.
  const kidsOf = (node) => ordered(node.children.filter(shows));
  // Whether the selected project sits somewhere under this node, as a visible row.
  const selBelow = (node) => !!A.state.selectedProject && kidsOf(node).some((k) => (k.kind === 'project' && k.p.path === A.state.selectedProject) || selBelow(k));
  // Where a project lives, for the Archived list: its group path, then the projects it sits under, outermost first.
  function whereOf(p, parentOf) {
    const under = [];
    let cur = p;
    while (parentOf.has(cur.path)) { cur = parentOf.get(cur.path); under.unshift(cur.name); }
    return [...groupParts(cur), ...under].join(' \u203a ');
  }

  // The agent dot and count. The dot shows the worst status among the agents in the list.
  function agentBadge(agents) {
    return A.el('span', { class: 'proj-badge', title: `${agents.length} agent${agents.length === 1 ? '' : 's'}` },
      A.el('i', { class: 'dot d-' + groupStatus(agents) }), String(agents.length));
  }

  // One project row. mode: 'main' for an active project, 'context' for an archived project that holds an active one
  // (dimmed and tagged, with its Unarchive button), or 'section' for the Archived list (where = its hint there).
  // fold: { key, folded, marked } when the row has children to fold, otherwise null.
  function projectRow(p, { mode, depth = 0, fold = null, where = '' }) {
    const sel = A.state.selectedProject;
    const agents = byProject(p);
    const archivedRow = mode !== 'main';
    const badges = A.el('span', { class: 'proj-badges' });
    if (p.todos > 0 && !archivedRow) {
      badges.append(A.el('span', { class: 'todo-badge', title: `${p.todos} open to do${p.todos === 1 ? '' : 's'}` }, A.icon('check', 13), String(p.todos)));
    }
    if (agents.length && !archivedRow) badges.append(agentBadge(agents));
    const meta = [A.idleText(p.daysIdle), A.fmtSize(p.sizeBytes)].filter(Boolean).join(' \u00b7 ');
    const tip = [p.summary || p.path, p.notesBehind ? `${p.notesBehind} file notes out of date` : ''].filter(Boolean).join('\n');
    // The foot line runs under the whole row: the meta text, the context tag, and the row's Unarchive or Archive? button.
    const metaEl = A.el('span', { class: 'proj-meta', text: meta });
    if (mode === 'context') metaEl.prepend(A.el('span', { class: 'arch-tag', text: 'archived' }), ' ');
    const foot = A.el('span', { class: 'proj-foot' }, metaEl, archivedRow ? null : A.ppm.chip(p.name), projectChip(p));
    const row = A.el('div', { class: 'proj' + (archivedRow ? ' archived-row' : '') + (mode === 'context' ? ' ctx-row' : '') + (sel === p.path ? ' selected' : '') + (fold && fold.marked ? ' has-selected' : ''), role: 'button', tabindex: '0', title: tip, dataset: { project: p.name } },
      A.el('span', { class: 'proj-name', text: p.name }), badges, foot);
    row.style.setProperty('--depth', String(Math.min(depth, MAX_DEPTH)));
    if (where) row.append(A.el('span', { class: 'proj-where', text: 'in ' + where }));
    if (archivedRow) {
      foot.append(rowButton('Unarchive', 'Put this project back in the main list', () => G.archive(p, false)));
    } else if (p.daysIdle !== null && p.daysIdle !== undefined && p.daysIdle >= A.archiveDays()) {
      foot.append(rowButton('Archive?', `Idle for ${p.daysIdle} days. Move it out of the main list (you can undo).`, () => G.archive(p, true)));
    }
    if (p.summary) row.append(A.el('span', { class: 'proj-summary', text: p.summary }));
    // The chevron folds the children. It stops its click, so the row is not selected too.
    if (fold) {
      const b = A.el('button', { class: 'proj-fold' + (fold.folded ? '' : ' open'), type: 'button', title: fold.folded ? 'Show what is inside' : 'Hide what is inside', 'aria-label': `${fold.folded ? 'Show' : 'Hide'} what is inside ${p.name}`, 'aria-expanded': String(!fold.folded), dataset: { fold: fold.key } }, A.icon('chevron', 14));
      b.addEventListener('click', (e) => { e.stopPropagation(); G.toggleFold(fold.key); });
      // Enter and Space act on the chevron (a click), so they stop here and do not reach the row. Every other key, Escape
      // for the drawer among them, goes on up to the page.
      b.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); });
      row.append(b);
    }
    const pick = () => G.selectProject(sel === p.path ? null : p.path);
    row.addEventListener('click', pick);
    row.addEventListener('keydown', (e) => { if (e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); pick(); } });
    return row;
  }

  // A group header: a chevron, the name, how many active projects are inside, and an agent dot when any of them has
  // agents, so a folded group still shows activity. Enter and Space fold or unfold it.
  function groupRow(node, depth, open, marked) {
    const inside = activeIn(node);
    const agents = inside.flatMap((p) => byProject(p));
    const row = A.el('div', { class: 'proj-group' + (open ? ' open' : '') + (marked ? ' has-selected' : ''), role: 'button', tabindex: '0', title: open ? 'Hide what is inside' : 'Show what is inside', 'aria-expanded': String(open), dataset: { fold: node.key } },
      A.el('span', { class: 'proj-twist' }, A.icon('chevron', 14)),
      A.el('span', { class: 'proj-name', text: node.name }),
      A.el('span', { class: 'proj-count', text: String(inside.length) }),
      agents.length ? agentBadge(agents) : null);
    row.style.setProperty('--depth', String(Math.min(depth, MAX_DEPTH)));
    row.addEventListener('click', () => G.toggleFold(node.key));
    row.addEventListener('keydown', (e) => { if (e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); G.toggleFold(node.key); } });
    return row;
  }

  function rowButton(label, title, fn) {
    const b = A.el('button', { class: 'row-act', type: 'button', title }, label);
    b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
    // Enter and Space act on the button (a click), so they stop here. Every other key, Escape for the drawer among them,
    // goes on up to the page, the same as the project chevron above.
    b.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); });
    return b;
  }

  // Draws a node, then the nodes under it when it is open. Rows go into the list in order.
  function drawNode(box, node, depth, fl) {
    if (node.kind === 'group') {
      const open = !fl[node.key];
      box.append(groupRow(node, depth, open, !open && selBelow(node)));
      if (open) for (const k of kidsOf(node)) drawNode(box, k, depth + 1, fl);
      return;
    }
    const kids = kidsOf(node);
    const folded = !!fl[node.key];
    const fold = kids.length ? { key: node.key, folded, marked: folded && selBelow(node) } : null;
    box.append(projectRow(node.p, { mode: node.p.archived ? 'context' : 'main', depth, fold }));
    if (!folded) for (const k of kids) drawNode(box, k, depth + 1, fl);
  }

  G.renderProjects = () => {
    const box = A.$('#project-list');
    A.clear(box);
    const sel = A.state.selectedProject;
    const active = A.state.projects.filter((p) => !p.archived);
    const archived = A.state.projects.filter((p) => p.archived).sort((a, b) => a.name.localeCompare(b.name));
    const all = A.el('button', { class: 'proj all' + (sel ? '' : ' selected'), type: 'button', dataset: { project: '' } },
      A.el('span', { class: 'proj-name', text: 'All projects' }),
      A.el('span', { class: 'proj-count', text: String(active.length) }));
    all.addEventListener('click', () => G.selectProject(null));
    box.append(all);
    const tree = buildTree(A.state.projects);
    const fl = folds();
    for (const n of ordered(tree.roots.filter(shows))) drawNode(box, n, 0, fl);
    if (!active.length) {
      box.append(A.el('div', { class: 'side-empty', text: A.state.projects.length ? 'Everything is archived.' : 'No projects yet. Press + to start one or add a folder.' }));
    }
    A.$('#btn-sort').textContent = sortMode() === 'az' ? 'A to Z' : 'Recent';

    // Archived: collapsed by default. Flat, each with a hint of where it lives.
    const wrap = A.$('#archived');
    wrap.classList.toggle('hidden', !archived.length);
    const open = A.local.get('archivedOpen', false);
    const tog = A.$('#archived-toggle');
    A.clear(tog).append(A.icon('chevron', 16), `Archived (${archived.length})`);
    tog.classList.toggle('open', open);
    tog.setAttribute('aria-expanded', open ? 'true' : 'false');
    const list = A.clear(A.$('#archived-list'));
    list.classList.toggle('hidden', !open);
    if (open) for (const p of archived) list.append(projectRow(p, { mode: 'section', where: whereOf(p, tree.parentOf) }));
  };

  // Folds or unfolds a group, or a project's children, and remembers it. Keyboard focus stays on the same control.
  G.toggleFold = (key) => {
    const ae = document.activeElement;
    const had = !!ae && !!ae.dataset && ae.dataset.fold === key;
    const f = { ...folds() };
    if (f[key]) delete f[key]; else f[key] = true;
    A.local.set('projectFolds', f);
    G.renderProjects();
    if (had) {
      const again = [...A.$('#project-list').querySelectorAll('[data-fold]')].find((x) => x.dataset.fold === key);
      if (again) again.focus();
    }
  };

  G.selectProject = (path) => {
    A.state.selectedProject = path;
    G.renderProjects();
    G.renderAgents();
    if (A.todos) A.todos.load();
  };

  // Archive is Anvil-only and reversible; the backend returns the updated project.
  G.archive = async (p, on) => {
    try {
      const r = await A.post('/api/projects/archive', { project: p.path, archived: on });
      const i = A.state.projects.findIndex((x) => x.path === p.path);
      if (i >= 0) A.state.projects[i] = r && r.path ? r : { ...A.state.projects[i], archived: on };
      G.renderProjects();
      if (on) A.toast('info', `Archived ${p.name}.`, 8000, { action: { label: 'Undo', fn: () => G.archive(p, false) } });
      else A.toast('info', `${p.name} is back in the list.`, 2500);
    } catch (err) {
      A.toast('error', `Could not ${on ? 'archive' : 'unarchive'} ${p.name}: ${err.message}`);
    }
  };

  // ---- agents ----------------------------------------------------------------------------------
  const RANK = { attention: 0, working: 1, starting: 1, waiting: 2, error: 3, done: 4, stopped: 5 };
  // The cards drawn at first; "Show more" draws the rest. Running and attention agents are always drawn, even past this count.
  const CARDS_FIRST = 80;
  // The cards to draw from a list sorted by RANK: the first `first` of them, every running or attention agent (they sort first),
  // and the current tab's agent, so its highlight is never out of sight. Returns the agents to draw, in the same order.
  G.visibleAgents = (sorted, first, currentId) => {
    const running = sorted.filter((a) => (RANK[a.status] ?? 9) <= RANK.waiting).length;
    const cut = Math.max(first, running);
    return sorted.filter((a, i) => i < cut || a.id === currentId);
  };
  let allCards = false;   // "Show more" was pressed: every card is drawn (kept until a reload)
  G.renderAgents = () => {
    const box = A.$('#agent-list');
    A.clear(box);
    const sel = A.state.selectedProject;
    const proj = sel ? A.state.projects.find((p) => p.path === sel) : null;
    A.$('#agents-title').textContent = proj ? `Agents · ${proj.name}` : 'Agents';
    const unsure = unsureAgents();
    if (unsure.length) box.append(checkLine(unsure));
    const queued = Array.isArray(A.state.carrierQueue) ? A.state.carrierQueue : [];
    if (queued.length) {
      const qWrap = A.el('div', { class: 'queue-box', id: 'agent-queue', role: 'region', 'aria-label': 'Queued starts and messages' },
        A.el('div', { class: 'queue-head', text: `Queued (${queued.length})` }));
      for (const item of queued) {
        const who = item.kind === 'send' ? `Message → ${item.agentName || item.agentId}` : `Start ${item.name || item.projectName || 'agent'}`;
        const cancelBtn = A.el('button', {
          class: 'queue-cancel',
          type: 'button',
          title: 'Cancel queued item',
          'aria-label': `Cancel ${who}`,
          text: 'Cancel',
        });
        cancelBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          cancelBtn.disabled = true;
          try {
            await A.del('/api/carriers/queue/' + A.enc(item.id));
          } catch (ex) {
            cancelBtn.disabled = false;
            A.toast('error', ex.message);
          }
        });
        qWrap.append(A.el('div', { class: 'queue-row', dataset: { qid: item.id } },
          A.el('div', { class: 'queue-row-top' },
            A.el('span', { class: 'queue-who', text: `${who} · ${item.carrier}` }),
            cancelBtn),
          item.preview ? A.el('div', { class: 'queue-preview', text: item.preview }) : null));
      }
      box.append(qWrap);
    }
    const list = A.state.agents
      .filter((a) => !sel || a.projectPath === sel)
      .sort((a, b) => (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const drawn = allCards ? list : G.visibleAgents(list, CARDS_FIRST, A.tabs && A.tabs.activeId);
    for (const a of drawn) {
      // A cut copy (snapshotCopy) ends in an ellipsis, so it does not look complete.
      const shortMsg = A.firstLine(a.lastMessage) || A.firstLine(a.task);
      const msg = a.status === 'attention' && a.attention ? a.attention : shortMsg && a.clipped ? shortMsg + '…' : shortMsg;
      // A div, not a button: a link can sit in the message, and a link cannot live inside a button. It keeps the keyboard
      // behaviour of a button: Enter or Space opens the agent.
      const card = A.el('div', { class: 'agent-card st-' + a.status + (A.tabs && A.tabs.activeId === a.id ? ' current' : ''), role: 'button', tabindex: '0', dataset: { agent: a.id } },
        A.el('div', { class: 'agent-top' },
          A.el('span', { class: 'agent-mode', title: a.mode === 'headed' ? 'Headed: terminal tab' : 'Headless: background job' }, A.icon(a.mode === 'headed' ? 'terminal' : 'cog', 18)),
          A.el('span', { class: 'agent-name', text: a.name }), A.chip(a.status)),
        // The project name, and the owner chip at its right on the same line. The chip stops its own click (it picks a chat).
        A.el('div', { class: 'agent-proj-row' }, A.el('span', { class: 'agent-proj', text: a.projectName }), ownerChip(a, true)),
        msg ? A.el('div', { class: 'agent-msg' }, A.linkify(msg)) : null);
      card.addEventListener('click', () => A.tabs.open(a.id));
      card.addEventListener('keydown', (e) => {
        if (e.target !== card || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        A.tabs.open(a.id);
      });
      box.append(card);
    }
    if (drawn.length < list.length) {
      const more = A.el('button', { class: 'btn small agents-more', type: 'button' }, `Show more (${list.length - drawn.length})`);
      more.addEventListener('click', () => { allCards = true; G.renderAgents(); });
      box.append(more);
    }
    if (!list.length) {
      box.append(A.el('div', { class: 'side-empty' },
        proj ? `No agents in ${proj.name} yet.` : 'No agents yet.', A.el('br'), 'Ask the Project Manager to start one, or press + Agent.'));
    }
  };

  // ---- owner chats -----------------------------------------------------------------------------
  // Each agent and each project has a chat that its reports, pictures and files go to. A chip shows it; a click opens the
  // picker ("PM tab" and every doc, a sub-page as "Parent / Child"). The backend answers with the change, and every other
  // screen gets it as an agent or projects update.
  const docsNow = () => A.state.docs || [];
  // A doc's name in the picker: its title, with its parents first when it is a sub-page.
  function docPath(d) {
    const names = [d.title];
    const seen = new Set([d.id]);
    let up = d.parent;
    while (up && !seen.has(up)) {
      const p = docsNow().find((x) => x.id === up);
      if (!p) break;
      names.unshift(p.title);
      seen.add(p.id);
      up = p.parent;
    }
    return names.join(' / ');
  }
  // The chat a key names now: the key when its doc is still there, else null (the PM tab).
  // A project PM's key counts while its project is listed (ppm.js); a doc counts while it is there.
  const liveChat = (key) => A.ppm.liveKey(key) || (key && docsNow().some((d) => d.id === key) ? key : null);
  // The name of a project's chat. An agent carries its own name from the backend (chatTitle).
  const chatNameOf = (key) => {
    const ppm = A.ppm.liveKey(key);
    if (ppm) return `${A.ppm.projectOf(ppm)} PM`;
    const d = liveChat(key) ? docsNow().find((x) => x.id === key) : null;
    return d ? d.title : 'PM tab';
  };
  const ownerName = (a) => a.chatTitle || chatNameOf(a.chat);

  // The picker: "PM tab", the project PMs ("<project> PM", above the docs) and every doc. onPick gets the chosen doc id, or null
  // for the PM tab. current (the chat now) is marked. A filter box shows when there are many docs; Enter picks the first match
  // once something is typed, and the arrow down moves to the list. Escape closes it (A.modal).
  G.chatPicker = (title, current, onPick) => {
    const projectPms = A.ppm.projects().map((p) => ({ id: A.ppm.keyOf(p), label: `${p} PM` }));
    const options = [{ id: null, label: 'PM tab' }, ...projectPms, ...docsNow().map((d) => ({ id: d.id, label: docPath(d) })).sort((x, y) => x.label.localeCompare(y.label))];
    const withFilter = options.length > 8;
    const list = A.el('div', { class: 'chat-pick-list', role: 'listbox', 'aria-label': title });
    const filter = A.el('input', { class: 'input', type: 'search', placeholder: 'Find a chat', 'aria-label': 'Find a chat', autocomplete: 'off', spellcheck: 'false' });
    const shown = () => {
      const q = filter.value.trim().toLowerCase();
      return options.filter((o) => !q || o.label.toLowerCase().includes(q));
    };
    const choose = (o) => { m.close(); onPick(o.id); };
    const draw = () => {
      A.clear(list);
      const rows = shown();
      if (!rows.length) list.append(A.el('div', { class: 'side-empty', text: 'No chat has that name.' }));
      for (const o of rows) {
        const on = o.id === current;
        const b = A.el('button', { class: 'chat-pick' + (on ? ' on' : ''), type: 'button', role: 'option', 'aria-selected': String(on) }, on ? A.icon('check', 14) : null, o.label);
        b.addEventListener('click', () => choose(o));
        list.append(b);
      }
    };
    filter.addEventListener('input', draw);
    filter.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const first = shown()[0];
        if (first && filter.value.trim()) choose(first);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        const b = list.querySelector('.chat-pick');
        if (b) b.focus();
      }
    });
    draw();
    const body = A.el('div', { class: 'modal-body chat-pick-body' }, withFilter ? filter : null, list);
    const m = A.modal({ title, body });
    if (!withFilter) setTimeout(() => { const b = list.querySelector('.chat-pick.on') || list.querySelector('.chat-pick'); if (b) b.focus(); }, 40);
  };

  // Moves an agent's chat on the backend, which answers with the agent. Returns the agent, or null when the move failed.
  async function setAgentChat(a, chat) {
    try {
      const r = await A.post(`/api/agents/${encodeURIComponent(a.id)}/chat`, { chat });
      const i = A.state.agents.findIndex((x) => x.id === a.id);
      if (i >= 0) A.state.agents[i] = r;
      A.emit('agents');
      A.toast('info', `${a.name} sends its reports to ${ownerName(r)}.`, 2500);
      return r;
    } catch (err) {
      A.toast('error', `Could not change the chat of ${a.name}: ${err.message}`);
      return null;
    }
  }

  // Sets a project's default chat on the backend, which answers with { project, chat }.
  async function setProjectChat(p, chat) {
    try {
      const r = await A.post('/api/projects/chat', { project: p.path, chat });
      const i = A.state.projects.findIndex((x) => x.path === p.path);
      if (i >= 0) A.state.projects[i] = { ...A.state.projects[i], chat: r.chat };
      G.renderProjects();
      A.toast('info', `Agents started in ${p.name} with no chat of their own go to ${chatNameOf(r.chat)}.`, 3000);
    } catch (err) {
      A.toast('error', `Could not change the chat of ${p.name}: ${err.message}`);
    }
  }

  // The chip on an agent card and in the check list: "Chat: <name>". A guessed owner (not yet confirmed) shows a check and
  // "(guessed)". The card's chip is shorter, only the name (with the check when guessed) so it fits on one line; its title
  // says the rest. A click picks another chat; it does not open the agent (the card's click is stopped here).
  function ownerChip(a, onCard) {
    const guessed = a.chatConfirmed === false;
    const name = ownerName(a);
    const title = onCard
      ? `Chat: ${name} (${guessed ? 'guessed, ' : ''}click to change)`
      : guessed ? 'Guessed when the chat was saved. Check it, then click Looks right or pick the chat.' : 'The chat this agent reports to. Click to change it.';
    const kids = onCard
      ? [guessed ? A.icon('check', 13) : null, A.el('span', { class: 'chat-name', text: name })]
      : ['Chat: ', A.el('span', { class: 'chat-name', text: name }), guessed ? A.el('span', { class: 'chat-guess' }, A.icon('check', 13), ' (guessed)') : null];
    const chip = A.el('button', { class: 'chat-chip' + (guessed ? ' guessed' : ''), type: 'button', title }, kids);
    chip.addEventListener('click', (e) => { e.stopPropagation(); G.chatPicker(`Chat for ${a.name}`, liveChat(a.chat), (chat) => setAgentChat(a, chat)); });
    return chip;
  }

  // The chip on a project row: the project's default chat. A click picks another; the row is not selected. With no default
  // set (the PM tab is used) the chip stays hidden until the row is hovered or the chip has the focus, so Tab still reaches it.
  function projectChip(p) {
    const none = !liveChat(p.chat);
    const chip = A.el('button', { class: 'chat-chip' + (none ? ' chat-chip-idle' : ''), type: 'button', title: `Agents started in ${p.name} with no chat of their own go to this chat. Click to change it.` },
      'Chat: ', A.el('span', { class: 'chat-name', text: chatNameOf(p.chat) }));
    chip.addEventListener('click', (e) => { e.stopPropagation(); G.chatPicker(`Default chat for ${p.name}`, liveChat(p.chat), (chat) => setProjectChat(p, chat)); });
    return chip;
  }

  // Running agents whose chat nobody has confirmed (the migration only guessed it), and the line that opens their list.
  G.checkOwnersOpen = false;
  const unsureAgents = () => A.state.agents.filter((a) => (a.status === 'waiting' || a.status === 'working') && a.chatConfirmed === false);
  function checkLine(list) {
    const n = list.length;
    const btn = A.el('button', { class: 'owner-check-btn', type: 'button', 'aria-expanded': String(G.checkOwnersOpen) },
      A.icon('check', 14), n === 1 ? '1 agent: check which chat owns it' : `${n} agents: check which chat owns them`);
    btn.addEventListener('click', (e) => { e.stopPropagation(); G.checkOwnersOpen = !G.checkOwnersOpen; G.renderAgents(); });
    const wrap = A.el('div', { class: 'owner-check' }, btn);
    if (G.checkOwnersOpen) for (const a of list) wrap.append(checkRow(a));
    return wrap;
  }
  // One agent in the check list: its name, its chat (the picker), and Looks right, which confirms the chat it has now.
  function checkRow(a) {
    const ok = A.el('button', { class: 'row-act', type: 'button', title: `Keep ${a.name} reporting to ${ownerName(a)}` }, 'Looks right');
    ok.addEventListener('click', (e) => { e.stopPropagation(); setAgentChat(a, liveChat(a.chat)); });
    return A.el('div', { class: 'owner-row' },
      A.el('div', { class: 'owner-who' }, A.el('span', { class: 'agent-name', text: a.name }), A.el('span', { class: 'agent-proj', text: a.projectName })),
      A.el('div', { class: 'owner-act' }, ownerChip(a), ok));
  }

  // ---- dialogs ---------------------------------------------------------------------------------
  G.newProjectDialog = () => {
    let mode = 'new';
    const name = A.el('input', { class: 'input', type: 'text', placeholder: 'my-new-project', autocomplete: 'off', spellcheck: 'false', id: 'np-name' });
    const desc = A.el('textarea', { class: 'input', rows: 3, placeholder: 'What is it for? (optional)', id: 'np-desc' });
    const path = A.el('input', { class: 'input', type: 'text', placeholder: '/path/to/your/project', autocomplete: 'off', spellcheck: 'false', id: 'np-path' });
    const newBox = A.el('div', { class: 'form-stack' },
      A.field('Name', name, 'Lowercase letters, numbers and dashes. It is created under ' + (A.state.settings.agents.projectsRoot || 'your projects folder') + '.'),
      A.field('What is it?', desc));
    const addBox = A.el('div', { class: 'form-stack hidden' }, A.field('Folder path', path, 'An existing folder on this computer.'));
    const err = A.el('div', { class: 'form-error hidden' });
    const go = A.el('button', { class: 'btn primary', type: 'submit' }, 'Create project');
    const tabNew = A.el('button', { class: 'seg on', type: 'button' }, 'New project');
    const tabAdd = A.el('button', { class: 'seg', type: 'button' }, 'Add existing folder');
    const setMode = (m) => {
      mode = m;
      tabNew.classList.toggle('on', m === 'new'); tabAdd.classList.toggle('on', m === 'add');
      newBox.classList.toggle('hidden', m !== 'new'); addBox.classList.toggle('hidden', m !== 'add');
      go.textContent = m === 'new' ? 'Create project' : 'Add folder';
      (m === 'new' ? name : path).focus();
    };
    tabNew.addEventListener('click', () => setMode('new'));
    tabAdd.addEventListener('click', () => setMode('add'));
    const form = A.el('form', { class: 'modal-body', novalidate: true },
      A.el('div', { class: 'segmented' }, tabNew, tabAdd), newBox, addBox,
      A.el('div', { class: 'modal-actions' }, err, A.el('button', { class: 'btn', type: 'button', onclick: () => m.close() }, 'Cancel'), go));
    const m = A.modal({ title: 'Add a project', body: form });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.classList.add('hidden');
      let req;
      if (mode === 'new') {
        const n = name.value.trim();
        if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(n)) {
          err.textContent = 'The name needs lowercase letters, numbers or dashes, and must start with a letter or number.';
          return err.classList.remove('hidden');
        }
        req = A.post('/api/projects', { name: n, description: desc.value.trim() || undefined });
      } else {
        const p = path.value.trim();
        if (!p.startsWith('/')) { err.textContent = 'Enter the full path, starting with /.'; return err.classList.remove('hidden'); }
        req = A.post('/api/projects/add', { path: p });
      }
      go.disabled = true;
      try {
        const proj = await req;
        await G.reloadProjects();
        if (proj && proj.path) G.selectProject(proj.path);
        A.toast('info', mode === 'new' ? 'Project created.' : 'Folder added.', 3000);
        m.close();
      } catch (ex) {
        go.disabled = false;
        err.textContent = ex.message;
        err.classList.remove('hidden');
      }
    });
  };

  G.reloadProjects = async () => {
    try { A.state.projects = await A.get('/api/projects'); } catch { /* the projects message will follow */ }
    G.renderProjects();
  };

  G.newAgentDialog = (preselect) => {
    const projects = A.state.projects;
    if (!projects.length) { A.toast('warn', 'Add a project first.'); return; }
    const set = A.state.settings;
    const proj = A.el('select', { class: 'input', id: 'na-project' }, projects.map((p) => A.el('option', { value: p.path, text: p.name })));
    proj.value = preselect || A.state.selectedProject || projects[0].path;
    const model = A.el('select', { class: 'input', id: 'na-model', 'aria-label': 'Agent model' },
      A.PM_MODELS.filter(([id]) => !/^(local|opencode)\//.test(id)).map(([value, label]) => A.el('option', { value, text: label })));
    A.selectModel(model, (set.agents && set.agents.model) || A.MODELS[0]);
    let mode = (set.agents && set.agents.defaultMode) || 'headed';
    const picker = A.modelPicker.attach(model, { showEffort: true, available: id => mode === 'headless' || !id.startsWith('muse/') });
    const headed = A.el('button', { class: 'seg', type: 'button', id: 'na-headed' }, A.icon('terminal', 18), 'Headed');
    const headless = A.el('button', { class: 'seg', type: 'button', id: 'na-headless' }, A.icon('cog', 18), 'Headless');
    const modeHint = A.el('div', { class: 'field-hint' });
    const task = A.el('textarea', { class: 'input', rows: 5, placeholder: 'What should it do?', id: 'na-task' });
    const err = A.el('div', { class: 'form-error hidden' });
    const go = A.el('button', { class: 'btn primary', type: 'submit' }, 'Start agent');
    const setMode = (v) => {
      mode = v;
      if (mode === 'headed' && model.value.startsWith('muse/')) { model.value = A.MODELS[0]; picker.refresh(); }
      headed.classList.toggle('on', v === 'headed'); headless.classList.toggle('on', v === 'headless');
      modeHint.textContent = v === 'headed' ? 'A normal interactive Claude Code session in a terminal tab. The task is optional.' : 'Runs in the background and reports back to the Project Manager. A task is required.';
    };
    headed.addEventListener('click', () => setMode('headed'));
    headless.addEventListener('click', () => setMode('headless'));
    setMode(mode);
    const form = A.el('form', { class: 'modal-body', novalidate: true },
      A.field('Project', proj),
      A.el('div', { class: 'field' }, A.el('span', { class: 'field-label', text: 'Mode' }), A.el('div', { class: 'segmented' }, headed, headless), modeHint),
      A.field('Model', picker.node), A.field('Task', task),
      A.el('div', { class: 'modal-actions' }, err, A.el('button', { class: 'btn', type: 'button', onclick: () => m.close() }, 'Cancel'), go));
    const m = A.modal({ title: 'Start an agent', body: form, wide: false });
    task.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) form.requestSubmit(); });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.classList.add('hidden');
      if (mode === 'headless' && !task.value.trim()) {
        err.textContent = 'A headless agent needs a task.';
        return err.classList.remove('hidden');
      }
      go.disabled = true;
      try {
        const pr = A.state.projects.find((p) => p.path === proj.value);
        const agent = await A.post('/api/agents', { project: pr ? pr.path : proj.value, task: task.value.trim(), mode, model: model.value, effort: A.modelPicker.variant(model.value) ? '' : A.modelPicker.saved(model.value) });
        if (agent && agent.queued) {
          A.toast('info', `Queued, ${agent.ahead || 0} ahead — will start when a ${agent.carrier || ''} slot frees.`, 5000);
          G.renderAgents();
        } else if (agent && agent.id) {
          if (!A.state.agents.find((a) => a.id === agent.id)) A.state.agents.push(agent);
          G.renderAgents(); G.renderProjects();
          // Starting an agent is not an explicit open: in a Studio mode its tab opens in Home, out of sight, and the owner stays where they are.
          if (A.studio && A.studio.mode !== 'home') {
            A.tabs.open(agent.id, true);
            A.toast('info', `${agent.name || 'The agent'} started. Its tab is in Home.`, 5000);
          } else A.tabs.open(agent.id);
        }
        m.close();
      } catch (ex) {
        go.disabled = false;
        err.textContent = ex.message;
        err.classList.remove('hidden');
      }
    });
  };

  // Drawing a list makes all its rows again, and a click is lost when the row it went down on is gone before it comes up. So a change
  // that arrives while the mouse or a finger is down in the drawer is drawn just after the click (or after 2 s at the latest).
  let pressTimer = null;
  const waitingDraws = new Set();
  function press(ms) {
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      pressTimer = null;
      const draws = [...waitingDraws];
      waitingDraws.clear();
      for (const draw of draws) draw();
    }, ms);
  }
  function afterPress(...draws) {
    for (const draw of draws) if (pressTimer) waitingDraws.add(draw); else draw();
  }

  G.init = () => {
    A.$('#btn-add-project').append(A.icon('plus', 20));
    A.$('#btn-settings').prepend(A.icon('gear', 18));
    A.$('#btn-add-project').addEventListener('click', G.newProjectDialog);
    A.$('#btn-new-agent').addEventListener('click', () => G.newAgentDialog());
    A.$('#btn-settings').addEventListener('click', () => A.settings.open());
    A.$('#btn-sort').addEventListener('click', () => { A.local.set('projectSort', sortMode() === 'az' ? 'recent' : 'az'); G.renderProjects(); });
    A.$('#archived-toggle').addEventListener('click', () => { A.local.set('archivedOpen', !A.local.get('archivedOpen', false)); G.renderProjects(); });
    A.on('settings', () => afterPress(G.renderProjects));
    // A project PM's state changes its drawer chip (asleep, awake, working).
    A.on('ppm.status', () => G.renderProjects());
    A.on('projects', () => { G.renderProjects(); G.renderAgents(); });
    A.on('agents', () => { G.renderProjects(); G.renderAgents(); });
    A.on('agents.queue', () => G.renderAgents());
    A.on('snapshot', () => { G.renderProjects(); G.renderAgents(); });
    A.on('tabs', () => G.renderAgents());
  };
})(window.A);
