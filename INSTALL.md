# Install Anvil

Anvil is a desktop app for working with coding agents. You talk to a Project Manager (PM), in text or by voice.
The PM starts coding agents in your project folders, and you see what they do in the same window.

This guide is for a first install on your own machine. Linux (Ubuntu or Debian) is the main path. Fedora and Arch
notes are in section 1. Mac is in section 9. Windows is in section 10.

Contents

1. Linux: what you need, install, open Anvil
2. The first-run screen
3. The agent tools
4. Settings the install script reads, and the port
5. Optional voice
6. Updating and logs
7. Uninstalling
8. Troubleshooting
9. Mac
10. Windows

## 1. Linux

### 1.1 What you need

- **curl.** The next step and the agent installs use it. A new desktop Ubuntu does not have it: `sudo apt install curl`
- **Node 22, on your PATH.** Check with `node --version`. It must say v22.12 or later. The install script uses the `node`
  it finds on PATH, and the service runs that one. Ubuntu 24.04's own `nodejs` package is Node 18, which is too old. On
  Ubuntu, get Node 22 from NodeSource:

  ```
  curl -fsSL https://deb.nodesource.com/setup_22.x -o nodesource_setup.sh
  sudo -E bash nodesource_setup.sh
  sudo apt install -y nodejs
  ```

  A Node from a version manager such as nvm has not been tested with the service. When you run the install script, Node 22
  must be first on PATH (section 1.3).
- **git and tmux.** On Ubuntu or Debian: `sudo apt install git tmux`
- **Build tools.** The `node-pty` package compiles native code during `npm ci`. On Ubuntu or Debian:
  `sudo apt install build-essential python3`
- **A desktop login.** Anvil's window is a normal desktop app.
- **xvfb, only for the browser tests.** `sudo apt install xvfb`
- **Libraries for the window, only on a machine without a desktop.** A desktop login already has them. On a server
  install, `./bin/anvil-app` stops with missing shared libraries. On Ubuntu 24.04 install these:

  ```
  sudo apt install libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libgtk-3-0t64 libasound2t64 libxkbcommon0 \
    libxcomposite1 libxdamage1 libxfixes3 libpango-1.0-0 libcairo2 libatspi2.0-0t64
  ```

Fedora: `sudo dnf install curl git tmux gcc-c++ make python3`. Arch: `sudo pacman -S curl git tmux base-devel python`.
Install Node 22 on either one too.

Check the tools:

```
git --version
tmux -V
node --version      # v22.x
```

### 1.2 Get the code

On the repository's GitHub page, click the green **Code** button and copy the HTTPS address. Put it in place of
`<clone URL>`:

```
git clone <clone URL> anvil
cd anvil
```

### 1.3 Install

Run this from the `anvil` folder, as your normal user:

```
sudo ./scripts/install.sh
```

The server then runs as your user, not as root. Section 1.3.1 says what that changes and what does not work. If you run the
script from a root shell, there is no such user, so the server runs as root and the script warns you. To pick the user
yourself, set `ANVIL_USER`: `sudo env ANVIL_USER=<user> ./scripts/install.sh`. `ANVIL_USER=root` runs the server as root.

The Anvil window runs as your desktop login and must be able to read a token file. The script gives that file to the group
of the user the server runs as, or of the user who ran `sudo` when the server runs as root. If you log in to the desktop as
someone else, add `ANVIL_DESKTOP_USER=<that user>` (section 4).

The script must run as root, so use `sudo`. Node 22 must be first on PATH. `sudo` keeps only its own PATH, so a Node
from nvm is not found under plain `sudo`. In that case run `sudo env PATH="$PATH" ./scripts/install.sh`.
The script is safe to run again. Each step checks what is already there. It does this:

1. Runs `npm ci` to install the packages in `package-lock.json`. It skips this when they are already installed and
   `package-lock.json` has not changed since. `npm ci` also downloads Electron, the program that draws the window. If the
   packages are there without it, the script downloads it.
2. Makes Electron's sandbox helper owned by root and setuid (`node_modules/electron/dist/chrome-sandbox`).
3. Creates the data folder `/var/lib/anvil`, mode 0700. It belongs to the user the service runs as.
4. Creates the token files `/etc/anvil/token` and `/etc/anvil/client-token` if they are missing. The first is the
   server's secret, mode 0600, and it belongs to the user the service runs as. The second is the copy the app reads.
5. Writes the service `/etc/systemd/system/anvil.service` from `deploy/anvil.service`, with the path of the `node` it
   found on PATH, then runs `systemctl enable --now anvil`.
6. Adds an Anvil entry to the application menu (`/usr/share/applications/anvil.desktop`).

It does not install Node, git, tmux or the build tools. Do section 1.1 first.

Check that the service runs:

```
systemctl status anvil
```

It should say `active (running)`.

### 1.3.1 Running as your user

The server, the Project Manager and the agents run as your user. Your user must be able to
read and write your project folders. Folders in your home folder are normally fine. The install script gives your user
the data folder and the server's token file. systemd makes the tmux folder `/run/anvil` for your user. Each agent's
sign-in is kept for the user the service runs as, so it is yours.

Running the script again keeps the user the service already has. If your Anvil runs as root and you want it to run as you,
run `sudo env ANVIL_USER=<you> ./scripts/install.sh`, then `sudo systemctl restart anvil`. The install script does not
restart a service that is already running.

What does not work when the service runs as a user other than root:

- **Computer use (desktop control)** is not offered. It starts the X tools as your desktop user, which only root can do.
- **A secret file that must belong to another user** cannot be saved. Changing the owner needs root.
- **Starting and stopping the local model server** through systemd needs root. We have not tried this as a user.
- **The shared browser** runs as your user, not as its own locked account (`anvil-stream`, which
  `scripts/setup-stream-user.sh` makes as root). We have not tried this as a user.

### 1.4 Open Anvil

Open **Anvil** from the application menu. Or run `./bin/anvil-app` from the `anvil` folder. This opens the desktop
window.

The server listens on `http://127.0.0.1:11460`. It answers API calls only. If you open that address in a browser, it
answers `{"error":"unauthorized"}`. It does not show the Anvil page, so use the window.

The window opens on the first-run screen (section 2).

## 2. The first-run screen

The first-run screen shows until you finish it once. The header says `Step 1 of 3`, `2 of 3` or `3 of 3`.

### Step 1: Pick your AI

The screen is a list: Claude, Codex, Antigravity (Google Gemini) and Muse. Under each name you see the exact commands a
click runs, and at the right whether it is **Not installed**, **Not signed in** or **Signed in**. You only need one. You can add
the others later.

Click a name. Then:

1. Anvil opens a terminal tab. It installs the program if it is missing, then starts the program's own sign-in.
2. Sign in the way the terminal says. Usually you open a link, and some ask you to paste a code back into the terminal.
3. Anvil sees that you are signed in, closes the tab and goes to step 2 by itself.

A bar above the terminal has **Back to the list**. If something fails, the terminal says why and the bar shows **Try again**.

Codex and Muse also have **Use an API key instead**. If the program is missing, Anvil installs it first. Then you paste the
key in a box that hides it.

### Step 2: Choose what Anvil may do

Nine switches. The defaults are what you get if you change nothing.

| Switch | What it does | Default |
|---|---|---|
| Project folders | Agents may read and change files only in these folders. Only projects inside them can be started, unless "Read outside project folders" is on. | none |
| Run commands | On: agents run shell commands as you. Ask: Claude stops the risky ones (delete, install, system changes, scripts run through a shell). Off: no shell commands. | Ask |
| Start coding agents | Lets the PM start workers. Ask before edits: a worker in a terminal asks before each edit. A background worker edits only inside its project folder. Off: the PM cannot start workers. | Ask before edits |
| Read outside project folders | Off: Anvil does not start an agent in a folder outside your project folders. | off |
| Internet access for agents | Off: stops web search and web fetch for Claude. | on |
| Commit with git | On: agents may commit and push. Off: they may do neither. | Off |
| Shared browser | A browser the agent drives and you watch in Anvil. | off |
| Microphone and voice | Talk to the PM and hear its replies. Off: Anvil does not open the microphone. The voice service still starts unless `ANVIL_VOICE=off` (section 5). | off |
| Guest page and outside access | Lets other people or devices reach Anvil through the guest page. Off: they cannot reach it. Takes effect at the next start. | off |

A tenth switch, **Desktop control** (the PM sees your screen and moves the mouse and keyboard, Linux with X11 only), appears
only when the service runs as root (`ANVIL_USER=root`, section 1.3) and has `Environment=ANVIL_DESKTOP=on`
(`sudo systemctl edit anvil`, then restart).

Click **Save and continue** to save. You can change any switch later in Settings.

### Step 3: Start

Pick the model the PM runs on. One is already picked. The list shows the models of each AI you signed in to, and says where
each list came from. Some lists are not checked against your account, so a model on them may not run for you. If the
PM's model does not run, pick another one in Settings. Then click **Start**.

After Start, the PM's chat opens. The PM greets you the first time. It learns how you like to work from what you tell it.
Its notes go in `~/.claude/projects/` under the home folder of the user the service runs as.

A fresh install also has one document, **Getting started**, with four short sections on how docs work. It is a starting point. Delete it
if you do not want it.

### Come back to the first-run screen

Open the menu (the three lines at the top left), click **Settings** at the bottom of it, then go to **First run**. **Add an AI**
opens step 1. There the list also has **More**, with OpenRouter for the usage meter. **Choose what Anvil may do** opens step 2.
**Back to Anvil** closes it.

## 3. The agent tools

Clicking a name on step 1 runs the commands in this table. You can also run them yourself, as the user the service runs
as. Then open step 1 again.

| Name | Install | Sign in | Check |
|---|---|---|---|
| Claude | `curl -fsSL https://claude.ai/install.sh \| bash` | `claude auth login` | `claude auth status` |
| Codex | `curl -fsSL https://chatgpt.com/codex/install.sh \| CODEX_NON_INTERACTIVE=1 sh` | `codex login --device-auth` | `codex login status` |
| Antigravity (Google Gemini) | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `agy login --no-browser` | `agy login --status` |
| Muse | `curl -fsSL https://dev.meta.ai/install.sh \| bash` | `muse login` | `muse exec --list-models` |
| OpenRouter (under More, usage meter only) | none | Paste an API key. | the key file |

What each one needs:

- **Claude**: a paid Claude plan or a Console account.
- **Codex**: a paid ChatGPT plan, or an OpenAI API key you pay for by use. Before you sign in with a plan, turn on device
  login in your ChatGPT security settings.
- **Antigravity**: a Google account. There is a free tier, and paid plans. This is how Anvil runs Gemini models.
- **Muse**: a Muse subscription, or a Meta API key you pay for by use. A subscription lets Meta train on your
  prompts and code ("Contributor mode"). Anvil runs Muse with that switched off, by the line
  `Environment=MUSE_CONTRIBUTOR_MODE=0` in its service file. If you take the line out, Meta may train on them. The line does
  not cover Muse that you start yourself outside Anvil.

Notes:

- These installs go in `~/.local/bin` in the home folder of the user the service runs as. They do not need `sudo`. If your
  own terminal does not find a program, add `~/.local/bin` to your PATH.
- Anvil does not read or keep your sign-in. Each program keeps its own. An API key goes straight to the program's own command.
- **The models.** After you sign in, Anvil asks the program for its models and adds them to the PM's model menu. Claude has
  no such command here, so it uses Anvil's own list. Codex gives its whole catalog, not only what your account can run.
- **OpenRouter**: paste your OpenRouter key. Anvil saves it to `~/.openrouter_key`, readable by your user only. The usage
  meter reads that file. Get a key on the OpenRouter keys page, `https://openrouter.ai/settings/keys`.
  This entry adds no models to the PM's list, and it does not finish the first run.

## 4. Settings the install script reads, and the port

The install script reads three environment variables. Set them on the command line, for example:

```
sudo env ANVIL_GROUP=<your group> ANVIL_DESKTOP_USER=<your user> ./scripts/install.sh
```

| Variable | Default | What it does |
|---|---|---|
| `ANVIL_DESKTOP_USER` | the user the service runs as when it is not root, else the user who ran `sudo`, else the user with uid 1000 | The script uses this user's main group when `ANVIL_GROUP` is not set. It also goes into the service, so the server lets this user, and no other, into the agent sessions. After a change, run `sudo systemctl restart anvil`. |
| `ANVIL_GROUP` | the main group of `ANVIL_DESKTOP_USER` | The group allowed to read `/etc/anvil/client-token`. The Anvil window reads that file, so your desktop login must be in this group. |
| `ANVIL_USER` | the user an installed service already has, else the user who ran `sudo`, else root | The user the service runs as. The user must exist. `ANVIL_USER=root` runs it as root. Section 1.3.1 lists what does not work outside root. |

**What the service user changes.** The script gives the data folder `/var/lib/anvil` (mode 0700), the token file
`/etc/anvil/token` (mode 0600) and the tmux folder `/run/anvil` to that user. When the service runs as root, the script
does not change the owners of these.

**The port.** The server listens on port 11460 (`ANVIL_PORT` in `server/config.js`). It listens on `127.0.0.1` only, so
nothing outside your machine can reach it. The guest page listens on 127.0.0.1 port 11461, and only while the
"Guest page and outside access" switch is on.

To change the server port, add it to the service with `sudo systemctl edit anvil`:

```
[Service]
Environment=ANVIL_PORT=<port>
```

Then `sudo systemctl restart anvil`. Start the window with the same address:
`ANVIL_URL=http://127.0.0.1:<port> ./bin/anvil-app`.

The web gateway (`server/web.js`, `deploy/anvil-web.service`, `scripts/install-web.sh`) puts Anvil on a website. This
guide does not cover it.

## 5. Optional voice

Voice needs the **Microphone and voice** switch on (section 2). The rest of Anvil works without it.
`ANVIL_VOICE=off` in the service turns voice off completely.

Voice has three parts. You can set up each one separately.

**Speech in (recognition).** Parakeet TDT 0.6B v3 (int8) and Silero VAD, run with sherpa-onnx. Put the files in
`ANVIL_MODELS` (default `/opt/anvil-models`):

- `sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/` with `encoder.int8.onnx`, `decoder.int8.onnx`, `joiner.int8.onnx`
  and `tokens.txt`
- `silero_vad.onnx`, in the same folder as the Parakeet folder

The voice worker also loads Kokoro when it starts, so these files are needed too:

- `kokoro-en-v0_19/` with `model.onnx`, `voices.bin`, `tokens.txt` and `espeak-ng-data/`

The repo has no script that downloads these model files. The sherpa-onnx project publishes them on its GitHub releases
page (the `asr-models` and `tts-models` releases). Unpack them into `ANVIL_MODELS` with the names above.

**Speech out (the PM's voice).** Two choices:

- Pocket TTS (the default). Run the setup script from the `anvil` folder. It needs Python 3.12, or `uv`:

  ```
  sudo mkdir -p /opt/anvil-models && sudo chown "$USER" /opt/anvil-models
  systemd-run --scope -p MemoryMax=6G nice -n 10 bash scripts/setup-voice-pocket.sh
  ```

  The script builds under `/opt/anvil-models/pocket-tts`. That path is fixed in the script and in the server. It runs
  on the CPU. The script creates the `pocket-tts` folder, but it cannot create `/opt/anvil-models` without write access
  to `/opt`, so make that folder first, as in the lines above.
- Kokoro instead of Pocket: set `ANVIL_TTS=kokoro` in the service (`sudo systemctl edit anvil`, then restart). Kokoro
  reads the files named above.

**GPU (optional, NVIDIA only).** The GPU build needs the CUDA 12 runtime, cuBLAS, cuRAND and cuDNN 9 on the machine.
Get the two library folders from the NVIDIA packages, then run the script as root:

```
pip install nvidia-cudnn-cu12 nvidia-curand-cu12        # in any venv
sudo env ANVIL_CUDNN_LIB=<folder with libcudnn*.so.9> ANVIL_CURAND_LIB=<folder with libcurand.so.10> ./scripts/setup-voice-gpu.sh
```

The script builds under `/opt/anvil-models/sherpa-onnx-gpu/`. It downloads the sherpa-onnx release from GitHub and
checks its sha256. The server reads those folders at fixed paths.

**Voice variables** (set them in the service, then restart):

| Variable | Default | What it does |
|---|---|---|
| `ANVIL_VOICE` | on | `off` turns voice off |
| `ANVIL_VOICE_DEVICE` | `auto` | `cpu`, `cuda`, or `auto` (CUDA only when the GPU build is set up) |
| `ANVIL_TTS` | `pocket` | `kokoro` uses Kokoro for speech out |
| `ANVIL_TTS_PYTHON` | `/opt/anvil-models/pocket-tts/venv/bin/python` | the Python that runs Pocket |
| `ANVIL_TTS_VOICE` | `alba` | the Pocket voice |
| `ANVIL_MODELS` | `/opt/anvil-models` | the folder with the recognition and Kokoro files |

## 6. Updating and logs

### Update

```
cd anvil
git pull
sudo ./scripts/install.sh
sudo systemctl restart anvil
```

If you installed with `ANVIL_` settings (section 1.3), give the same ones again. The `node` that `sudo` finds must be
22.12 or later (section 1.3).

If you ran `npm ci` yourself and it said "permission denied", these steps fix it. There is no need to delete anything.

Then close the Anvil window and open it again. The service file lets agents in tmux keep running through a restart
(`KillMode=process` in `deploy/anvil.service`).

### Logs

```
systemctl status anvil              # is it running, and the last lines
journalctl -u anvil -n 200 --no-pager
journalctl -u anvil -f              # follow the log live (Ctrl+C to stop)
```

## 7. Uninstalling

These steps undo what `install.sh` made.

```
sudo systemctl disable --now anvil
sudo rm /etc/systemd/system/anvil.service
sudo systemctl daemon-reload
sudo rm /usr/share/applications/anvil.desktop
sudo rm -r /etc/anvil /var/lib/anvil
rm -rf anvil                          # the folder you cloned into
```

Before you remove `/run/anvil`, stop the agent sessions it holds: `sudo tmux -S /run/anvil/tmux.sock kill-server`.
Then `sudo rm -rf /run/anvil`.

`/var/lib/anvil` holds Anvil's data. Removing it deletes it. `/etc/anvil` holds the two token files. Removing it means
the app can no longer connect until you install again.

These steps do not remove: your project folders, the PM's notes in `~/.claude/projects/`, the agents' own sign-in
files (for example in `~/.claude`), `~/.openrouter_key`, or the agent programs in `~/.local/bin`.
Remove those yourself if you want them gone.

## 8. Troubleshooting

**Port 11460 is in use.** The log has a line like `listen EADDRINUSE`. Find the program with
`sudo ss -ltnp | grep 11460`. Stop it, or change the port (section 4).

**`npm ci` fails while building `node-pty`.** Install the build tools (section 1.1: `build-essential` and `python3`).
Then run the install script again (on a Mac, `npm ci`). The error near `gyp ERR!` names the tool it could not find.

**The service does not start.** Read the log: `journalctl -u anvil -n 100 --no-pager`. The most common cause is a Node
that is not version 22. The unit runs the path in its `ExecStart=` line: check it with
`grep ExecStart /etc/systemd/system/anvil.service`, then `<that path> --version`. Install Node 22, put it first on PATH,
run the install script again (it writes the new path into the service), then run `sudo systemctl restart anvil`.

**The log says permission denied on `/etc/anvil/token`, `/var/lib/anvil` or `/run/anvil`.** The install script set those
up for another user. Run it again with `ANVIL_USER` set to the user the service runs as, then `sudo systemctl restart anvil`.

**The window says Anvil cannot read its access token.** Check the file with `ls -l /etc/anvil/client-token`. Your user
must be in the group on that file. Find your group with `id -gn` (run it as your user). Then run the install again with
`ANVIL_GROUP` set to that group (section 4).

**The window says the token does not match the server's.** Run `sudo systemctl restart anvil`, then reopen the window.

**The list says Not installed, but you installed the program yourself.** The service looks in `~/.local/bin`,
`/usr/local/bin`, `/usr/bin` and `/bin`. A program somewhere else, for example one from nvm, is not found. Clicking
the name installs it where the service looks. To use your own copy, check where it is with `command -v claude` in a
new terminal. If it shows a path, the service cannot see that folder. Add it to the service's PATH:

```
sudo systemctl edit anvil
```

and add, for example:

```
[Service]
Environment=PATH=<folder that holds the program>:/usr/local/bin:/usr/bin:/bin
```

Write the full folder path in place of `<folder that holds the program>`. Then `sudo systemctl restart anvil`.

**The sign-in did not finish.** The terminal tab says why. Press Enter there, or click **Try again** in the bar. If it still
fails, run the sign-in command from section 3 in your own terminal, as the user the service runs as.

**Codex refuses the sign-in.** Turn on device login in your ChatGPT security settings, then click **Try again**.

**Step 3 says the agent is not connected.** The agent that runs the picked model must be connected. Go back to step 1.

**Voice does not hear you or does not talk.** Check the **Microphone and voice** switch in Settings. Then check that the
files from section 5 are in place. The log shows which file is missing.

**An agent cannot do something.** Check the switches in Settings, under **First run** (section 2).

**The browser shows nothing at `http://localhost:11460`.** That is expected. Use the Anvil window (section 1.4).

**The PM says it is down: "PM stopped unexpectedly" and "Restart PM".** The service started before the Claude program was
on its PATH, so the PM could not start. Install the program (section 3), then click **Restart PM** in the red bar at the
top. If it stays down, run `sudo systemctl restart anvil`.

## 9. Mac

Only part of Anvil works on a Mac. The install script needs systemd, so it does not run on a Mac.

**What works.** You can run the server and the window from the repo:

- Install Node 22, git and tmux. The names and the way to install them are up to you. We did not check them.
- In the `anvil` folder, run `npm ci`. Run it again after each update.
- Make folders and a token the server and window can both use. The server and the window do not use `/etc/anvil` on a
  Mac, so set these:

  ```
  mkdir -p ~/anvil-data
  export ANVIL_TOKEN="$(openssl rand -hex 32)"    # run once; paste the same value into the other terminal
  export ANVIL_HOME=~/anvil-data
  export ANVIL_TMUX_SOCKET=~/anvil-data/tmux.sock
  ```

- In one terminal, with those exports: `npm run server`. Leave it running.
- In a second terminal, with the same exports: `npm run app`. The window opens.

**What does not work.**

- No systemd service, so Anvil does not start by itself.
- Desktop control is not offered. It is for Linux with X11 only.

We have not tested the Mac steps.

## 10. Windows

There are two ways. Neither is finished.

**On Windows itself (experimental, being tested).** Follow [the Windows steps in the README](README.md#windows). If the
window says it cannot reach the server, read the log in PowerShell:

```
Get-Content -Tail 30 $env:LOCALAPPDATA\Anvil\logs\server.log
```

Then run `scripts\install.ps1` again. It restarts the server.

**Inside WSL2 (not tested).** Use WSL2 with Ubuntu. Install it from PowerShell with `wsl --install`. Then follow section 1 inside the Ubuntu shell.

- `install.sh` needs systemd. Check it with `systemctl is-system-running` inside WSL. If systemd is not running, add
  these two lines to `/etc/wsl.conf` inside Ubuntu, then run `wsl --shutdown` in PowerShell and open Ubuntu again:

  ```
  [boot]
  systemd=true
  ```
- Install the agent programs inside WSL too, not on Windows. The agents run where the server runs.
- The Anvil window opens on Windows through WSLg (Windows 11). Nothing runs in a Windows browser.
