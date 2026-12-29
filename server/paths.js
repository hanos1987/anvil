'use strict';
// Where Anvil keeps its files on each system. Linux and macOS: /etc/anvil, /var/lib/anvil and /run/anvil. Windows has none of
// those: everything is under %LOCALAPPDATA%\Anvil, which scripts/install.ps1 makes readable by this user only.
const os = require('os');
const path = require('path');

/** The default places for the given environment and platform. */
function paths(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const { join } = path.win32;
    const root = join(env.LOCALAPPDATA || join(env.USERPROFILE || os.homedir(), 'AppData', 'Local'), 'Anvil');
    return {
      root,
      config: root,
      data: join(root, 'data'),
      tokenFile: join(root, 'token'),
      clientTokenFile: join(root, 'client-token'),
      localFile: join(root, 'local.json'),
      promptsDir: join(root, 'prompts'),
      webFile: join(root, 'web.json'),
      run: join(root, 'run'),
      socket: join(root, 'run', 'tmux.sock'),
      logs: join(root, 'logs'),
      models: join(root, 'models'),
      installFile: join(root, 'install.json'), // written by scripts/install.ps1
    };
  }
  return {
    root: '/var/lib/anvil',
    config: '/etc/anvil',
    data: '/var/lib/anvil',
    tokenFile: '/etc/anvil/token',
    clientTokenFile: '/etc/anvil/client-token',
    localFile: '/etc/anvil/local.json',
    promptsDir: '/etc/anvil/prompts',
    webFile: '/etc/anvil/web.json',
    run: '/run/anvil',
    socket: '/run/anvil/tmux.sock',
    logs: null, // journalctl has them
    models: '/opt/anvil-models',
    installFile: null,
  };
}

module.exports = { paths, PATHS: paths() };
