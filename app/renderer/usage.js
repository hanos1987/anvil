'use strict';
// Usage and credits from the server's current quota snapshots.
(function (A) {
  const U = (A.usage = { data: null, open: false, strip: null, detail: null, list: null, foot: null, refresh: null });
  const MIN = 60000;
  const HOUR = 60 * MIN;
  const STATE_TEXT = { checking: 'checking', ok: 'ok', stale: 'stale', error: 'error', 'no-api': 'no usage API' };

  // ---- small helpers --------------------------------------------------------------------------------
  const has = (v) => v !== null && v !== undefined;
  const pad = (n) => String(n).padStart(2, '0');
  const hasData = (seg) => (seg.windows || []).length > 0 || !!seg.money || !!seg.local || !!seg.agy;

  // A percent clamped to 0-100, or null when the backend sent none.
  function pctOf(v) {
    return typeof v === 'number' && isFinite(v) ? Math.max(0, Math.min(100, v)) : null;
  }
  const pctText = (v) => (pctOf(v) === null ? '–' : Math.round(pctOf(v)) + '%');

  // The colour a window is drawn in: the backend's severity when it sends one, else the percent
  // (under 70 normal, 70 to 89 warning, 90 and up critical).
  function severityOf(w) {
    if (w.severity) return w.severity;
    const p = pctOf(w.percent) || 0;
    return p >= 90 ? 'critical' : p >= 70 ? 'warning' : 'normal';
  }

  // The full date and time for the panel, e.g. "Wed, 28 Oct, 10:00". Null when there is no usable time.
  function absTime(iso) {
    const t = iso ? Date.parse(iso) : NaN;
    if (isNaN(t)) return null;
    return new Date(t).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  }

  // "3 min ago", "2 h ago", or the full time once it is more than a day old. Null when there is no time.
  function agoText(iso) {
    const t = iso ? Date.parse(iso) : NaN;
    if (isNaN(t)) return null;
    const ms = Date.now() - t;
    if (ms < MIN) return 'just now';
    if (ms < HOUR) return `${Math.floor(ms / MIN)} min ago`;
    if (ms < 24 * HOUR) return `${Math.floor(ms / HOUR)} h ago`;
    return absTime(iso);
  }

  // How often the backend checks a provider, e.g. "5 min" or "1 h".
  function everyText(ms) {
    if (ms < MIN) return Math.round(ms / 1000) + ' s';
    const mins = Math.round(ms / MIN);
    return mins < 60 ? mins + ' min' : Math.round(mins / 60) + ' h';
  }

  // Money as it reads on screen: "$362.47", or "362.47 EUR" for any other currency.
  // Money as text: "$12.00" for USD, "1234 credits" for credits (no decimals), otherwise the amount and the currency code.
  function moneyText(n, cur) {
    if (!has(n)) return '?';
    if (cur === 'credits') return Math.round(Number(n)) + ' credits';
    const v = Number(n).toFixed(2);
    return !cur || cur === 'USD' ? '$' + v : v + ' ' + cur;
  }

  // The money for the strip, short: just the balance, "$362.47". The spend and the used amount are in the panel and the tooltip.
  function moneyBits(m) {
    return m && has(m.balance) ? [moneyText(m.balance, m.currency)] : [];
  }

  // The same money in words, for the panel and the tooltip.
  function moneyLines(m) {
    const out = [];
    if (!m) return out;
    if (has(m.limit)) out.push(`Used ${moneyText(m.used, m.currency)} of ${moneyText(m.limit, m.currency)}`);
    else if (has(m.used)) out.push(`Used ${moneyText(m.used, m.currency)}`);
    if (has(m.balance)) out.push(`Balance ${moneyText(m.balance, m.currency)}`);
    if (has(m.perHour)) out.push(`Spend ${moneyText(m.perHour, m.currency)}/h`);
    return out;
  }

  // Local servers and GPUs in words. Empty when the provider has no local part.
  const gbText = (mib) => (has(mib) ? (mib / 1024).toFixed(1) : '?');
  function localLines(local) {
    if (!local) return [];
    const servers = local.servers || [];
    const out = [];
    if (servers.length) {
      const up = servers.filter((s) => s.up).length;
      out.push(`Servers ${up} of ${servers.length} up: ` + servers.map((s) => `${s.port} ${s.up ? 'up' : 'down'}`).join(', '));
    }
    for (const g of local.gpus || []) {
      const util = has(g.util) ? Math.round(g.util) + '%' : '?';
      out.push(`GPU ${g.index} ${g.name || ''}: util ${util}, memory ${gbText(g.memUsedMiB)} / ${gbText(g.memTotalMiB)} GB`);
    }
    return out;
  }

  // ---- Gemini / Antigravity (agy) helpers -----------------------------------------------------------
  // Compact token count: "0", "420", "1.5k", "12k", "1.2M".
  function formatTokens(n) {
    if (!has(n) || !isFinite(Number(n))) return '0';
    const v = Math.max(0, Number(n));
    if (v < 1000) return String(Math.round(v));
    if (v < 10000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    if (v < 1000000) return Math.round(v / 1000) + 'k';
    return (v / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  }

  // Compact countdown until an ISO reset time: "45s", "23m", "3h42m", "2d4h", or null when expired/missing.
  function countdownText(iso, now = Date.now()) {
    const t = typeof iso === 'string' ? Date.parse(iso) : NaN;
    if (isNaN(t) || t <= now) return null;
    const ms = t - now;
    if (ms < MIN) return Math.max(1, Math.ceil(ms / 1000)) + 's';
    if (ms < HOUR) return Math.ceil(ms / MIN) + 'm';
    if (ms < 24 * HOUR) {
      const h = Math.floor(ms / HOUR);
      const m = Math.floor((ms % HOUR) / MIN);
      return m > 0 ? `${h}h${m}m` : `${h}h`;
    }
    const d = Math.floor(ms / (24 * HOUR));
    const h = Math.floor((ms % (24 * HOUR)) / HOUR);
    return h > 0 ? `${d}d${h}h` : `${d}d`;
  }

  const turnsWord = (n) => {
    const t = Math.round(Number(n) || 0);
    return t === 1 ? '1 turn' : `${t} turns`;
  };

  // The short value for the Gemini strip item: an active 429 countdown when quota-limited, else 5h tokens/turns, else 7d, else "0".
  function agyStripText(agy, now = Date.now()) {
    const cd = agy && agy.resetsAt ? countdownText(agy.resetsAt, now) : null;
    if (cd) return { text: '429 ' + cd, limited: true };
    const w5 = (agy && agy.w5h) || { tokens: 0, turns: 0 };
    const w7 = (agy && agy.w7d) || { tokens: 0, turns: 0 };
    if (w5.tokens > 0) return { text: `${formatTokens(w5.tokens)}/5h`, limited: false };
    if (w5.turns > 0) return { text: `${w5.turns}t/5h`, limited: false };
    if (w7.tokens > 0) return { text: `${formatTokens(w7.tokens)}/7d`, limited: false };
    if (w7.turns > 0) return { text: `${w7.turns}t/7d`, limited: false };
    return { text: '0', limited: false };
  }

  // Gemini / agy usage in words for the tooltip: 5h and 7d totals, Neon/Carbon breakdown, and any active reset countdown.
  function agyLines(agy, now = Date.now()) {
    if (!agy) return [];
    const out = [];
    const w5 = agy.w5h || { tokens: 0, turns: 0 };
    const w7 = agy.w7d || { tokens: 0, turns: 0 };
    out.push(`5h: ${formatTokens(w5.tokens)} tokens · ${turnsWord(w5.turns)}`);
    out.push(`7d: ${formatTokens(w7.tokens)} tokens · ${turnsWord(w7.turns)}`);
    for (const fam of agy.families || []) {
      const f5 = fam.w5h || { tokens: 0, turns: 0 };
      const f7 = fam.w7d || { tokens: 0, turns: 0 };
      const fcd = countdownText(fam.resetsAt, now);
      if (!f7.tokens && !f7.turns && !fcd && fam.id !== 'neon' && fam.id !== 'carbon') continue;
      let row = `${fam.label}: 5h ${formatTokens(f5.tokens)} (${f5.turns}t) · 7d ${formatTokens(f7.tokens)} (${f7.turns}t)`;
      if (fcd) row += ` · resets in ${fcd}`;
      out.push(row);
    }
    const cd = countdownText(agy.resetsAt, now);
    if (cd) {
      const who = agy.quotaFamily ? ` (${agy.quotaFamily})` : '';
      const abs = absTime(agy.resetsAt);
      out.push(`Quota reset${who}: in ${cd}${abs ? ` (${abs})` : ''}`);
    }
    return out;
  }
  U.formatTokens = formatTokens;
  U.countdownText = countdownText;
  U.agyStripText = agyStripText;
  U.agyLines = agyLines;

  // When the numbers were last fetched, and how often the backend checks.
  function whenLine(seg) {
    const parts = [];
    if (seg.fetchedAt) parts.push('updated ' + agoText(seg.fetchedAt));
    else if (seg.checkedAt) parts.push('checked ' + agoText(seg.checkedAt) + ', no numbers yet');
    else parts.push('not checked yet');
    if (seg.intervalMs) parts.push('checks every ' + everyText(seg.intervalMs));
    return parts.join(' · ');
  }

  // Puts a blank text node between the parts, so the text reads "Claude 92%" (the flex gap draws the space).
  const spaced = (kids) => kids.flatMap((k, i) => (i ? [' ', k] : [k]));

  // The windows the strip shows: the 7d window and the Fable 7d window. The 5h window and the other model windows
  // stay in the panel and the tooltip, so the strip stays short.
  const stripWindows = (seg) => (seg.windows || []).filter((w) => w.label === '7d' || w.label === '7d Fable');

  // A short form of an error for the strip: the HTTP code when there is one, else the first words.
  function shortError(err) {
    const m = /HTTP (\d{3})/.exec(err || '');
    if (m) return m[1];
    const text = String(err || 'error');
    return text.length > 24 ? text.slice(0, 23) + '…' : text;
  }

  // The words for a provider with no usage API: "no usage API (opencode free tier)" when the backend says why.
  function noApiLabel(note) {
    const rest = String(note || '').replace('no usage API', '').replace(/·/g, '').trim();
    return 'no usage API' + (rest ? ' (' + rest + ')' : '');
  }

  // The other quota groups of a provider (Gemini's "Claude and GPT models"), one line each: "name: 5h 0% · 7d 3%".
  function otherQuotaLines(seg) {
    return (seg.quotaOther || []).map((g) => `${g.name}: ` + (g.windows || []).map((w) => `${w.label} ${pctText(w.percent)}`).join(' · '));
  }

  // Does this provider show real quota windows (Codex, or Gemini when `agy usage` works)?
  const hasWeekly = (seg) => (seg.windows || []).some((w) => w.label === '7d');

  // The tooltip text for one segment: one line per fact.
  function plainLines(seg) {
    const lines = [seg.name + (seg.plan ? ' · ' + seg.plan : '') + ' · ' + (STATE_TEXT[seg.state] || seg.state)];
    for (const w of seg.windows || []) {
      const cd = QUOTA_IDS.includes(seg.id) ? countdownText(w.resetsAt) : null;
      lines.push(`${w.label} ${pctText(w.percent)} (${severityOf(w)})` + (absTime(w.resetsAt) ? `, resets ${cd ? `in ${cd} (${absTime(w.resetsAt)})` : absTime(w.resetsAt)}` : ''));
    }
    if (seg.limited) lines.push('Limit reached');
    lines.push(...otherQuotaLines(seg), ...agyLines(seg.agy), ...moneyLines(seg.money), ...localLines(seg.local));
    if (seg.note) lines.push(seg.state === 'no-api' ? noApiLabel(seg.note) : seg.note);
    if (seg.error) lines.push('Error: ' + seg.error);
    if (seg.state === 'stale' && seg.fetchedAt) lines.push('Last good data ' + absTime(seg.fetchedAt));
    lines.push(whenLine(seg));
    return lines;
  }

  // ---- the pace dots --------------------------------------------------------------------------------
  // The 7d window's seven dots. The week's allowance is cut into seven equal shares, one per dot, and each dot fills
  // with the used percent that falls in its share. The pace is how much of the week has gone by. A filled dot is green
  // when its share starts on or under the pace; when it starts ahead of the pace it is yellow if the pace gets there
  // before today ends, red if not.
  const WEEK = 7 * 24 * HOUR;
  const DAY = 24 * HOUR;
  const DOTS = 7;
  const SHARE = 100 / DOTS;
  // The colour of a dot's fill, by its state. 'plain' is for a window with no pace to measure.
  const DOT_COLOR = { green: 'var(--green)', yellow: 'var(--amber)', red: 'var(--red)', plain: 'var(--dim)' };

  // A number held between 0 and 1.
  const unit = (v) => Math.max(0, Math.min(1, v));

  // The moment the local day after the one `now` is in begins (its midnight), in ms.
  function endOfDay(now) {
    const d = new Date(now);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  }

  // A span of time in words for the tooltip: "about 5 h", "about half a day", "about a day", "about a day and a half",
  // "about 2 days". Half days are counted, so the words stay rough.
  function durationWords(ms) {
    if (ms < DAY / 4) return `about ${Math.max(1, Math.round(ms / HOUR))} h`;
    const n = Math.max(1, Math.round(ms / (DAY / 2))); // the number of half days
    if (n === 1) return 'about half a day';
    if (n === 2) return 'about a day';
    if (n === 3) return 'about a day and a half';
    if (n % 2 === 0) return `about ${n / 2} days`;
    return `about ${(n - 1) / 2} days and a half`;
  }

  // The seven dots for a 7d window, with the words for the tooltip. `percent` is the used share, `resetsAt` the reset
  // time as an ISO string, `now` the time in ms. The mode is 'none' with no percent yet; 'plain' when there is no usable
  // reset time, or the window has already reset (so the data is old and there is no pace); and 'pace' while the window runs.
  function paceDots(percent, resetsAt, now) {
    const used = pctOf(percent);
    if (used === null) {
      return { mode: 'none', used: null, pace: null, text: 'no usage number yet', dots: Array.from({ length: DOTS }, () => ({ fill: 0, state: 'empty' })) };
    }
    const reset = typeof resetsAt === 'string' ? Date.parse(resetsAt) : NaN;
    // The fill of dot i: how much of its share the used percent reaches, 0 to 100.
    const fillOf = (i) => unit((used - i * SHARE) / SHARE) * 100;
    if (isNaN(reset) || reset <= now) {
      const dots = Array.from({ length: DOTS }, (_, i) => ({ fill: fillOf(i), state: fillOf(i) > 0 ? 'plain' : 'empty' }));
      const why = isNaN(reset) ? 'no reset time' : 'window reset';
      return { mode: 'plain', used, pace: null, text: `${Math.round(used)}% used, ${why}`, dots };
    }
    // The window started a week before it resets; the pace is how far through that week `now` is.
    const start = reset - WEEK;
    const pace = unit((now - start) / WEEK) * 100;
    const dots = [];
    for (let i = 0; i < DOTS; i++) {
      const fill = fillOf(i);
      let state = 'empty';
      if (fill > 0) {
        const at = i * SHARE; // where this dot's share starts, in percent of the week
        if (at <= pace) state = 'green';
        else {
          const reachAt = start + (at / 100) * WEEK; // the moment the pace gets to this dot
          state = reachAt > endOfDay(now) ? 'red' : 'yellow';
        }
      }
      dots.push({ fill, state });
    }
    // The lead is the used share minus the pace, turned into time over the week.
    const lead = (used - pace) / 100 * WEEK;
    const aheadOrBehind = Math.abs(lead) < HOUR ? 'on pace' : `${durationWords(Math.abs(lead))} ${lead > 0 ? 'ahead' : 'behind'}`;
    return { mode: 'pace', used, pace, text: `${Math.round(used)}% used, pace ${Math.round(pace)}%, ${aheadOrBehind}`, dots };
  }
  U.paceDots = paceDots;

  function estimate(window, provider, now = Date.now()) {
    const duration = /^(5h|7d)\b/.exec(window.label || '');
    const reset = Date.parse(window.resetsAt);
    const sample = Date.parse(provider.fetchedAt);
    const interval = provider.intervalMs;
    const used = pctOf(window.percent);
    if (!duration || !Number.isFinite(reset) || !Number.isFinite(sample) ||
        reset <= now || provider.state !== 'ok' || !Number.isFinite(interval) ||
        sample > now || now - sample > interval * 2 || used === null || used < 10 || used >= 100) return null;
    const size = duration[1] === '5h' ? 5 * HOUR : 7 * 24 * HOUR;
    const start = reset - size;
    const elapsed = sample - start;
    if (elapsed < Math.max(15 * MIN, size * .1)) return null;
    const exhaustion = start + elapsed * 100 / used;
    return exhaustion > now && exhaustion < reset ? exhaustion : null;
  }
  U.estimate = estimate;

  function meter(value, critical) {
    const fill = A.el('span');
    fill.style.setProperty('--pct', (pctOf(value) ?? 0) + '%');
    return A.el('span', { class: 'nav-meter' + (critical ? ' nav-critical' : ''), 'aria-hidden': 'true' }, fill);
  }

  function cards(providers) {
    const quotas = [], credits = [], other = [];
    for (const provider of providers) {
      const windows = (provider.windows || []).map(window => ({ provider, window, name: provider.name }));
      const otherQuotas = Array.isArray(provider.quotaOther) ? provider.quotaOther : [];
      for (const group of otherQuotas) {
        for (const window of group.windows || []) windows.push({ provider, window, name: provider.name + ' · ' + group.name });
      }
      if (provider.agy && countdownText(provider.agy.resetsAt)) {
        windows.push({ provider, name: provider.name + (provider.agy.quotaFamily ? ' · ' + provider.agy.quotaFamily : ''),
          window: { label: 'Limit reached', percent: 100, resetsAt: provider.agy.resetsAt, severity: 'critical' } });
      }
      if (provider.limited && !windows.length) windows.push({ provider, name: provider.name, window: { label: 'Limit reached', severity: 'critical' } });
      for (const row of windows) {
        const pct = pctOf(row.window.percent);
        const stale = provider.state === 'stale';
        const exhausted = !stale && (row.window.severity === 'critical' || pct >= 90 || provider.limited === true);
        quotas.push({ ...row, exhausted, stale, forecast: estimate(row.window, provider) });
      }
      if (provider.money || ['credits', 'balance'].includes(provider.kind)) credits.push(provider);
      else if (provider.id !== 'local' && !windows.length) other.push(provider);
    }
    quotas.sort((a, b) =>
      Number(b.exhausted) - Number(a.exhausted) ||
      (a.forecast ?? Infinity) - (b.forecast ?? Infinity) ||
      (pctOf(b.window.percent) ?? -1) - (pctOf(a.window.percent) ?? -1));
    credits.sort((a, b) => (a.money?.balance ?? Infinity) - (b.money?.balance ?? Infinity));
    return { quotas, credits, other };
  }

  function runOutTime(value) {
    const date = new Date(value);
    const hour = date.getHours();
    const part = hour < 5 ? 'overnight' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
    return date.toLocaleDateString([], { weekday: 'long' }) + ' ' + part;
  }

  function quotaRow({ provider, window, name, exhausted, stale, forecast }) {
    const notes = [
      stale ? 'Reading is out of date' : '',
      exhausted ? (provider.limited || pctOf(window.percent) === 100 || window.label === 'Limit reached' ? 'Limit reached' : 'Near the limit') : '',
      forecast ? 'At this pace, runs out ' + runOutTime(forecast) : '',
    ].filter(Boolean);
    return A.el('div', { class: 'nav-quota', dataset: { provider: provider.id } },
      A.el('b', { class: 'nav-quota-label' }, name, A.el('small', { text: window.label || '' })),
      meter(window.percent, exhausted),
      A.el('span', { class: 'nav-fact' + (exhausted ? ' nav-critical' : ''), text: pctOf(window.percent) === null ? '—' : pctText(window.percent) }),
      A.el('span', { class: 'nav-note', text: absTime(window.resetsAt) || 'Not known' }),
      notes.length ? A.el('span', { class: 'nav-extra', text: notes.join(' · ') }) : null);
  }

  function section(title, rows) {
    return rows.length ? A.el('section', { class: 'nav-section' }, A.el('h3', { text: title }), A.el('div', { class: 'nav-table' }, rows)) : null;
  }

  const balanceLow = p => p.state === 'ok' && Number.isFinite(p.money?.balance) && p.money.balance <= 0;
  const bad = p => p.state === 'error' || p.state === 'stale';
  function creditRow(p) {
    const money = p.money;
    const notes = [balanceLow(p) ? 'Out of credits' : '', p.state === 'stale' ? 'Reading is out of date' : p.state === 'error' ? 'Could not check' : ''].filter(Boolean);
    return A.el('div', { class: 'nav-reading' },
      A.el('div', {}, A.el('b', { text: p.name }), notes.length ? A.el('div', { class: 'nav-note', text: notes.join(' · ') }) : null),
      A.el('span', { class: 'nav-fact' + (balanceLow(p) ? ' nav-critical' : ''),
        text: has(money?.balance) ? moneyText(money.balance, money.currency) + ' left' : 'Not known' }));
  }

  function otherRow(p) {
    const extra = p.agy ? agyLines(p.agy).filter(line => !/quota reset/i.test(line)) : [];
    return A.el('div', { class: 'nav-reading' }, A.el('b', { text: p.name }),
      A.el('span', { class: 'nav-note', text: bad(p) ? 'Could not check current usage' : extra.length ? extra.join(' · ') : p.note || 'Usage not known' }));
  }

  function render() {
    if (!U.strip) return;
    const { quotas, credits, other } = cards(U.data?.providers || []);
    const preferences = A.usageShown ? A.usageShown() : [];
    const alertFor = provider => !preferences.length || preferences.includes(provider.id === 'claude2' ? 'claude' : provider.id);
    const warnings = [
      ...quotas.filter(row => (row.exhausted || row.forecast) && alertFor(row.provider)).map(row => row.provider.name),
      ...(U.data?.providers || []).filter(p => p.id !== 'local' && alertFor(p) && (bad(p) || p.limited || balanceLow(p))).map(p => p.name),
    ];
    const needsAttention = [...new Set(warnings)];
    U.strip.classList.toggle('needs-attention', needsAttention.length > 0);
    U.strip.title = needsAttention.length ? 'Usage needs attention: ' + needsAttention.join(', ') : 'Usage and credits';
    if (!U.open) return;
    A.clear(U.list);
    if (!U.data) U.list.append(A.el('p', { class: 'nav-note', text: 'Checking usage…' }));
    const heading = A.el('div', { class: 'nav-quota nav-quota-head' },
      A.el('span', { text: 'Limit' }), A.el('span'), A.el('span', { text: 'Used' }), A.el('span', { text: 'Resets' }));
    for (const item of [
      section('AI usage', quotas.length ? [heading, ...quotas.map(quotaRow)] : []),
      section('Credits', credits.map(creditRow)),
      section('Other usage', other.map(otherRow)),
    ]) if (item) U.list.append(item);
    if (U.data && !U.list.children.length) U.list.append(A.el('p', { class: 'nav-note', text: 'No usage readings yet' }));
    U.foot.textContent = 'Snapshot ' + (absTime(U.data?.updatedAt) || 'time not known');
  }

  U.setOpen = function (open) {
    if (!U.strip) return;
    U.open = open;
    U.strip.setAttribute('aria-expanded', String(open));
    U.detail.classList.toggle('hidden', !open);
    if (open) render();
  };

  async function refresh() {
    U.refresh.disabled = true;
    try {
      const reply = await A.post('/api/usage/refresh');
      if (reply?.providers) { A.state.usage = reply; A.emit('usage'); }
    } catch (error) {
      A.toast('error', 'Could not refresh usage: ' + error.message);
    } finally {
      U.refresh.disabled = false;
    }
  }
  function sync() { U.data = A.state.usage || null; render(); }
  A.on('usage', sync);
  A.on('settings', render);
  A.on('snapshot', () => {
    sync();
    if (!U.data) A.get('/api/usage').then(reply => {
      if (!A.state.usage && reply?.providers) { A.state.usage = reply; A.emit('usage'); }
    }).catch(() => {});
  });
  document.addEventListener('DOMContentLoaded', () => {
    U.strip = A.$('#usage-strip');
    U.detail = A.$('#usage-detail');
    U.detail.classList.add('nav-flyout');
    U.strip.prepend(A.icon('list', 16));
    U.list = A.el('div', { class: 'usage-detail-list' });
    U.foot = A.el('span', { class: 'nav-note' });
    U.refresh = A.el('button', { class: 'btn small', type: 'button', onclick: refresh }, 'Refresh');
    U.detail.append(A.el('div', { class: 'usage-detail-head' }, A.el('b', { class: 'usage-detail-title', text: 'Usage and credits' }),
      A.el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close usage', onclick: () => { U.setOpen(false); U.strip.focus(); } }, A.icon('x', 16))),
    U.list, A.el('div', { class: 'usage-detail-foot' }, U.foot, U.refresh));
    U.strip.addEventListener('click', () => U.setOpen(!U.open));
    document.addEventListener('click', event => {
      if (U.open && !U.detail.contains(event.target) && !U.strip.contains(event.target)) U.setOpen(false);
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && U.open) { U.setOpen(false); U.strip.focus(); }
    });
    sync();
    setInterval(render, 30000);
  });
})(window.A);
