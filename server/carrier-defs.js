'use strict';
// The AI list of the first run: one definition per carrier, and nothing about a carrier anywhere else in the first run. To add
// one, add an entry here. bin/anvil-connect (the terminal tab), server/setup.js (the routes), server/carrier-models.js (its
// models) and the page (app/renderer/setup.js) all read these.
//
//   name         what the list shows
//   pays         who pays for what, in one short line
//   note         one thing to know before the click, or ''
//   firstRun     true: on the first-run list. false: only when the screen is opened again from Settings, under "More"
//   flow         'terminal' (a CLI: installed and signed in in a terminal tab) or 'key' (a key box). Only a CLI can run the PM, so
//                only a signed-in CLI finishes the first run
// The CLI ones also have:
//   bin          the program
//   install      the vendor's install command, as a bash command line
//   windows      the vendor's Windows install command, as a PowerShell command line
//   login        the sign-in command
//   status       the CLI's own status command: exit code 0 and no "not signed in" words mean signed in
//   key          the command that takes an API key on its stdin (only the carriers with a key option)
//   models       argv: the command that lists the models (without one, Anvil's own list in server/settings.js is used).
//                format: 'codex-json' or 'lines'. listNote: what the page says about that list. prefer: the model picked first.
//   tag          the word put after the labels of the models the CLI lists, or ''
const CARRIERS = {
  claude: {
    name: 'Claude',
    pays: 'Needs a paid Claude plan or a Console account.',
    note: 'The sign-in page may give you a code to paste in the terminal.',
    firstRun: true,
    flow: 'terminal',
    bin: 'claude',
    install: 'curl -fsSL https://claude.ai/install.sh | bash',
    windows: 'irm https://claude.ai/install.ps1 | iex',
    login: ['claude', 'auth', 'login'],
    status: ['claude', 'auth', 'status'],
    models: { prefer: 'claude-sonnet-5-6' },
    tag: '',
  },
  codex: {
    name: 'Codex',
    pays: 'Needs a paid ChatGPT plan, or an OpenAI API key you pay for by use.',
    note: 'First turn on device login in your ChatGPT security settings.',
    firstRun: true,
    flow: 'terminal',
    bin: 'codex',
    install: 'curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh',
    windows: '$env:CODEX_NON_INTERACTIVE=1; irm https://chatgpt.com/codex/install.ps1 | iex',
    login: ['codex', 'login', '--device-auth'],
    status: ['codex', 'login', 'status'],
    key: ['codex', 'login', '--with-api-key'],
    models: { argv: ['codex', 'debug', 'models'], format: 'codex-json', listNote: "Codex's catalog, not checked against your account.", prefer: 'codex/gpt-6.3-astra' },
    tag: 'Codex',
  },
  agy: {
    name: 'Antigravity (Google Gemini)',
    pays: 'Needs a Google account. There is a free tier, and paid plans.',
    note: 'The sign-in page gives you a code to paste in the terminal.',
    firstRun: true,
    flow: 'terminal',
    bin: 'agy',
    install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    windows: 'irm https://antigravity.google/cli/install.ps1 | iex',
    login: ['agy', 'login', '--no-browser'],
    status: ['agy', 'login', '--status'],
    models: { argv: ['agy', 'models'], format: 'lines', listNote: 'Listed by Antigravity for your sign-in.', prefer: 'agy/gemini-4-neon-high' },
    tag: '',
  },
  muse: {
    name: 'Muse',
    pays: 'Needs a Muse subscription, or a Meta API key you pay for by use.',
    // The service file turns the training mode off (deploy/anvil.service). The owner can remove that line, so the note follows it.
    get note() {
      return process.env.MUSE_CONTRIBUTOR_MODE === '0'
        ? "Anvil runs Muse with Meta's training mode (Contributor mode) switched off."
        : 'With a subscription, Meta may train on your code: its training mode (Contributor mode) is not switched off here.';
    },
    firstRun: true,
    flow: 'terminal',
    bin: 'muse',
    install: 'curl -fsSL https://dev.meta.ai/install.sh | bash',
    windows: 'irm https://dev.meta.ai/install.ps1 | iex',
    login: ['muse', 'login'],
    status: ['muse', 'exec', '--list-models'], // exit 1 signed out; `muse usage` does not answer for an API key
    key: ['muse', 'auth', 'set', '--api-key-stdin'],
    models: { argv: ['muse', 'exec', '--list-models'], format: 'lines', listNote: 'Listed by Muse for your sign-in.', prefer: 'muse/muse-spark-1.3' },
    tag: 'Muse',
  },
  openrouter: {
    name: 'OpenRouter (usage meter only)',
    pays: 'Shows the use and the balance of an OpenRouter API key. It adds no models and cannot run the PM.',
    note: 'The key is saved in a file only your user can read.',
    firstRun: false,
    flow: 'key',
  },
};

const isCli = (id) => Object.hasOwn(CARRIERS, id) && CARRIERS[id].flow === 'terminal';

/** The command that installs the CLI on this system. */
const installCommand = (def, platform = process.platform) => (platform === 'win32' ? def.windows : def.install) || '';

module.exports = { CARRIERS, isCli, installCommand };
