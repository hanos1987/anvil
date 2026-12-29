'use strict';
// Anvil renderer: the "To do" section at the top of the right panel. It shows the selected project's
// open to-dos (Wrappit's To do list), lets the owner tick one off, add one, and show the finished ones. Without the wrappit
// command on the server (A.extras.wrappit) there are no to-dos, and the section stays hidden.
(function (A) {
  const D = (A.todos = { showDone: false, items: [], project: null });
  let seq = 0; // newest request wins when the project changes quickly

  const selected = () => A.state.projects.find((p) => p.path === A.state.selectedProject) || null;
  const base = (p) => '/api/projects/todos' + (p ? '?project=' + A.enc(p.path) + (D.showDone ? '&all=1' : '') : '');

  D.load = async () => {
    const panel = A.$('#todo-panel');
    const p = selected();
    if (!p || !A.extras.wrappit) { D.project = null; panel.classList.add('hidden'); return; }
    D.project = p.path;
    panel.classList.remove('hidden');
    const my = ++seq;
    try {
      const items = await A.get(base(p));
      if (my !== seq) return;
      D.items = Array.isArray(items) ? items : [];
      D.render();
    } catch (err) {
      if (my !== seq) return;
      D.items = [];
      D.render(err.message);
    }
  };

  D.render = (error) => {
    const list = A.clear(A.$('#todo-list'));
    const p = selected();
    const open = D.items.filter((x) => x.state === 'open');
    const shown = D.showDone ? D.items.filter((x) => x.state === 'open' || x.state === 'done') : open;
    A.$('#todo-title').textContent = p ? `To do · ${open.length}` : 'To do';
    const sd = A.$('#todo-showdone');
    sd.classList.toggle('on', D.showDone);
    sd.setAttribute('aria-pressed', D.showDone ? 'true' : 'false');
    if (error) list.append(A.el('div', { class: 'side-empty', text: 'Could not load the to do list: ' + error }));
    for (const it of shown) {
      const done = it.state === 'done';
      const cb = A.el('input', { type: 'checkbox', 'aria-label': (done ? 'Reopen: ' : 'Mark done: ') + it.title });
      cb.checked = done;
      cb.addEventListener('change', () => D.set(it, done ? 'open' : 'done', cb));
      list.append(A.el('label', { class: 'todo-item' + (done ? ' done' : ''), dataset: { id: String(it.id) } },
        cb, A.el('span', { class: 'todo-text', text: it.title }), it.added ? A.el('span', { class: 'todo-date', text: A.shortDate(it.added) }) : null));
    }
    if (!shown.length && !error) list.append(A.el('div', { class: 'side-empty', text: 'Nothing to do. Add something below.' }));
  };

  D.set = async (item, state, cb) => {
    const p = selected();
    if (!p) return;
    cb.disabled = true;
    try {
      await A.post(`/api/projects/todos/${A.enc(item.id)}`, { project: p.path, state });
      await D.load();
    } catch (err) {
      cb.disabled = false;
      cb.checked = item.state === 'done';
      A.toast('error', 'Could not update the to do: ' + err.message);
    }
  };

  D.add = async (text) => {
    const p = selected();
    if (!p || !text.trim()) return false;
    try {
      await A.post('/api/projects/todos', { project: p.path, text: text.trim() });
      await D.load();
      return true;
    } catch (err) {
      A.toast('error', 'Could not add the to do: ' + err.message);
      return false;
    }
  };

  D.init = () => {
    A.$('#todo-showdone').addEventListener('click', () => { D.showDone = !D.showDone; D.load(); });
    const input = A.$('#todo-input');
    A.$('#todo-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = input.value;
      if (!text.trim()) return;
      input.disabled = true;
      const ok = await D.add(text);
      input.disabled = false;
      if (ok) input.value = '';
      input.focus();
    });
    // Counts change on the backend whenever a to do is touched, and it sends the projects list again.
    A.on('projects', () => { if (D.project) D.load(); });
    A.on('snapshot', () => D.load());
  };
})(window.A);
