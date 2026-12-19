'use strict';
// Anvil renderer: the AI usage strip, in the top bar. Claude's weekly window (and Fable's) is drawn in full, first.
// Codex and Gemini follow as short items with their weekly percent. Every other provider is a short item after them
// (its balance or error), and each local GPU is its own short item.
// The items that do not fit the strip's width are hidden, and a "+N more" chip counts them.
// Click the strip (or press Enter on it) for the full panel: every window with its reset time, the money, the
// errors and a Refresh now button. The numbers come from the backend (in the snapshot and in 'usage' messages);
// this file only draws them, and redraws every 30 s so the reset times stay right.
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

  // ---- the strip ------------------------------------------------------------------------------------
  // The small bar meter, filled to the percent. The panel draws it for each window; the strip has none.
  const meter = (p) => A.el('span', { class: 'usage-meter' }, A.el('span', { class: 'usage-fill', style: { width: (p || 0) + '%' } }));

  // The pace dots for the 7d window: one small dot per share of the week, filled by the used percent and coloured by the
  // pace. The text is the tooltip and the label for screen readers.
  function dotsEl(p) {
    const dots = p.dots.map((d) => A.el('span', {
      class: 'usage-dot dot-' + d.state,
      style: d.fill > 0 ? { background: `linear-gradient(to right, ${DOT_COLOR[d.state]} ${d.fill}%, transparent ${d.fill}%)` } : undefined,
    }));
    return A.el('span', { class: 'usage-dots', title: p.text, 'aria-label': p.text }, ...dots);
  }

  // One window on the strip: its percent in its severity colour, e.g. "92%". The Fable window reads "Fable 10%".
  // The 7d window also gets its pace dots after the percent. The class stays on the window, since app.css colours the percent inside it.
  function windowEl(w) {
    const name = w.label === '7d Fable' ? 'Fable ' : '';
    const kids = [A.el('span', { class: 'usage-pct', text: name + pctText(w.percent) })];
    if (w.label === '7d') kids.push(dotsEl(paceDots(w.percent, w.resetsAt, Date.now())));
    return A.el('span', { class: 'usage-win sev-' + severityOf(w) + (w.label === '7d Fable' ? ' usage-fable' : '') }, ...kids);
  }

  // One GPU's core use and memory use as whole percents, '--' when a number is unknown (the % sign is added by the caller).
  function gpuPcts(g) {
    const core = has(g.util) ? String(Math.round(g.util)) : '--';
    const vram = has(g.memUsedMiB) && has(g.memTotalMiB) && g.memTotalMiB > 0 ? String(Math.round(g.memUsedMiB / g.memTotalMiB * 100)) : '--';
    return { core, vram };
  }

  // One GPU in words, for the tooltip: "GPU0 Core 99% | VRAM 63%". '--%' when a number is unknown.
  function gpuText(g) {
    const p = gpuPcts(g);
    return `GPU${g.index} Core ${p.core}% | VRAM ${p.vram}%`;
  }

  // The compact Gemini value on the strip: active 429 countdown in critical colour, else rolling tokens/turns.
  function agyValueEl(agy) {
    const s = agyStripText(agy);
    if (s.limited) return A.el('span', { class: 'usage-win sev-critical' }, A.el('span', { class: 'usage-pct', text: s.text }));
    if (s.text !== '0') return A.el('span', { class: 'usage-win sev-normal' }, A.el('span', { class: 'usage-pct', text: s.text }));
    return A.el('span', { class: 'usage-muted', text: s.text });
  }

  // One provider in full: the name, then its 7d and Fable windows with the pace dots. Only Claude's segment is drawn this way.
  // The plan and the full notes are in the tooltip and the panel.
  function segmentEl(seg) {
    const kids = [A.el('span', { class: 'usage-name', text: seg.name })];
    const head = (node) => kids.push(A.el('span', { class: 'usage-sep', text: '·' }), node);
    const muted = (t) => A.el('span', { class: 'usage-muted', text: t });
    if (seg.state === 'no-api') kids.push(muted('n/a'));
    if (seg.state === 'checking' && !hasData(seg)) head(muted('…'));
    if (seg.state === 'error') kids.push(A.el('span', { class: 'usage-err', text: shortError(seg.error) }));
    stripWindows(seg).forEach((w) => kids.push(windowEl(w)));
    if (seg.agy && !stripWindows(seg).length) kids.push(agyValueEl(seg.agy));
    for (const t of moneyBits(seg.money)) kids.push(A.el('span', { class: 'usage-money', text: t }));
    if (seg.state === 'stale') kids.push(A.el('span', { class: 'usage-tag', text: 'stale' }));
    return A.el('span', {
      class: 'usage-seg' + (seg.state === 'stale' ? ' stale' : ''), dataset: { provider: seg.id }, title: plainLines(seg).join('\n'),
    }, ...spaced(kids));
  }

  // The short label for a provider on the strip. A provider not listed here keeps its name.
  // Providers whose strip item is a real quota percent, and the order they come in after Claude: Codex, then Gemini.
  const QUOTA_IDS = ['codex', 'gemini'];
  const SHORT_NAME = { openrouter: 'OR', runpod: 'RP', elevenlabs: '11L', deepseek: 'DS', nemotron: 'NEM' };

  // The money balance in a short form: "$362" (no cents), "1234cr" for credits, else the amount and the currency code.
  function compactMoney(m) {
    const n = Math.round(Number(m.balance));
    if (m.currency === 'credits') return n + 'cr';
    return !m.currency || m.currency === 'USD' ? '$' + n : n + ' ' + m.currency;
  }

  // The value of a compact provider: a short error, n/a, the balance, or the first window's percent. '…' while it waits
  // for its first check.
  function shortValue(seg) {
    if (seg.state === 'error') return shortError(seg.error);
    if (seg.state === 'no-api') return 'n/a';
    if (seg.money && has(seg.money.balance)) return compactMoney(seg.money);
    if ((seg.windows || []).length) return pctText(seg.windows[0].percent);
    return '…';
  }

  // The weekly used percent of a quota provider, in its severity colour: "48%". Falls back to the first window.
  function weeklyEl(seg) {
    const w = (seg.windows || []).find((x) => x.label === '7d') || (seg.windows || [])[0];
    return A.el('span', { class: 'usage-win sev-' + severityOf(w) }, A.el('span', { class: 'usage-pct', text: pctText(w.percent) }));
  }

  // One item on the strip in its short form: a label and a value, e.g. "OR $362" or "G0 99/63%". The full text is in the
  // tooltip. A stale item is dimmed, and an error value is drawn in the error colour. `gpu` is the GPU index, for a GPU item.
  function compactItem(seg, label, value, title, gpu) {
    const isErr = seg.state === 'error' && gpu === undefined;
    const data = { provider: seg.id };
    if (gpu !== undefined) data.gpu = String(gpu);
    const kids = [A.el('span', { class: 'usage-name', text: label }), A.el('span', { class: isErr ? 'usage-err' : 'usage-muted', text: value })];
    return A.el('span', {
      class: 'usage-seg usage-compact' + (seg.state === 'stale' ? ' stale' : ''), dataset: data, title,
    }, ...spaced(kids));
  }

  // The short item for one row of the strip: a GPU ("G0 99/63%"), a local provider with no GPUs ("SRV 4/4", servers up),
  // Gemini's local tracker ("Gemini 12k/5h" or "Gemini 429 2h15m"), or a provider ("OR $362").
  function compactFor(item) {
    const { seg, gpu } = item;
    const lines = plainLines(seg).join('\n');
    if (gpu) {
      const p = gpuPcts(gpu);
      return compactItem(seg, 'G' + gpu.index, `${p.core}/${p.vram}%`, gpuText(gpu) + '\n' + lines, gpu.index);
    }
    if (seg.local) {
      const servers = (seg.local.servers || []);
      return compactItem(seg, 'SRV', servers.length ? `${servers.filter((s) => s.up).length}/${servers.length}` : '…', lines);
    }
    if (seg.state === 'error' && QUOTA_IDS.includes(seg.id) && !hasData(seg)) return compactItem(seg, seg.name, 'n/a', lines);
    if (seg.id === 'claude2' && (seg.windows || []).length && seg.state !== 'error') {
      // Account 2's 5h and 7d percents, each in its severity colour: "Claude 2 5h 40% 7d 12%".
      const kids = [A.el('span', { class: 'usage-name', text: 'Claude 2' })];
      for (const w of seg.windows.filter((x) => x.label === '5h' || x.label === '7d')) {
        kids.push(A.el('span', { class: 'usage-win sev-' + severityOf(w) }, A.el('span', { class: 'usage-muted', text: w.label + ' ' }), A.el('span', { class: 'usage-pct', text: pctText(w.percent) })));
      }
      return A.el('span', {
        class: 'usage-seg usage-compact' + (seg.state === 'stale' ? ' stale' : ''), dataset: { provider: seg.id }, title: lines,
      }, ...spaced(kids));
    }
    if ((seg.id === 'codex' || seg.agy) && (seg.windows || []).length && seg.state !== 'error') {
      const kids = [A.el('span', { class: 'usage-name', text: SHORT_NAME[seg.id] || seg.name }), weeklyEl(seg)];
      return A.el('span', {
        class: 'usage-seg usage-compact' + (seg.state === 'stale' ? ' stale' : ''), dataset: { provider: seg.id }, title: lines,
      }, ...spaced(kids));
    }
    if (seg.agy && seg.state !== 'error') {
      const kids = [A.el('span', { class: 'usage-name', text: SHORT_NAME[seg.id] || seg.name }), agyValueEl(seg.agy)];
      return A.el('span', {
        class: 'usage-seg usage-compact' + (seg.state === 'stale' ? ' stale' : ''), dataset: { provider: seg.id }, title: lines,
      }, ...spaced(kids));
    }
    return compactItem(seg, SHORT_NAME[seg.id] || seg.name, shortValue(seg), lines);
  }

  // ---- the detail panel -----------------------------------------------------------------------------
  // A line of text in the panel, muted or in the error colour.
  const line = (text, cls) => A.el('div', { class: 'usage-line ' + (cls || ''), text });

  // One window in the panel: label, a wider meter, the percent and the absolute reset time.
  function windowRow(w) {
    return A.el('div', { class: 'usage-row sev-' + severityOf(w) },
      A.el('span', { class: 'usage-row-label', text: w.label }),
      meter(pctOf(w.percent)),
      A.el('span', { class: 'usage-pct', text: pctText(w.percent) }),
      absTime(w.resetsAt) ? A.el('span', { class: 'usage-muted', text: 'resets ' + absTime(w.resetsAt) }) : null);
  }

  // Rolling 5h/7d and per-family rows for Gemini in the detail panel, matching Claude's row layout.
  // `real` is true when the provider also shows real quota windows, so these rows are labelled as the local tally.
  function agyDetailRows(agy, real) {
    const rows = [];
    const now = Date.now();
    const w5 = agy.w5h || { tokens: 0, turns: 0 };
    const w7 = agy.w7d || { tokens: 0, turns: 0 };
    const share5 = w7.tokens > 0 ? pctOf((w5.tokens / w7.tokens) * 100) : (w5.turns > 0 ? 100 : 0);
    const share7 = w7.tokens > 0 || w7.turns > 0 ? 100 : 0;
    const limited = !!countdownText(agy.resetsAt, now);
    rows.push(A.el('div', { class: 'usage-row sev-' + (limited ? 'critical' : 'normal') },
      A.el('span', { class: 'usage-row-label', text: real ? '5h local' : '5h' }),
      meter(limited ? 100 : share5),
      A.el('span', { class: 'usage-muted', text: `${formatTokens(w5.tokens)} tokens · ${turnsWord(w5.turns)}` })));
    rows.push(A.el('div', { class: 'usage-row sev-normal' },
      A.el('span', { class: 'usage-row-label', text: real ? '7d local' : '7d' }),
      meter(share7),
      A.el('span', { class: 'usage-muted', text: `${formatTokens(w7.tokens)} tokens · ${turnsWord(w7.turns)}` })));
    for (const fam of agy.families || []) {
      const f5 = fam.w5h || { tokens: 0, turns: 0 };
      const f7 = fam.w7d || { tokens: 0, turns: 0 };
      const fcd = countdownText(fam.resetsAt, now);
      if (!f7.tokens && !f7.turns && !fcd && fam.id !== 'neon' && fam.id !== 'carbon') continue;
      const pct = fcd ? 100 : (w7.tokens > 0 ? pctOf((f7.tokens / w7.tokens) * 100) : (f7.turns > 0 ? 100 : 0));
      rows.push(A.el('div', { class: 'usage-row sev-' + (fcd ? 'critical' : 'normal') },
        A.el('span', { class: 'usage-row-label', text: fam.label }),
        meter(pct),
        A.el('span', { class: 'usage-muted', text: `5h ${formatTokens(f5.tokens)} (${f5.turns}t) · 7d ${formatTokens(f7.tokens)} (${f7.turns}t)` }),
        fcd ? A.el('span', { class: 'usage-err', text: `resets in ${fcd}` }) : null));
    }
    const cd = countdownText(agy.resetsAt, now);
    if (cd) {
      const who = agy.quotaFamily ? ` (${agy.quotaFamily})` : '';
      const abs = absTime(agy.resetsAt);
      rows.push(line(`Quota reset${who}: in ${cd}${abs ? ` (${abs})` : ''}`, 'usage-err'));
    }
    return rows;
  }

  // One provider in the panel: name, plan and state, then every window, money, local parts, note, error and the times.
  function detailEl(seg) {
    const agyLimited = !!(seg.agy && countdownText(seg.agy.resetsAt));
    const sec = A.el('section', { class: 'usage-prov', dataset: { provider: seg.id } });
    sec.append(A.el('div', { class: 'usage-prov-head' },
      A.el('span', { class: 'usage-prov-name', text: seg.name }),
      seg.plan ? A.el('span', { class: 'usage-muted', text: seg.plan }) : null,
      A.el('span', { class: 'usage-tag st-' + (agyLimited || seg.limited ? 'error' : seg.state), text: agyLimited ? '429 limit' : seg.limited ? 'limit reached' : (STATE_TEXT[seg.state] || seg.state) })));
    for (const w of seg.windows || []) sec.append(windowRow(w));
    for (const t of otherQuotaLines(seg)) sec.append(line(t));
    if (seg.limited) sec.append(line('Limit reached', 'usage-err'));
    if (seg.agy) for (const r of agyDetailRows(seg.agy, hasWeekly(seg))) sec.append(r);
    for (const t of moneyLines(seg.money)) sec.append(line(t));
    for (const t of localLines(seg.local)) sec.append(line(t));
    if (seg.state === 'no-api' || seg.note) sec.append(line(seg.state === 'no-api' ? noApiLabel(seg.note) : seg.note, 'usage-muted'));
    if (seg.state === 'stale') sec.append(line(`Last good data: ${absTime(seg.fetchedAt) || 'unknown'}. The last check failed, so these numbers may be out of date.`, 'usage-muted'));
    if (seg.error) sec.append(line('Error: ' + seg.error, 'usage-err'));
    if (seg.state === 'checking' && !hasData(seg)) sec.append(line('Waiting for the first check.', 'usage-muted'));
    sec.append(line(whenLine(seg), 'usage-muted usage-when'));
    return sec;
  }

  // ---- drawing --------------------------------------------------------------------------------------
  // The segments the strip shows: the providers the user chose in Settings (A.usageShown, in that order). An id with no
  // segment (the provider has no key or tool here) or an unknown id is skipped.
  function shownSegs(all) {
    const byId = new Map(all.map((s) => [s.id, s]));
    const ids = [...new Set(A.usageShown())];
    // Claude 2 is not in the Settings list: it shows right after Claude whenever Claude is shown and the server sent it.
    const i = ids.indexOf('claude');
    if (i >= 0 && byId.has('claude2') && !ids.includes('claude2')) ids.splice(i + 1, 0, 'claude2');
    return ids.map((id) => byId.get(id)).filter(Boolean);
  }

  // The items the strip draws, in order: Claude's first, then Codex, then Gemini, then the others in the Settings order. A local provider
  // with GPUs is one item per GPU, in index order. Without GPUs it is one item for its servers.
  function itemsOf(segs) {
    const items = [];
    for (const seg of segs) {
      if (seg.local && (seg.local.gpus || []).length) {
        for (const g of [...seg.local.gpus].sort((a, b) => a.index - b.index)) items.push({ seg, gpu: g });
      } else items.push({ seg });
    }
    return items;
  }

  // Redraws the strip (and the panel when it is open) from U.data. Claude's segment is drawn in full and always comes first
  // (it gets the usage-first class, which the 420 px rule reads). Every other item is drawn short. Then fit() hides the items
  // that do not fit, and the +N chip counts them.
  function render() {
    if (!U.strip) return;
    const all = U.data ? U.data.providers || [] : null;
    A.clear(U.strip);
    if (!all) {
      U.strip.append(A.el('span', { class: 'usage-seg usage-first' },
        A.el('span', { class: 'usage-name', text: 'Usage' }), A.el('span', { class: 'usage-sep', text: '·' }), A.el('span', { class: 'usage-muted', text: 'checking…' })));
    } else {
      const segs = shownSegs(all);
      const rank = (s) => (s.id === 'claude' ? 0 : s.id === 'claude2' ? 1 : s.id === 'codex' ? 2 : s.id === 'gemini' ? 3 : 4);
      const ordered = segs.map((s, i) => [s, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map((x) => x[0]);
      itemsOf(ordered).forEach((item, i) => {
        const full = i === 0 && !item.gpu && !item.seg.local;
        const el = full ? segmentEl(item.seg) : compactFor(item);
        if (i === 0) el.classList.add('usage-first');
        U.strip.append(el);
      });
    }
    U.more = A.el('span', { class: 'usage-more', 'aria-hidden': 'true' });
    U.strip.append(U.more);
    markLines();
    fit();
    if (U.open) renderDetail();
  }

  // Shows the "+N more" chip after the last visible item when N items are hidden, and hides it when none are.
  function setMore(n) {
    U.moreN = n;
    const short = U.more.classList.contains('usage-short');
    U.more.textContent = n ? (short ? `+${n}` : `+${n} more`) : '';
    U.more.title = n ? `${n} more: tap for every number` : '';
    U.more.classList.toggle('on', n > 0);
  }

  // True on a phone (820 px wide or less), where the strip has the least room.
  const isPhone = () => window.matchMedia('(max-width: 820px)').matches;

  // Fits the strip to its width, measured in the DOM. Every item is drawn first, then the strip gives up room in this order:
  // 1. While it overflows, the last visible short item (not Claude's) is hidden (usage-off) and the chip counts it.
  //    Claude's 7d window and its pace dots never hide, and Fable's window is kept before any short item.
  // 2. On a phone, when only Claude is left and it still overflows, the word "Claude" is dropped (usage-noname).
  // 3. Still overflowing on a phone: Fable's window is hidden (usage-off) and counted in the chip.
  // 4. Still overflowing: the chip reads "+N" instead of "+N more" (usage-short).
  // A hidden item stays in the DOM, so the item count does not change.
  function fit() {
    if (!U.strip || !U.more) return;
    const segs = [...U.strip.querySelectorAll('.usage-seg')];
    const first = U.strip.querySelector('.usage-first');
    const fable = U.strip.querySelector('.usage-fable');
    for (const el of U.strip.querySelectorAll('.usage-off')) el.classList.remove('usage-off');
    if (first) first.classList.remove('usage-noname');
    U.more.classList.remove('usage-short');
    const over = () => U.strip.scrollWidth > U.strip.clientWidth;
    const fableHidden = () => (fable && fable.classList.contains('usage-off') ? 1 : 0);
    setMore(0);
    let hidden = 0;
    while (over()) {
      const last = segs.filter((el) => !el.classList.contains('usage-off') && el !== first).pop();
      if (!last) break;
      last.classList.add('usage-off');
      setMore(++hidden);
    }
    if (over() && first && first.dataset.provider === 'claude' && isPhone()) {
      first.classList.add('usage-noname');
      if (over() && fable) {
        fable.classList.add('usage-off');
        setMore(hidden + 1);
      }
    }
    if (over()) {
      U.more.classList.add('usage-short');
      setMore(U.moreN);
    }
  }

  // On the desktop the strip can wrap, and each line is centred, so a line's first segment is not at the left edge.
  // Its divider would then stand alone in the middle of the line. After each layout, a segment whose middle is far
  // from the one before it begins a line and gets usage-line-start (app.css drops its divider). Segments on one line
  // share a middle, even when one is a little taller (the stale tag), so the middles are compared, not the tops.
  function markLines() {
    let prev = null;
    for (const el of U.strip.querySelectorAll('.usage-seg')) {
      if (!el.offsetParent) continue;
      const mid = el.offsetTop + el.offsetHeight / 2;
      el.classList.toggle('usage-line-start', prev !== null && Math.abs(mid - prev) > 8);
      prev = mid;
    }
  }

  function renderDetail() {
    A.clear(U.list);
    if (!U.data) U.list.append(A.el('p', { class: 'usage-muted', text: 'Checking usage…' }));
    for (const seg of (U.data && U.data.providers) || []) U.list.append(detailEl(seg));
    U.foot.textContent = U.data && U.data.updatedAt ? 'Server data updated ' + agoText(U.data.updatedAt) : '';
  }

  // Takes the latest usage from the shared state and draws it.
  function sync() {
    U.data = A.state.usage || null;
    render();
  }

  function setOpen(on) {
    U.open = on;
    U.detail.classList.toggle('hidden', !on);
    if (on) renderDetail();
  }

  // Asks the backend to check every provider now, then draws what comes back.
  async function refreshNow() {
    const btn = U.refresh;
    btn.disabled = true;
    btn.textContent = 'Refreshing…';
    try {
      const u = await A.post('/api/usage/refresh');
      if (u && u.providers) { A.state.usage = u; A.emit('usage'); }
    } catch (err) {
      A.toast('error', 'Could not refresh usage: ' + err.message, 5000);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Refresh now';
    }
  }

  // A snapshot without usage (an older backend) is filled in with one GET.
  function fetchOnce() {
    A.get('/api/usage')
      .then((u) => { if (u && u.providers && !A.state.usage) { A.state.usage = u; sync(); } })
      .catch(() => { /* the next snapshot or refresh fills it in */ });
  }

  A.on('snapshot', () => { sync(); if (!A.state.usage) fetchOnce(); });
  A.on('usage', sync);
  // Saving the providers in Settings redraws the strip at once.
  A.on('settings', render);

  document.addEventListener('DOMContentLoaded', () => {
    const strip = A.$('#usage-strip');
    const detail = A.$('#usage-detail');
    U.strip = strip;
    U.detail = detail;
    // The strip's width is the bar's width less the menu and the pill cluster beside it, so it is fitted again when either one
    // changes width, and on a window resize. The fit only changes the strip, so a size change that is not a width change does
    // not refit (that is what made the observer loop before).
    const left = strip.parentElement.querySelector('.top-left');
    let seen = '';
    const onSize = () => {
      const key = strip.parentElement.clientWidth + ',' + (left ? left.clientWidth : 0);
      if (key !== seen) { seen = key; fit(); }
    };
    if (window.ResizeObserver) {
      const watch = new ResizeObserver(() => requestAnimationFrame(onSize));
      watch.observe(strip.parentElement);
      if (left) watch.observe(left);
    }
    window.addEventListener('resize', fit);
    // A web font that loads late changes the widths, so the strip is fitted again once the fonts are in.
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit);
    strip.tabIndex = 0;
    strip.title = 'AI usage. Click for every number.';
    strip.addEventListener('click', () => setOpen(!U.open));
    strip.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(!U.open); }
    });
    U.list = A.el('div', { class: 'usage-detail-list' });
    U.foot = A.el('span', { class: 'usage-muted usage-foot-note' });
    U.refresh = A.el('button', { class: 'btn small', type: 'button', onclick: refreshNow }, 'Refresh now');
    detail.append(
      A.el('div', { class: 'usage-detail-head' },
        A.el('span', { class: 'usage-detail-title', text: 'AI usage' }),
        A.el('button', { class: 'icon-btn', type: 'button', title: 'Close', 'aria-label': 'Close AI usage', onclick: () => setOpen(false) }, A.icon('x', 16))),
      U.list,
      A.el('div', { class: 'usage-detail-foot' }, U.refresh, U.foot));
    // A click anywhere else, or Escape, closes the panel.
    document.addEventListener('click', (e) => { if (U.open && !detail.contains(e.target) && !strip.contains(e.target)) setOpen(false); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && U.open) setOpen(false); });
    sync();
    setInterval(render, 30000);
  });
})(window.A);
