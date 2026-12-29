'use strict';
// The optional parts this machine has. What is missing is left out of the page, the PM's tools and the model lists:
//   local    the local Qwen4 model (its file, its server and its card are all set, see server/config.js localModel)
//   claude2  a second Claude account that is signed in
//   opencode the opencode program, which the opencode/ models run on
//   wrappit  the wrappit command (to-do lists, and doc pages on the web)
//   desktop  computer use can work here (config.desktopOn: ANVIL_DESKTOP=on, running as root, a desktop user)
// The page gets them in the snapshot; bin/anvil-mcp gets the names in ANVIL_EXTRAS, set in the PM's MCP config.
const fs = require('fs');
const path = require('path');
const { claude2SignedIn } = require('./config');

/** Whether a program can be run: a path that exists, or a name found on the PATH of env. */
function hasProgram(name, env) {
  const files = name.includes('/') ? [name] : String(env.PATH || process.env.PATH || '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, name));
  return files.some((file) => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

/** The optional parts as { local, claude2, opencode, wrappit, desktop }, looked up again on every call, so one added later shows without a restart. */
function extras(config) {
  return {
    local: !!(config.localModel && config.localModel.configured),
    claude2: claude2SignedIn(config.claude2Dir),
    opencode: hasProgram(config.opencodeBin || 'opencode', config.env || process.env),
    wrappit: hasProgram('wrappit', config.env || process.env),
    desktop: !!config.desktopOn,
  };
}

/** The ANVIL_EXTRAS text for the MCP server: the names of the parts this machine has, e.g. "local,wrappit". */
function extrasText(config) {
  return Object.entries(extras(config)).filter(([, on]) => on).map(([name]) => name).join(',');
}

module.exports = { extras, extrasText, hasProgram };
