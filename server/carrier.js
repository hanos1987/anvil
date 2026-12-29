'use strict';
// Carrier helpers: which carrier (Claude, Claude 2, Codex, Antigravity, opencode or the local model) an agent runs on, and which model an agent started
// without a model gets when the PM is not on Claude. Pure functions: no files, no clock of their own (callers pass the time
// and the usage), so the tests can run them directly. server/settings.js uses carrierOf() to check agents.carrierModels.

// The carrier names and the names the owner reads for them, in the notices.
const CARRIER_LABEL = { claude: 'Claude', claude2: 'Claude 2', codex: 'Codex', muse: 'Muse', agy: 'Antigravity', opencode: 'GLM', local: 'Qwen4 (local)' };

// The usage strip's provider id -> carrier (server/usage.js). Gemini is the strip's name for agy. Claude has no number there.
const CARRIER_OF_PROVIDER = { codex: 'codex', gemini: 'agy' };

// The usage strip's states that do not say anything about the limit (server/pm.js usageLimit skips them too).
const UNKNOWN_STATES = ['error', 'checking', 'no-api'];

// The failover order used when the caller gives none (the same order as the PM failover setting's first three).
const DEFAULT_ORDER = ['claude', 'codex', 'agy'];

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The carrier a model id runs on: 'codex', 'muse', 'agy', 'opencode', 'local' (the local Qwen4 model), 'claude2' (the second Claude
 * account) or 'claude' (every other id). claude2 is its own carrier so an explicit claude2 request is never moved to another
 * carrier because main Claude is out of usage.
 */
function carrierOf(model) {
  const m = typeof model === 'string' ? model : '';
  if (m.startsWith('codex/')) return 'codex';
  if (m.startsWith('muse/')) return 'muse';
  if (m.startsWith('agy/')) return 'agy';
  if (m.startsWith('opencode/')) return 'opencode';
  if (m.startsWith('local/')) return 'local';
  if (m.startsWith('claude2/')) return 'claude2';
  return 'claude';
}

/**
 * The set of carriers that are out of usage now. failoverState: the PM failover's state (pm.failoverState()), read from its
 * `limited` object: carrier -> time (ms) the limit is thought to end; a carrier is limited while that time is still ahead.
 * usageSnapshot: ctx.usage.snapshot(), { providers: [{ id, state, limited, windows: [{ percent }] }] }; a provider is limited
 * when it is flagged limited or one of its windows is at 100% or more. Anything malformed is ignored, so with no usable input
 * the result is an empty Set. Never throws.
 */
function limitedCarriers(failoverState, usageSnapshot, now) {
  const out = new Set();
  try {
    const limited = isPlain(failoverState) && isPlain(failoverState.limited) ? failoverState.limited : {};
    for (const [carrier, until] of Object.entries(limited)) {
      if (!Object.prototype.hasOwnProperty.call(CARRIER_LABEL, carrier)) continue;
      if (Number.isFinite(until) && Number.isFinite(now) && until > now) out.add(carrier);
    }
  } catch {
    // Ignore the failover part; the usage part below still counts.
  }
  try {
    const providers = isPlain(usageSnapshot) && Array.isArray(usageSnapshot.providers) ? usageSnapshot.providers : [];
    for (const p of providers) {
      if (!isPlain(p) || !Object.prototype.hasOwnProperty.call(CARRIER_OF_PROVIDER, p.id)) continue;
      if (UNKNOWN_STATES.includes(p.state)) continue;
      const windows = Array.isArray(p.windows) ? p.windows : [];
      const full = windows.some((w) => isPlain(w) && Number.isFinite(w.percent) && w.percent >= 100);
      if (p.limited === true || full) out.add(CARRIER_OF_PROVIDER[p.id]);
    }
  } catch {
    // A snapshot that cannot be read says nothing about the limit.
  }
  return out;
}

/**
 * The model an agent gets. requested: the model the PM asked for (may be missing or ''). pmModel: the PM's current model.
 * carrierModels: the default model for each carrier that has one, e.g. { codex: 'codex/gpt-6.2-astra', agy: 'agy/gemini-4-neon-high' }.
 * limited: a function (carrier) -> true when that carrier is out of usage. order: the failover carrier order, e.g. ['claude', 'codex', 'agy'].
 * Returns { model, note }. model null means "the caller's settings default" (Claude). note is text for the owner, or null when nothing
 * was swapped. Rules: a requested model on a carrier with usage keeps; a requested model on a limited carrier moves to the first
 * usable carrier in order; with no model asked, the PM's carrier is used, or the next usable carrier when it is limited;
 * when nothing is usable, the requested model (or null) is returned. Never throws.
 */
function agentModelFor(opts) {
  const o = isPlain(opts) ? opts : {};
  const asked = typeof o.requested === 'string' && o.requested !== '' ? o.requested : null;
  try {
    const { pmModel, carrierModels, limited, order } = o;
    const isLimited = typeof limited === 'function' ? (c) => limited(c) === true : () => false;
    const defaults = isPlain(carrierModels) ? carrierModels : {};
    const list = Array.isArray(order) && order.length ? order : DEFAULT_ORDER;

    // The first carrier in the order that is not limited and has a model: claude's is null (the settings default).
    // The local model is never a fallback target: a worker or a moved agent never lands on it.
    const firstUsable = () => {
      for (const c of list) {
        if (typeof c !== 'string' || c === 'local' || isLimited(c)) continue;
        if (c === 'claude') return { model: null, carrier: c };
        if (typeof defaults[c] === 'string' && defaults[c]) return { model: defaults[c], carrier: c };
      }
      return null;
    };
    const nameOf = (model) => (model === null ? 'the default Claude model' : model);

    if (asked) {
      const carrier = carrierOf(asked);
      if (!isLimited(carrier)) return { model: asked, note: null };
      const hit = firstUsable();
      if (!hit) return { model: asked, note: null };
      return {
        model: hit.model,
        note: `${CARRIER_LABEL[carrier]} is out of usage, so this agent runs on ${nameOf(hit.model)} instead of ${asked}`,
      };
    }

    const pm = typeof pmModel === 'string' ? pmModel : '';
    const carrier = carrierOf(pm);
    // Claude, Claude 2, Muse, opencode and the local model take the settings default; codex and agy take their carrier model.
    // Claude 2 is never picked on its own, and a PM on it gets the same default a PM on Claude gets. A PM on the local
    // model keeps its own model (the local model is never out of usage, so no note is made).
    if (!isLimited(carrier)) {
      if (carrier === 'claude' || carrier === 'claude2' || carrier === 'muse' || carrier === 'opencode' || carrier === 'local') return { model: null, note: null };
      if (typeof defaults[carrier] === 'string' && defaults[carrier]) return { model: defaults[carrier], note: null };
    }
    const hit = firstUsable();
    if (!hit) return { model: null, note: null };
    if (!isLimited(carrier)) return { model: hit.model, note: null };
    return {
      model: hit.model,
      note: `${CARRIER_LABEL[carrier]} is out of usage, so this agent runs on ${nameOf(hit.model)} instead of ${pm}`,
    };
  } catch {
    return { model: asked, note: null };
  }
}

module.exports = { carrierOf, agentModelFor, limitedCarriers, CARRIER_LABEL };
