'use strict';
// Which layer runs the agents' terminals: tmux, or Anvil's own holder processes where there is no tmux (Windows). Both give
// the same functions (server/tmux.js, server/sessions-holder.js). ANVIL_SESSIONS=holder picks the holder on Linux too.

const useHolder = (env, platform = process.platform) => platform === 'win32' || env.ANVIL_SESSIONS === 'holder';

function create(ctx) {
  return require(useHolder(ctx.config.env || process.env) ? './sessions-holder' : './tmux').create(ctx);
}

module.exports = { create, useHolder };
