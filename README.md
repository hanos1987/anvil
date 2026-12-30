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
- Optional browser access from your phone over Tailscale on Linux ([docs/WEB.md](docs/WEB.md)).

## A look inside

### Talking to the Project Manager

![Anvil Project Manager chat starting two coding agents across two project folders](docs/screenshots/pm-chat.png)

Name the project folder and what done looks like in one message, so the Project Manager can start each agent without back-and-forth. Use the model and effort menus under the message box to switch AIs mid-conversation without losing your place.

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
| Windows | [Test version](#windows). See what still needs a real PC. |
| Windows with WSL2 | Not tested |
| Mac | Basic checks passed on an Apple silicon runner with macOS 15. No installer or real sign-in tested. |

A graphics card is not needed.

## Install

These steps are for Linux. Windows has [its own](#windows).

You need Node 22.12 or later, git, tmux, curl and a C compiler. [INSTALL.md](INSTALL.md) section 1.1 has the commands for Ubuntu.

Copy the HTTPS address from the green **Code** button on this page, then:

```
git clone <clone URL> anvil
cd anvil
sudo ./scripts/install.sh
```

The server runs as you, the user who typed `sudo`, not as root. Then open **Anvil** from the application menu.

## Windows

**This is an experimental test version.** Anvil runs on Windows without WSL. The test zip below includes Node and npm and can fetch Git. It still needs
internet access for the first install. The zip and scripts are unsigned.

**What has been checked.** Automated checks on Windows Server 2022 and 2025 and Windows 11 on Arm cover installation
with a standard account, opening the app, terminal sessions, agent and Project Manager conversations with test programs,
and restarting the server. The CLI installer checks stop at the sign-in prompt.

**What still needs a real PC.** We have no result for Windows 10 or a physical Windows 11 PC, the `winget` install
steps, SmartScreen or console-window prompts, startup after signing out and back in, workplace policies, or access from
a second Windows account to a running session. Nobody signed in to an AI during these checks. Real conversations,
account permissions and interactive prompts from each vendor still need testing. Use a test account and keep backups of
important projects.

### Install from source

In PowerShell, follow these steps if you prefer to run from a Git checkout.

1. Install Node and Git:

   ```
   winget install OpenJS.NodeJS.LTS
   winget install Git.Git
   ```

2. Close PowerShell and open it again, so that it finds both.
3. Copy the HTTPS address from the green **Code** button on this page, then:

   ```
   git clone <clone URL> anvil
   cd anvil
   powershell -ExecutionPolicy Bypass -File scripts\install.ps1
   ```

4. Open **Anvil** from the Start menu.

The install script does not ask for an administrator, though Windows may ask you to allow the Node and Git installs. Anvil
runs from the folder you cloned, so keep that folder. Its data is in `%LOCALAPPDATA%\Anvil`. The script also sets the server
to start when you sign in to Windows. The installer gives your Windows account access to the data folder and token
files. An administrator can still take ownership.

### Install from the Windows test zip

Use a PC where you have permission. The scripts are unsigned. Stop if your workplace
blocks them. Use a fresh Windows account if you already have Anvil or want to try a CLI without changing your usual setup.

1. Choose X64 for an Intel or AMD PC, or ARM64 for Windows on Arm. The zip includes Node and npm.
2. Extract the zip to a private folder you will keep, such as `%USERPROFILE%\AnvilTest`.
3. Double-click **Install Anvil.cmd**. It runs the PowerShell installer above, downloads packages including Electron into
   the extracted folder, and adds Start menu and Startup shortcuts. If Git is missing, answer **Y** to download MinGit
   (about 53 MB) into the same folder. Only Anvil uses these copies. The local server starts now and at sign-in.
4. Open **Anvil** from Start. Stop at **Pick your AI** for a test that installs no AI software.
5. Optional on a personal PC. Click an AI to run its own installer and open its sign-in in a terminal. Its program
   and account settings are separate from Anvil.
6. To remove Anvil, close it and run **Uninstall Anvil.cmd**. Then delete the extracted folder, zip and
   `%LOCALAPPDATA%\Anvil` (including all chats and settings). Keep any projects you need first. Remove any new
   CLI separately using its vendor's instructions. The included Node and private Git go with the extracted folder.

**Update a Git checkout.** In the `anvil` folder, run these. The second one also restarts the server, so use it after any change to Anvil.

```
git pull
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

**Remove.** `powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Uninstall` removes the shortcuts and stops the
server. Your data stays.

**Not on Windows:**

- Desktop control and the shared browser.
- A local model.
- Voice. It is off, and we have not tested it.
- Popping a terminal tab out into its own window.
- Image thumbnails that require ImageMagick at its Linux path. Video conversion needs ffmpeg on PATH.

## Update on Linux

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
