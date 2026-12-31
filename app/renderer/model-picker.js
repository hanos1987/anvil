'use strict';

(function (A) {
  const MP = (A.modelPicker = {});
  const GROUPS = [['claude','Claude'], ['claude2','Claude 2'], ['codex','Codex'], ['gemini','Gemini'], ['local','On this PC'], ['muse','Muse'], ['opencode','OpenCode']];
  const EFFORT = [['','Default'], ['low','Low'], ['medium','Medium'], ['high','High'], ['xhigh','XHigh'], ['max','Max']];
  const carrier = id => id.includes('/') ? id.split('/')[0].replace(/^agy$/, 'gemini') : 'claude';
  const variant = id => carrier(id) === 'gemini' ? /-(low|medium|high|xhigh)$/.exec(id)?.[1] : null;
  const base = id => variant(id) ? id.slice(0, -variant(id).length - 1) : id;
  const levelLabel = id => EFFORT.find(([value]) => value === id)?.[1] || id;
  const labelFor = (select, id) => [...select.options].find(item => item.value === id)?.label || id;
  const label = (select, id) => labelFor(select, id).replace(/ \((?:Codex|Muse|opencode|local|High|Medium|Low|XHigh)\)$| · Claude 2$/g,'');
  function levels(id) {
    const group = carrier(id);
    if (['gemini','opencode','local'].includes(group)) return [];
    return group === 'codex' ? EFFORT.slice(0, -1) : EFFORT;
  }
  const savedKey = id => 'modelEffort.' + base(id);
  MP.remember = (id, effort) => { if (id) A.local.set(savedKey(id), effort); };
  MP.saved = (id, fallback = '') => A.local.get(savedKey(id), fallback);
  MP.levels = levels;
  MP.variant = variant;

  MP.attach = function (select, { effort, onPick, available, above = false, showEffort = false } = {}) {
    const title = select.getAttribute('aria-label') || 'Model';
    const button = A.el('button', { class: 'model-select model-picker-button', type: 'button', 'aria-label': title,
      'aria-expanded': 'false', 'aria-haspopup': 'dialog' });
    const wrap = A.el('span', { class: 'model-picker-wrap' }, select, button);
    select.classList.add('model-picker-native');
    const panel = A.el('div', { class: 'usage-detail nav-model-panel', role: 'dialog', 'aria-label': 'Choose model' });
    let list;
    const open = () => panel.isConnected;
    const opts = () => [...select.options].filter(item => !item.hidden && item.value && (!available || available(item.value)));
    const variantsFor = id => opts().filter(item => base(item.value) === base(id) && variant(item.value));
    function close(focus = false) {
      panel.remove();
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', place);
      button.setAttribute('aria-expanded', 'false');
      if (focus) button.focus();
    }
    function refresh() {
      const id = select.value;
      const chosen = variant(id) || (showEffort ? MP.saved(id) : '');
      const name = label(select,id) || 'Choose model';
      button.replaceChildren(name + (chosen && !effort ? ' · ' + levelLabel(chosen) : ''));
      button.disabled = select.disabled;
      button.classList.toggle('hidden', select.classList.contains('hidden'));
      if (effort && !select.classList.contains('hidden')) {
        const choices = variantsFor(id);
        if (choices.length) {
          effort.replaceChildren(...choices.map(option => A.el('option', { value: option.value, text: levelLabel(variant(option.value)) })));
          effort.value = id;
          effort.classList.remove('hidden');
        }
      }
      if (button.disabled || button.classList.contains('hidden')) close();
    }
    function choose(id, value) {
      if (value !== undefined) MP.remember(id, value);
      const variants = variantsFor(id);
      if (variants.length) id = variants.find(item => variant(item.value) === MP.saved(id))?.value || id;
      select.value = id;
      if (onPick) onPick(id, value);
      else select.dispatchEvent(new Event('change', { bubbles: true }));
      refresh();
      close(true);
    }
    const severity = name => {
      const data = A.state.usage?.providers?.find(item => item.id === name);
      const windows = (data?.windows || []).filter(w => Number.isFinite(w.percent));
      const weekly = windows.find(w => w.label === '7d') || windows[0];
      const exhausted = data?.state === 'ok' && (!!data.limited || weekly?.percent >= 100 ||
        (name === 'gemini' && (data.windows || []).length === 0 && Date.parse(data.agy?.resetsAt) > Date.now()));
      return { value: weekly?.percent, exhausted, stale: data?.state === 'stale' };
    };
    function row(id, exhausted) {
      const values = variantsFor(id);
      const choices = values.length ? values.map(item => [variant(item.value), levelLabel(variant(item.value))]) : levels(id);
      const selector = choices.length && (effort || showEffort || values.length) ? A.el('select', {
        class: 'model-select', 'aria-label': label(select,id) + ' effort', disabled: exhausted,
      }, choices.map(([value, name]) => A.el('option', { value, text: name }))) : null;
      if (selector) {
        const preferred = MP.saved(id, variant(select.value) || (select.value === id ? effort?.value : '') || (choices[0]?.[0] || ''));
        selector.value = choices.some(([value]) => value === preferred) ? preferred : choices[0][0];
        selector.addEventListener('change', () => {
          MP.remember(id, selector.value);
          if (base(select.value) === base(id)) choose(id, selector.value);
        });
      }
      return A.el('div', { class: 'nav-model-row' },
        A.el('button', { type: 'button', class: 'btn small' + (base(select.value) === base(id) ? ' selected' : ''), disabled: exhausted,
          onclick: () => choose(id, selector?.value), text: label(select,id) }), selector);
    }
    function heading(id, name) {
      const { value, exhausted, stale } = severity(id);
      const fill = A.el('span');
      fill.style.setProperty('--pct', (exhausted ? 100 : Number.isFinite(value) ? Math.max(0, Math.min(100,value)) : 0) + '%');
      const quota = exhausted ? 'Limit reached' : id === 'local' ? 'No plan limit' :
        typeof value === 'number' ? Math.round(value) + '% used' + (stale ? ' · old' : '') : 'Usage not known';
      return A.el('div', { class: 'nav-model-head' }, A.el('b', { text: name }),
        A.el('span', { class: 'nav-meter' + (exhausted ? ' nav-critical' : ''), 'aria-hidden': 'true' }, fill),
        A.el('small', { class: exhausted ? 'nav-critical' : '', text: quota }));
    }
    function order(a, b) {
      const version = id => (/\b\d+(?:\.\d+)?\b/.exec(label(select,id))?.[0] || '0').split('.').map(Number);
      const [am, an = 0] = version(a), [bm,bn = 0] = version(b);
      return bm - am || bn - an;
    }
    function draw() {
      A.clear(panel);
      list = A.el('div', { class: 'usage-detail-list nav-model-list' });
      panel.append(A.el('div', { class: 'usage-detail-head' }, A.el('b', { class: 'usage-detail-title', text: 'Choose model' }),
        A.el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close model chooser', onclick: () => close(true) }, A.icon('x', 16))), list);
      const models = [...new Map(opts().map(item => [base(item.value),item.value])).values()];
      for (const [id, name] of GROUPS) {
        const items = models.filter(item => carrier(item) === id).sort(order);
        if (!items.length) continue;
        const exhausted = severity(id).exhausted;
        const shown = items.slice(0,id === 'claude' || id === 'gemini' ? 2 : 1);
        const active = items.find(item => base(item) === base(select.value));
        if (active && !shown.includes(active)) shown.push(active);
        const older = items.filter(item => !shown.includes(item));
        list.append(A.el('section', { class: 'nav-model-group' }, heading(id,name),
          shown.map(item => row(item,exhausted)),
          older.length ? A.el('details', { class: 'nav-model-more' }, A.el('summary', { text: 'More models' }), older.map(item => row(item,exhausted))) : null));
      }
    }
    function place() {
      if (!open()) return;
      const rect = button.getBoundingClientRect();
      panel.style.left = Math.max(8, Math.min(rect.right - panel.offsetWidth, innerWidth - panel.offsetWidth - 8)) + 'px';
      const before = rect.top - 12, after = innerHeight - rect.bottom - 12;
      const useAbove = above || (after < 255 && before > after);
      const space = useAbove ? before : after;
      panel.style.maxHeight = Math.max(90, space) + 'px';
      panel.style.top = useAbove ? Math.max(6, rect.top - panel.offsetHeight - 6) + 'px' : rect.bottom + 6 + 'px';
    }
    const outside = event => { if (!wrap.contains(event.target) && !panel.contains(event.target)) close(); };
    const escape = event => { if (event.key === 'Escape') close(true); };
    button.addEventListener('click', () => {
      if (open()) return close(true);
      draw();
      document.body.append(panel);
      button.setAttribute('aria-expanded','true');
      document.addEventListener('pointerdown', outside);
      document.addEventListener('keydown', escape);
      window.addEventListener('resize', place);
      place();
      panel.querySelector('button').focus();
    });
    const observer = new MutationObserver(refresh);
    observer.observe(select, { attributes: true, childList: true, subtree: true });
    select.addEventListener('change', refresh);
    refresh();
    return { node: wrap, refresh };
  };
})(window.A);
