'use strict';
// The local settings file: the owner's own values, kept on this machine and not in the code. The file is JSON, at
// ANVIL_LOCAL_FILE or /etc/anvil/local.json (on Windows %LOCALAPPDATA%\Anvil\local.json). A fresh install has no file, so every value here falls back to a neutral default.
// Keys: env (ANVIL_ settings, used only where the real environment does not set them), ownerName (the name the PM and the
// labels use), promptsDir (the folder of the owner's prompt notes, see prompt-template.js), settingsDefaults (the defaults
// of the settings, under the code defaults in settings.js), ownerPronouns (the owner's subject, object and possessive words,
// he/him/his or she/her/her, for the prompt placeholders; they/them/their when not set). Keys starting with "_" are comments and are ignored.
const fs = require('fs');
const path = require('path');
const { PATHS } = require('./paths');

const DEFAULT_FILE = PATHS.localFile;
const DEFAULT_PROMPTS_DIR = PATHS.promptsDir;
const KEYS = ['env', 'ownerName', 'promptsDir', 'settingsDefaults', 'ownerPronouns'];
const NAME_MAX = 60;
const PRONOUN_KEYS = ['subject', 'object', 'possessive'];
const DEFAULT_PRONOUNS = { subject: 'they', object: 'them', possessive: 'their' };

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** The path of the local file: ANVIL_LOCAL_FILE, else the default. */
function file(env = process.env) {
  return env.ANVIL_LOCAL_FILE || DEFAULT_FILE;
}

// Checks the parsed file. Throws an Error that names the file and the bad key or value.
function check(data, name) {
  const bad = (why) => new Error(`${name}: ${why}`);
  if (!isObject(data)) throw bad('the top level must be an object');
  for (const key of Object.keys(data)) {
    if (!key.startsWith('_') && !KEYS.includes(key)) throw bad(`unknown key "${key}"`);
  }
  if (data.env !== undefined) {
    if (!isObject(data.env)) throw bad('"env" must be an object');
    for (const [key, value] of Object.entries(data.env)) {
      if (!key.startsWith('ANVIL_')) throw bad(`env key "${key}" must start with ANVIL_`);
      if (!['string', 'number', 'boolean'].includes(typeof value)) throw bad(`env value for "${key}" must be a string, number or boolean`);
    }
  }
  if (data.ownerName !== undefined) {
    const n = data.ownerName;
    if (typeof n !== 'string' || !n.trim() || n !== n.trim() || n.length > NAME_MAX) {
      throw bad(`"ownerName" must be a trimmed name of 1 to ${NAME_MAX} characters`);
    }
  }
  if (data.promptsDir !== undefined && (typeof data.promptsDir !== 'string' || !path.isAbsolute(data.promptsDir))) {
    throw bad('"promptsDir" must be an absolute path');
  }
  if (data.settingsDefaults !== undefined && !isObject(data.settingsDefaults)) throw bad('"settingsDefaults" must be an object');
  if (data.ownerPronouns !== undefined) {
    if (!isObject(data.ownerPronouns)) throw bad('"ownerPronouns" must be an object');
    for (const [key, value] of Object.entries(data.ownerPronouns)) {
      if (!PRONOUN_KEYS.includes(key)) throw bad(`ownerPronouns key "${key}" must be subject, object or possessive`);
      if (typeof value !== 'string' || !/^[a-z]{1,20}$/.test(value)) throw bad(`ownerPronouns "${key}" must be one lowercase word`);
    }
  }
  return data;
}

/**
 * The parsed and checked local file. A missing file gives {}. Bad JSON or a bad value throws, and the message names the file.
 */
function read(env = process.env) {
  const name = file(env);
  let text;
  try {
    text = fs.readFileSync(name, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`${name} is not valid JSON: ${err.message}`);
  }
  return check(data, name);
}

/**
 * Copies the file's env block into env, for each key the real environment does not set already. Called once, first thing,
 * by server/index.js and bin/anvil-mcp.
 */
function applyEnv(env = process.env) {
  const block = read(env).env || {};
  for (const [key, value] of Object.entries(block)) {
    if (env[key] === undefined) env[key] = String(value);
  }
  return env;
}

/** The settings defaults from the file, or {}. server/settings.js merges them over its code defaults. */
function settingsDefaults(env = process.env) {
  return read(env).settingsDefaults || {};
}

// The name the settings hold (settings.owner.name), kept here by server/settings.js: local.js cannot read the settings itself.
let savedOwnerName = null;

/** Called by server/settings.js with the saved owner name ('' or null when none). */
function rememberOwnerName(name) {
  savedOwnerName = typeof name === 'string' && name.trim() ? name.trim() : null;
}

// The owner's name as given: ANVIL_OWNER_NAME, then the local file, then the settings (settings.owner.name), or null when none sets one.
function givenName(env) {
  const fromEnv = typeof env.ANVIL_OWNER_NAME === 'string' ? env.ANVIL_OWNER_NAME.trim() : '';
  return fromEnv || read(env).ownerName || savedOwnerName || null;
}

/** The owner's name for sentences: the name given in the settings, or "the owner" when no name is set. */
function ownerName(env = process.env) {
  return givenName(env) || 'the owner';
}

/**
 * The owner's name as a vocative, for a sentence that starts with it ("Okay, Sam, on it."): ", Sam" when a name is set, or
 * "" when none is set, so the sentence reads "Okay, on it." instead of "Okay, the owner, on it.".
 */
function ownerVocative(env = process.env) {
  const name = givenName(env);
  return name ? `, ${name}` : '';
}

/** The owner's name for labels: the name given in the settings, or "Owner" when no name is set. */
function ownerLabel(env = process.env) {
  return givenName(env) || 'Owner';
}

/** The folder of the owner's prompt notes: ANVIL_PROMPTS_DIR, then the file, then /etc/anvil/prompts. */
function promptsDir(env = process.env) {
  return env.ANVIL_PROMPTS_DIR || read(env).promptsDir || DEFAULT_PROMPTS_DIR;
}

/** The owner's pronouns for the prompts: { subject, object, possessive } from the file, else they/them/their for any missing one. */
function ownerPronouns(env = process.env) {
  return { ...DEFAULT_PRONOUNS, ...(read(env).ownerPronouns || {}) };
}

module.exports = { file, read, applyEnv, settingsDefaults, ownerName, ownerLabel, ownerVocative, promptsDir, ownerPronouns, rememberOwnerName };
