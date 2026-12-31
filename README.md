# Anvil

Anvil is a desktop app for Linux that runs AI coding agents for you. You talk to one of them, the Project Manager. It starts
the others in your project folders, and you watch them work in the same window.

It runs on your own AI account: Claude, Codex, Antigravity (Google Gemini) or Muse. One is enough.

## What's in it

- A chat with the Project Manager.
- Coding agents, each in a terminal tab or working in the background.
- Documents you and the agents write together.
- Studios for a web page, an image or a 3D scene, and one for comparing versions of a result.
- Voice, once you add the speech files by hand ([INSTALL.md](INSTALL.md), section 5).

## A look inside

### Talking to the Project Manager

![Anvil Project Manager chat starting two coding agents across two project folders](docs/screenshots/pm-chat.png)

Name the project folder and what done looks like in one message, so the Project Manager can start each agent without back-and-forth. Use the model and effort menus under the message box to switch AIs mid-conversation without losing your place.

### Usage and quick access

Usage and System open from the header. The Usage panel puts the closest limits first and shows credit balances separately.

![Usage panel with example quota readings and a credit balance](docs/screenshots/usage-panel.png)

The right pane has Recent media, Projects, Pins and Questions. Open a project to tick goals or pin the project near the top. Projects start with no goals. To try an example, copy [the example goal list](examples/project-bars.json) to `bars.json` in your Anvil data directory, then reopen Projects.

![Quick access pane showing an example project with three goals](docs/screenshots/quick-access.png)

### Watching an agent work

![Anvil agent tab showing live steps, passing tests, and a follow-up box](docs/screenshots/agent-tab.png)

Open the left menu to pick any agent and open its tab, read its output, and send a follow-up. Background agents have an **Open as terminal** button when you want to step in and type yourself, and closing a tab never stops the agent.

### Writing a shared doc

![Anvil shared document with a checklist and picture beside the Project Manager chat](docs/screenshots/shared-doc.png)

Open a document tab to keep plans, checklists, and screenshots next to your code with the Project Manager docked beside the page. Tell it to check off items or add notes and its edits appear live, marked with a **PM** tag.

### Editing pictures in Image Studio

![Anvil Image Studio showing a two-layer picture with brush tools and Project Manager chat](docs/screenshots/image-studio.png)

Pick **Studios -> Image** to edit layered pictures alongside the Project Manager. Use the brush, selection, and layer tools yourself, or ask the Project Manager to add a layer or adjust blend mode and opacity while you watch.

### Building scenes in 3D Studio

![Anvil 3D Studio showing a desk scene with a loaded 3D model and Project Manager chat](docs/screenshots/3d-studio.png)

Pick **Studios -> 3D** to lay out simple shapes and `.glb` models in the same window. Click any object to point at it before asking for a change, and use **Undo** if a move isn't what you wanted.

### Adding AIs and models

![Anvil first-run screen listing Claude, Codex, Antigravity, and Muse with install and sign-in commands](docs/screenshots/pick-ai.png)

Start with one AI on first run, and open **Settings -> First run -> Plug in an agent** whenever you want to add another. Each card shows the exact commands it runs before you click, and Anvil reads the model list from the tools you sign in to.

## What it costs you

Anvil is free and MIT licensed. The AI isn't part of it. You sign in with your own account and that company bills you:

| You pick | What you need |
|---|---|
| Claude | A paid Claude plan or a Console account |
| Codex | A paid ChatGPT plan, or an OpenAI API key billed by use |
| Antigravity | A Google account. There is a free tier and there are paid plans |
| Muse | A Muse subscription, or a Meta API key billed by use |

Agents use up your plan's limits or API credit. Several working at once use it faster.

## Which computers it runs on

| System | State |
|---|---|
| Ubuntu 24.04 | Tested: a clean install, up to the sign-in screen |
| Other Linux (Debian, Fedora, Arch) | Not tested |
| Windows | Does not run natively |
| Windows with WSL2 | Not tested |
| Mac | Not tested. There is no installer |

A graphics card is not needed.

## Install

You need Node 22.12 or later, git, tmux, curl and a C compiler. [INSTALL.md](INSTALL.md) section 1.1 has the commands for Ubuntu.

Copy the HTTPS address from the green **Code** button on this page, then:

```
git clone <clone URL> anvil
cd anvil
sudo ./scripts/install.sh
```

The server runs as you, the user who typed `sudo`, not as root. Then open **Anvil** from the application menu.

## Update

If Anvil is already installed, run these in the folder you cloned it into:

```
cd anvil
git pull
sudo ./scripts/install.sh
sudo systemctl restart anvil
```

Then close the Anvil window and open it again.

If `npm ci` said "permission denied" during an update, these steps fix it. There is no need to delete anything.

If you installed with `ANVIL_` settings, give the same ones again. The `node` that `sudo` finds must be 22.12 or later
([INSTALL.md](INSTALL.md), section 1.3).

## First run

1. **Pick your AI.** Click a name. A terminal tab opens in Anvil, installs that company's command line tool if you don't have
   it, and starts its sign-in. The commands are shown before you click. To see whether you're signed in, Anvil asks the tool. It
   doesn't read or store your login. Codex and Muse also take an API key, which you paste into a hidden box.
2. **Choose what Anvil may do.** One screen of switches: project folders, running commands, git commits, the microphone and so on.
3. **Start.** Pick a model. The Project Manager opens and learns how you like to work from what you tell it.

## Changing Anvil itself

You can ask the Project Manager to change or fix Anvil. It can start an agent in Anvil's own folder, on a new git branch, and
run the tests. Your AI writes the change, so it can get it wrong.

Out of the box no agent can start there, because Anvil's folder is not one of your projects. Before you ask, do this once:

1. Press **+** (Add project), choose **Add existing folder**, and enter the folder you cloned Anvil into.
2. Open **Settings**, then **First run**, then **Choose what Anvil may do**. Add the same folder under **Project folders**.
3. On that screen, leave **Start coding agents** and **Run commands** on something other than Off.
4. Set **Commit with git** to On if you want the change committed. It is Off by default.

To apply a change to the server, restart it yourself with `sudo systemctl restart anvil`. For a change to the window, close
Anvil and open it again. If a change breaks something, run `git stash -u && git checkout main` in the Anvil folder, then
restart.

## Safety

An agent can run commands and change files as the user Anvil runs as. Run it as yourself, not as root. Allow only what you
need, and read what an agent asks before you approve it. Anvil can't enforce every switch on every AI. The setup screen
greys out the ones it can't. The server listens on 127.0.0.1 only.

## For developers

- Run the server: `npm run server`. Run the window: `npm run app`.
- Unit tests: `npm test`.
- Browser tests: `npm run e2e` (needs `xvfb-run`).

## Credits

- Voice: Pocket TTS by Kyutai, model `kyutai/pocket-tts-without-voice-cloning` (CC-BY-4.0). The `pocket-tts` code is MIT.
- Fallback voice: Kokoro-82M by hexgrad (Apache-2.0).
- Speech recognition: NVIDIA Parakeet TDT 0.6B v3 (CC-BY-4.0) and Silero VAD (MIT), run with sherpa-onnx (Apache-2.0).

## License

MIT. See [LICENSE](LICENSE).
