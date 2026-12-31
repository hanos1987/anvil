'use strict';
// Anvil renderer: the "agents working" label at the right end of the tab row. It counts the agents whose status is
// 'working' ("2 agents working"). A mouse hovering the label shows the list (name, project, model) and leaves it when
// the mouse goes. A tap or click opens the list and keeps it open until a second click, Escape or a click outside.
(function (A) {
  const label = A.$('#agents-working');
  const list = A.$('#agents-working-list');
  const bar = A.$('#tabbar');
  let open = false;     // the list is showing
  let pinned = false;   // it was opened by a tap or a click, so a mouse leaving does not close it
  let timer = 0;        // a short wait before a hover-opened list closes, so the mouse can cross the gap

  // The model's name as the picker shows it ("Haiku 5.5"), or the raw id when the picker does not list it.
  const modelName = (id) => {
    const hit = (A.PM_MODELS || []).find(([mid]) => mid === id);
    return hit ? hit[1] : id || '';
  };
  // The agents that are working now, in the order of the agent list.
  const working = () => A.state.agents.filter((a) => a.status === 'working');

  // The label's words for a count: "No agents working", "1 agent working", "3 agents working".
  const countText = (n) => (n === 0 ? 'No agents working' : n === 1 ? '1 agent working' : n + ' agents working');

  // One row of the list: the name in the text colour, then the project and the model, dim.
  function rowFor(a) {
    const rest = [a.projectName, modelName(a.model)].filter(Boolean).join(', ');
    return A.el('div', { class: 'working-row', role: 'listitem' },
      A.el('span', { class: 'working-name', text: a.name || a.id }),
      A.el('span', { class: 'working-rest', text: rest ? ', ' + rest : '' }));
  }

  // The label's parts stay the same elements: when the one under a resting mouse is taken away, the browser says the mouse came in
  // again, and a list that was just closed with Escape or a click opened once more.
  const dot = A.el('i', { class: 'dot s-working' });
  const text = A.el('span', { class: 'working-text' });
  label.replaceChildren(text);

  // Redraws the label and the list from the agent list. The list is redrawn even when it is shut, so it is right when opened.
  function render() {
    const agents = working();
    const n = agents.length;
    const text = A.el('span', { class: 'working-text' }, String(n), A.el('span', { class: 'working-word', text: ' running' }));
    label.setAttribute('aria-label', countText(n));
    label.replaceChildren(...(n ? [A.el('i', { class: 'dot s-working' })] : []), text);
    label.classList.toggle('is-empty', n === 0);
    list.replaceChildren(...(n ? agents.map(rowFor) : [A.el('div', { class: 'working-row', role: 'listitem', text: 'No agents working' })]));
    if (open) place();
  }

  // Puts the list under the label, its right edge on the label's, pulled in from the window edges.
  function place() {
    const r = label.getBoundingClientRect();
    list.style.top = r.bottom + 6 + 'px';
    list.style.left = Math.max(8, Math.min(r.right - list.offsetWidth, window.innerWidth - list.offsetWidth - 8)) + 'px';
  }

  // Shows the list. Pinned when a tap or click opened it.
  function show(pin) {
    clearTimeout(timer);
    open = true;
    pinned = pin;
    render();
    list.classList.remove('hidden');
    label.setAttribute('aria-expanded', 'true');
    place();
  }

  // Shuts the list, whether it was pinned or not.
  function close() {
    clearTimeout(timer);
    if (!open) return;
    open = false;
    pinned = false;
    list.classList.add('hidden');
    label.setAttribute('aria-expanded', 'false');
  }

  // A mouse leaving the label or the list closes a hover-opened list after a short wait. A pinned list stays.
  const hoverOff = () => { clearTimeout(timer); timer = setTimeout(() => { if (!pinned) close(); }, 180); };
  label.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') { clearTimeout(timer); if (!open) show(false); } });
  label.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hoverOff(); });
  list.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') clearTimeout(timer); });
  list.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hoverOff(); });

  // A tap or click: a shut list opens pinned; a pinned list closes; a hover-opened list stays open and is pinned.
  label.addEventListener('click', () => {
    clearTimeout(timer);
    if (open && pinned) close();
    else if (open) pinned = true;
    else show(true);
  });

  // Escape closes the list. A click anywhere else closes it too (a tap on the label itself is handled above).
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && open) close(); });
  document.addEventListener('pointerdown', (e) => { if (open && !label.contains(e.target) && !list.contains(e.target)) close(); });
  // The list is fixed to the window, so it closes when the tab row scrolls under it, and moves with a resize.
  bar.addEventListener('scroll', close);
  window.addEventListener('resize', () => { if (open) place(); });

  // Every change of the agent list or of one agent's status redraws the label; an open list follows it.
  // ('agents' comes right after each 'agent.update', so one handler covers both.)
  A.on('snapshot', render);
  A.on('agents', render);
  render();
})(window.A);
