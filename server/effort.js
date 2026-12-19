'use strict';
// Thinking effort for the claude runs Anvil starts (the PM and the agents). Claude Code takes --effort low|medium|high|xhigh|max.
// Every claude model takes all five, Fable included. Fable models default to low when no effort is given. Other claude
// models get no flag unless an effort is asked for. opencode and agy models take no effort at all. Codex models take
// low, medium, high and xhigh (-c model_reasoning_effort) and run at high unless an effort is set.

// The efforts Anvil accepts from the API, the MCP tools and the page, for every claude model.
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// True for any Fable model (claude-fable-5-1, claude-fable-5-2 and later).
const isFable = (model) => /fable/i.test(String(model || ''));

// True for an opencode model (they have no thinking effort).
const isOpencode = (model) => String(model || '').startsWith('opencode/');

// True for an agy model (Antigravity CLI, the "agy/" ids in settings; no effort flag is passed to agy).
const isAgy = (model) => String(model || '').startsWith('agy/');

// True for a Codex model (the "codex/" ids in settings; the id after the prefix is the Codex model slug).
const isCodex = (model) => String(model || '').startsWith('codex/');

// True for a Muse model (the "muse/" ids in settings; the id after the prefix is the Muse model id).
const isMuse = (model) => String(model || '').startsWith('muse/');

// True for a second Claude account model ("claude2/<claude model>"): the same claude CLI, run with CLAUDE_CONFIG_DIR set to the
// second account's folder. Only chosen by hand; nothing switches to or from it on its own.
const isClaude2 = (model) => String(model || '').startsWith('claude2/');

// The model id the claude CLI gets: the "claude2/" prefix taken off, any other id unchanged.
const cliModel = (model) => String(model || '').replace(/^claude2\//, '');

// The env for a claude run: the base env, with CLAUDE_CONFIG_DIR set to the second account's folder for a claude2 model and
// removed for every other model, so a claude run never picks up the second account by accident. Returns a new object.
function claudeEnvFor(model, base, claude2Dir) {
  const env = { ...base };
  delete env.CLAUDE_CONFIG_DIR;
  if (isClaude2(model)) env.CLAUDE_CONFIG_DIR = claude2Dir;
  return env;
}

// The Codex reasoning efforts, and the one used when none is set.
const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const CODEX_DEFAULT_EFFORT = 'high';

// The Muse efforts (muse exec --reasoning-effort takes these and more). With none set, no flag is passed and Muse uses its own default.
const MUSE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// Checks an effort from the API, MCP or page. Undefined, null and '' mean no choice (null). Otherwise it must be one of
// EFFORTS, or a 400. The model is passed by the callers but does not change the answer, since every claude model takes all five.
function cleanEffort(value, model = null) {
  if (value === undefined || value === null || value === '') return null;
  if (EFFORTS.includes(value)) return value;
  throw Object.assign(new Error('effort must be low, medium, high, xhigh or max'), { status: 400 });
}

// The effort to pass to claude for a model, or null for no --effort flag. A Fable model gets the requested effort, or low
// when none is set or the one set is not a valid effort (this never throws, so a bad saved value cannot stop a launch).
function effortFor(model, requested) {
  if (isOpencode(model) || isAgy(model)) return null;
  // Codex: the requested effort when Codex takes it ("max" is the nearest, xhigh), else high. Never throws.
  if (isCodex(model)) {
    const asked = requested === 'max' ? 'xhigh' : requested;
    return CODEX_EFFORTS.includes(asked) ? asked : CODEX_DEFAULT_EFFORT;
  }
  // Muse: the requested effort when it is one Muse takes, else none (Muse's default). Never throws.
  if (isMuse(model)) return MUSE_EFFORTS.includes(requested) ? requested : null;
  // Claude 2 models take the same efforts as Claude ones (Fable's default is low, the same as on the main account).
  if (isFable(model)) {
    try {
      return cleanEffort(requested, model) || 'low';
    } catch (e) {
      return 'low';
    }
  }
  try {
    return cleanEffort(requested, model);
  } catch (e) {
    return null;
  }
}

module.exports = { isFable, isOpencode, isAgy, isCodex, isMuse, isClaude2, cliModel, claudeEnvFor, EFFORTS, CODEX_EFFORTS, MUSE_EFFORTS, cleanEffort, effortFor };
