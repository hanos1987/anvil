'use strict';

// Header tools, tab overflow, and the project goals view use the existing app state and routes.
(function (A) {
  const N = (A.navigation = {});
  const text = (tag, value, className = '') => A.el(tag, { text: value, class: className });
  const action = (label, onclick, className = 'btn small') => A.el('button', { type: 'button', class: className, onclick }, label);
  const count = value => Number.isFinite(value) ? value : null;
  function time(value) {
    const millis = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(millis) ? new Date(millis).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'not known';
  }
  function bytes(value) {
    return Number.isFinite(value) ? (value / 1073741824).toLocaleString([], { maximumFractionDigits: 1 }) + ' GiB' : 'Not known';
  }
  function reading(name, value, warn = false) {
    return A.el('div', { class: 'nav-reading' }, text('b', name), text('span', value, 'nav-fact' + (warn ? ' nav-critical' : '')));
  }
  function section(title, children, className = 'nav-table') {
    return A.el('section', { class: 'nav-section' }, text('h3', title), A.el('div', { class: className }, children));
  }

  function systemPanel() {
    const button = A.$('#system-summary-button'), panel = A.$('#system-summary');
    const content = A.el('div', { class: 'usage-detail-list' });
    const foot = A.el('span', { class: 'nav-note' });
    panel.classList.add('nav-flyout');
    button.prepend(A.icon('bolt', 16));
    let snapshot, pending, error;
    const open = () => !panel.classList.contains('hidden');
    function show(value, focus = false) {
      panel.classList.toggle('hidden', !value);
      button.setAttribute('aria-expanded', String(value));
      if (value) { draw(); refresh(); }
      if (focus) button.focus();
    }
    panel.append(A.el('div', { class: 'usage-detail-head' }, text('b', 'System', 'usage-detail-title'),
      A.el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close system', onclick: () => show(false, true) }, A.icon('x', 16))),
    content, A.el('div', { class: 'usage-detail-foot' }, foot));
    function draw() {
      const { cpu, isMemoryLow, mem, temps, gpu, disks, configuredLow } = snapshot || {};
      const cards = gpu?.cards || [];
      const temperature = (temps || []).map(t => t.c).filter(Number.isFinite);
      const hottest = temperature.length ? Math.max(...temperature) : null;
      const heat = hottest !== null && hottest >= 85;
      const gpuHot = cards.some(g => Number.isFinite(g.temp) && g.temp >= 85);
      const storage = [...(disks || [])].sort((a, b) => (a.freePct ?? Infinity) - (b.freePct ?? Infinity));
      const low = new Set(configuredLow || []);
      const pct = value => count(value) === null ? 'Not known' : value + '%';
      const warnings = [
        heat ? 'High temperature' : '', gpuHot ? 'High graphics temperature' : '',
        isMemoryLow ? 'Low memory' : '', low.size ? 'Low space on ' + [...low].join(', ') : '',
      ].filter(Boolean);
      button.classList.toggle('needs-attention', warnings.length > 0);
      button.title = warnings.join(' · ') || 'System';
      if (!open()) return;
      A.clear(content);
      if (error) content.append(text('p', 'System readings could not be refreshed.', 'nav-note'));
      if (!snapshot) {
        if (!error) content.append(text('p', 'Checking system…', 'nav-note'));
        return;
      }
      if (warnings.length) content.append(A.el('p', { class: 'nav-note nav-critical', role: 'status', text: warnings.join(' · ') }));
      content.append(section('Processor and memory', [
        reading('Processor', pct(cpu?.pct) + (cpu?.cores ? ' · ' + cpu.cores + ' threads' : '')),
        reading('Temperature', hottest === null ? 'Not known' : hottest + ' °C', heat),
        reading('Memory', bytes(mem?.available) + ' available of ' + bytes(mem?.total), isMemoryLow),
        reading('Swap', Number.isFinite(mem?.swapTotal) && mem.swapTotal === 0 ? 'Not configured' : bytes(mem?.swapFree) + ' free of ' + bytes(mem?.swapTotal)),
      ], 'nav-system-cards'));
      content.append(section('Graphics cards', cards.length ? cards.map(g => {
        const note = [count(g.util) === null ? null : g.util + '% load',
          Number.isFinite(g.memUsed) && Number.isFinite(g.memTotal) ? bytes(g.memUsed) + ' / ' + bytes(g.memTotal) : null,
          count(g.temp) === null ? null : g.temp + ' °C'].filter(Boolean);
        return reading(g.name || 'GPU ' + g.index, note.join(' · ') || 'Not known', g.temp >= 85);
      }) : [text('p', 'Graphics readings not known', 'nav-reading')]));
      content.append(section('Storage', storage.length ? storage.map(d => reading(d.mount, bytes(d.avail) + ' free · ' + pct(d.freePct), low.has(d.mount)))
        : [text('p', 'Drive readings not known', 'nav-reading')]));
      foot.textContent = 'Snapshot ' + time(snapshot.at);
    }
    function refresh() {
      if (pending) return;
      pending = A.get('/api/system/summary').then(data => { snapshot = data; error = null; })
        .catch(() => { error = true; }).finally(() => { pending = null; draw(); });
    }
    button.addEventListener('click', () => show(!open()));
    document.addEventListener('click', event => {
      if (open() && !button.contains(event.target) && !panel.contains(event.target)) show(false);
    });
    document.addEventListener('keydown', event => { if (open() && event.key === 'Escape') show(false, true); });
    A.on('snapshot', refresh);
    A.on('disk.update', refresh);
    A.on('system.alert', refresh);
    setInterval(() => { if (!document.hidden) refresh(); }, 30000);
  }

  function headerTabs() {
    const bar = A.$('#tabbar'), more = A.$('#tabs-more'), overflow = A.$('#tabs-overflow');
    function close() { overflow.classList.add('hidden'); more.setAttribute('aria-expanded', 'false'); }
    function place() {
      const rect = more.getBoundingClientRect();
      overflow.style.top = rect.bottom + 6 + 'px';
      overflow.style.left = Math.max(8, Math.min(rect.left, innerWidth - overflow.offsetWidth - 8)) + 'px';
    }
    const hidden = () => [...bar.querySelectorAll('.nav-overflow')];
    const compact = () => window.matchMedia('(max-width: 460px)').matches;
    function fit() {
      const tabs = [...bar.querySelectorAll(':scope > .tab:not(.hidden)')];
      if (!tabs.length && !compact()) { more.classList.add('hidden'); close(); return; }
      const available = bar.clientWidth + (more.classList.contains('hidden') ? 0 : more.offsetWidth + 6);
      const gap = 4;
      const widths = tabs.map(tab => Math.ceil(tab.getBoundingClientRect().width) + gap);
      const fits = widths.reduce((sum, width) => sum + width, 0) <= available;
      more.classList.toggle('hidden', fits && !compact());
      let left = bar.clientWidth;
      tabs.forEach((tab, i) => {
        const overflowed = !fits && widths[i] > left;
        tab.classList.toggle('nav-overflow', overflowed);
        tab.setAttribute('aria-hidden', String(overflowed));
        left = overflowed ? 0 : left - widths[i];
      });
      if (!hidden().length && !compact()) close();
      else if (!overflow.classList.contains('hidden')) draw();
    }
    function draw() {
      A.clear(overflow);
      for (const tab of hidden()) {
        const model = A.tabs.map.get(tab.dataset.id);
        if (!model) continue;
        const title = model.tab.name.textContent;
        const status = model.tab.dot?.className.split(' ').find(name => name.startsWith('s-'))?.slice(2);
        const unread = tab.querySelector('.unread-tab-dot:not(.hidden)');
        const label = title + (status === 'working' ? ' · working' : '') + (unread ? ' · unread' : '');
        const openTab = action(label, () => { close(); A.tabs.activate(model.id); });
        if (A.tabs.activeId === model.id) openTab.setAttribute('aria-current', 'page');
        overflow.append(A.el('div', { class: 'nav-overflow-row' }, openTab,
          A.el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close ' + title, onclick: () => A.tabs.close(model.id) }, A.icon('x', 13))));
      }
      if (compact()) overflow.append(action('New tab', event => { event.stopPropagation(); close(); A.tabs.openNewMenu(more); }));
      place();
    }
    more.addEventListener('click', () => {
      if (!overflow.classList.contains('hidden')) { close(); return; }
      overflow.classList.remove('hidden');
      more.setAttribute('aria-expanded','true');
      draw();
      overflow.querySelector('button')?.focus();
    });
    document.addEventListener('click', event => {
      if (!more.contains(event.target) && !overflow.contains(event.target)) close();
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !overflow.classList.contains('hidden')) { close(); more.focus(); }
    });
    const schedule = () => requestAnimationFrame(fit);
    if (window.ResizeObserver) new ResizeObserver(schedule).observe(bar);
    new MutationObserver(schedule).observe(bar, { childList: true, subtree: true, characterData: true });
    A.on('tabs', schedule);
    A.on('pm.unread', schedule);
    window.addEventListener('resize', schedule);
    schedule();
  }

  N.projects = function (container) {
    let data, pending, error;
    const expanded = new Set(), groupFor = new Map();
    const repaint = () => {
      if (container.classList.contains('hidden')) return;
      const before = container.scrollTop;
      A.clear(container);
      if (error) container.append(A.el('p', { class: 'nav-note', role: 'alert', text: error }));
      if (!data) {
        if (!error) container.append(text('p', 'Loading project goals…', 'nav-note'));
        return;
      }
      if (data.issue) container.append(text('p', data.issue, 'nav-note'));
      const projects = [...data.projects].sort((a, b) => Number(b.pinned) - Number(a.pinned));
      for (const project of projects) container.append(projectRow(project));
      container.scrollTop = before;
    };
    async function refresh() {
      if (pending) return;
      pending = true;
      try { data = await A.get('/api/project-bars'); error = ''; }
      catch { error = 'Could not load project goals'; }
      finally { pending = false; repaint(); }
    }
    async function change(project, body) {
      if (pending) return;
      pending = true;
      try { data = await A.post('/api/project-bars', { project, ...body }); error = ''; }
      catch (err) { error = 'Could not save that change: ' + err.message; }
      finally { pending = false; repaint(); }
    }
    function projectRow(project) {
      const goals = project.goals || [];
      const won = goals.filter(goal => goal.status === 'won').length;
      const fill = A.el('span');
      fill.style.setProperty('--pct', (goals.length ? 100 * won / goals.length : 0) + '%');
      const item = A.el('details', { class: 'nav-project' }, A.el('summary', {},
        project.pinned ? A.icon('pin', 13) : null, text('b', project.name),
        text('span', goals.length ? won + ' of ' + goals.length + ' won' : 'No goals set', 'nav-project-total'),
        A.el('span', { class: 'nav-meter', 'aria-hidden': 'true' }, fill)));
      item.open = expanded.has(project.name);
      let body;
      function details() {
        if (body) return;
        body = A.el('div', { class: 'nav-project-body' });
        const groups = [...new Set(goals.map(goal => goal.group))];
        const selected = groups.includes(groupFor.get(project.name)) ? groupFor.get(project.name) : groups[0];
        const group = A.el('select', { class: 'input', 'aria-label': 'Goal group', onchange: event => {
          groupFor.set(project.name, event.target.value); repaint();
        } }, groups.map(name => A.el('option', { value: name, text: name })));
        if (selected) group.value = selected;
        const pin = action(project.pinned ? 'Unpin' : 'Pin', () => change(project.name, { action: 'pin', pinned: !project.pinned }));
        body.append(A.el('div', { class: 'nav-project-tools' }, selected ? group : null, pin),
          A.el('div', { class: 'nav-project-goals' }, goals.filter(goal => goal.group === selected).map(goal => {
            const mark = A.el('input', { type: 'checkbox', onchange: event =>
              change(project.name, { action: 'status', id: goal.id, status: event.target.checked ? 'won' : 'not tested' }) });
            mark.checked = goal.status === 'won';
            return A.el('div', { class: 'nav-goal' }, A.el('label', {}, mark, text('span', goal.name)), text('small', goal.status),
              A.el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Remove goal ' + goal.name,
                onclick: () => change(project.name, { action: 'remove', id: goal.id }) }, A.icon('x', 13)));
          })));
        const input = A.el('input', { class: 'input', type: 'text', placeholder: 'Add a goal', 'aria-label': 'New goal', required: true, maxLength: 350 });
        body.append(A.el('form', { class: 'nav-project-add', onsubmit: event => {
          event.preventDefault(); change(project.name, { action: 'add', title: input.value, group: selected });
        } }, input, A.el('button', { type: 'submit', class: 'btn small' }, 'Add')));
        item.append(body);
      }
      if (item.open) details();
      item.addEventListener('toggle', () => {
        if (!item.isConnected) return;
        if (item.open) { expanded.add(project.name); details(); }
        else expanded.delete(project.name);
      });
      return item;
    }
    return refresh;
  };

  document.addEventListener('DOMContentLoaded', () => {
    const status = document.querySelector('.header-status');
    status.prepend(A.$('#unread-pill'));
    const record = A.$('#rec-btn');
    record.classList.add('nav-record');
    A.$('#sidebar .side-foot').prepend(record);
    systemPanel();
    headerTabs();
  });
})(window.A);
