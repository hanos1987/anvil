'use strict';
// Stand-ins for the first run's AI CLIs and their installers (test/setup.test.js, test/e2e/setup.test.js). No real CLI, account or
// download is touched. makeWorld(root) makes a clean machine in root: home (an empty HOME) and bin (the only folder on PATH). bin
// has links to the few system tools the scripts need and a stand-in curl, whose "download" is a script that puts the stand-in CLI
// in $HOME/.local/bin, as the vendors' installers do. The CLIs keep their state as empty files in $HOME/state:
//   <cli>-in          signed in
//   codex-approved    the device code was typed on the website
//   muse-nolist       muse is signed in but names no models
//   curl-down         the download fails
const fs = require('fs');
const path = require('path');

const TOOLS = ['bash', 'sh', 'env', 'cat', 'cp', 'mkdir', 'chmod', 'touch', 'sleep', 'stty', 'tmux', 'git', 'getent'];
const GOOD_CODE = 'good-code-1';
const LINK = 'https://sign-in.example.test/start';

// Codex's catalog is about 1 MB on one line, with hidden models in it.
const CODEX_CATALOG = JSON.stringify({
  models: [
    { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', supported_in_api: true, base_instructions: 'x'.repeat(1100000) },
    { slug: 'gpt-7-test', display_name: 'GPT-7 <b>Test</b>', visibility: 'list', supported_in_api: true },
    { slug: 'codex-hidden-test', display_name: 'Hidden', visibility: 'hide', supported_in_api: true },
    { slug: '--yolo', display_name: 'Not an id', visibility: 'list', supported_in_api: true },
  ],
});

// A sign-in that shows a link and wants a code pasted back.
const pasteLogin = (cli) => `echo "Open ${LINK} to sign in."
  printf "Paste code here if prompted > "
  read code
  if [ "$code" = "${GOOD_CODE}" ]; then touch "$S/${cli}-in"; echo "Login successful."; exit 0; fi
  echo "Invalid code."; exit 1`;

const clis = (node, repo, files) => ({
  claude: `#!/bin/sh
S="$HOME/state"
if [ "$1 $2" = "auth status" ]; then [ -f "$S/claude-in" ] && { echo '{"loggedIn": true}'; exit 0; }; echo '{"loggedIn": false}'; exit 1; fi
if [ "$1 $2" = "auth login" ]; then
  ${pasteLogin('claude')}
fi
exec "${node}" "${repo}/test/fake-claude.js" "$@"
`,
  codex: `#!/bin/sh
S="$HOME/state"
case "$1 $2" in
"login status") [ -f "$S/codex-in" ] && { echo "Logged in using ChatGPT"; exit 0; }; echo "Not logged in"; exit 1;;
"login --device-auth")
  echo "Open ${LINK} and enter this one-time code:"; echo "  WXYZ-2345"
  while [ ! -f "$S/codex-approved" ]; do sleep 0.1; done
  touch "$S/codex-in"; echo "Successfully logged in"; exit 0;;
"login --with-api-key") echo "$*" > "$S/codex-argv"; read k; printf '%s' "$k" > "$S/codex-key"; touch "$S/codex-in"; exit 0;;
"debug models") cat "${files}/codex-catalog.json"; exit 0;;
esac
exit 2
`,
  agy: `#!/bin/sh
S="$HOME/state"
if [ "$1 $2" = "login --status" ]; then [ -f "$S/agy-in" ] && exit 0; echo "not signed in"; exit 1; fi
if [ "$1 $2" = "login --no-browser" ]; then
  ${pasteLogin('agy')}
fi
if [ "$1" = models ]; then
  [ -f "$S/agy-in" ] || { echo "Please sign in" >&2; exit 1; }
  echo "Available models:"
  echo "gemini-4-neon-high   Gemini 4 Neon (High)"
  echo "gemini-9-test-low    Gemini 9 Test (Low)"
  echo "signed-in as someone"
  exit 0
fi
exit 2
`,
  muse: `#!/bin/sh
S="$HOME/state"
if [ "$1" = login ]; then while [ -f "$S/muse-wait" ]; do sleep 0.1; done; touch "$S/muse-in"; echo "Approved."; exit 0; fi
if [ "$1 $2" = "auth set" ]; then read k; touch "$S/muse-in"; exit 0; fi
if [ "$1 $2" = "exec --list-models" ]; then
  [ -f "$S/muse-in" ] || { echo "cannot list" >&2; exit 1; }
  [ -f "$S/muse-nolist" ] && exit 0
  echo "muse-spark-1.3"; echo "muse-test-9.0"; exit 0
fi
exit 2
`,
});

/** Makes the clean machine in root. Returns { home, bin, state(name) }: state gives the path of a state file. */
function makeWorld(root) {
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const files = path.join(root, 'downloads');
  for (const dir of [path.join(home, 'state'), bin, files]) fs.mkdirSync(dir, { recursive: true });
  for (const tool of TOOLS) {
    const real = ['/usr/local/bin', '/usr/bin', '/bin'].map((dir) => path.join(dir, tool)).find((f) => fs.existsSync(f));
    if (real) fs.symlinkSync(real, path.join(bin, tool));
  }
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  fs.writeFileSync(path.join(files, 'codex-catalog.json'), CODEX_CATALOG);
  for (const [name, body] of Object.entries(clis(process.execPath, path.resolve(__dirname, '..', '..'), files))) {
    fs.writeFileSync(path.join(files, name), body, { mode: 0o755 });
  }
  // The address in the install command decides which CLI is "downloaded".
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh
[ -f "$HOME/state/curl-down" ] && { echo "curl: (6) Could not resolve host" >&2; exit 6; }
case "$*" in
*claude.ai/install.sh) cli=claude;; *chatgpt.com/codex/install.sh) cli=codex;;
*antigravity.google/cli/install.sh) cli=agy;; *dev.meta.ai/install.sh) cli=muse;;
*) echo "curl stand-in: unknown address: $*" >&2; exit 22;;
esac
echo "echo Installing $cli"
echo "mkdir -p \\"\\$HOME/.local/bin\\" && cp '${files}/'$cli \\"\\$HOME/.local/bin/$cli\\""
`, { mode: 0o755 });
  return {
    home,
    bin,
    state: (name) => path.join(home, 'state', name),
    /** Installs a stand-in CLI without its installer: installed already, signed out. */
    install(name) {
      const dir = path.join(home, '.local', 'bin');
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(path.join(files, name), path.join(dir, name));
      fs.chmodSync(path.join(dir, name), 0o755);
    },
  };
}

module.exports = { makeWorld, GOOD_CODE, LINK };
