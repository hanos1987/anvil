# Anvil

Anvil is a desktop app for working with coding agents. You talk to a Project Manager agent, by voice or by text.
The Project Manager runs coding agents in your project folders: Claude Code, Codex, Antigravity (agy), opencode and
Muse. You see what they do in the same window.

Anvil also has:

- Docs, written and read next to your code.
- Terminals, in the same window.
- Studio modes for Doc, Web, Image, 3D, Views, App and CAD.
- Game Studio, for building a game in steps.
- Iteration Viewer, for comparing versions of a result.

## First run

1. Log in to an agent. Each login card uses that agent's own sign-in. You can start with one agent and add more later.
2. Choose permissions. A permissions step lists what Anvil can do on your machine, such as running commands,
   reading and writing files in your project folders, and using the browser. Allow what you are happy with. You can
   change these later.
3. Talk to the Project Manager. Anvil starts with no memory of you. The agent learns how you like to work from what
   you tell it, and keeps its own notes.

## Requirements

- Linux with systemd, Node 22, git, tmux, and the build tools that `node-pty` needs. INSTALL.md lists the packages.
- A GPU is optional. It is used for voice when it is there. Voice also runs on the CPU.
- Mac: run the server with `npm run server` and the app with `npm run app`. The Mac needs a few environment variables
  first (INSTALL.md, section 9). Desktop control (computer use) is for Linux only and stays off.
- Windows: use WSL2 and follow the Linux steps inside it.

## Install

The full guide is in [INSTALL.md](INSTALL.md). In short:

Copy the HTTPS address from the green **Code** button on this page, then:

```
git clone <clone URL> anvil
cd anvil && sudo env ANVIL_USER=<you> ./scripts/install.sh
```

Put your own user name in place of `<you>`, and have Node 22 first on PATH. Running the server as your user is
recommended. INSTALL.md, section 1.3.1, says what does not work that way (computer use, for one).

The install script sets up a systemd service named `anvil`, which runs the server. Then open Anvil from the application
menu. The window is the app. The server on port 11460 answers API calls only.

The comments at the top of `scripts/install.sh` list the settings it reads.

## Security

Anvil is an agent. An agent can run commands and change files as the user the server runs as. So:

- The install script runs the server as root by default. Set `ANVIL_USER=<you>` to run it as your own user instead,
  which is recommended (INSTALL.md, sections 1.3.1 and 4).
- Keep Anvil on your own machine. The server listens on 127.0.0.1 only.
- Allow only the permissions you need. Read what an agent asks to do before you approve it.

## Project folders

Anvil works in the project folders you give it, such as `~/anvil-projects`. Keep your projects there or in any folder
you choose.

## For developers

- Run the server: `npm run server`. Run the app: `npm run app`.
- Unit tests: `npm test`.
- Browser tests: `npm run e2e`. This needs `xvfb-run`.

## Credits

- Voice: Pocket TTS by Kyutai, model `kyutai/pocket-tts-without-voice-cloning` (CC-BY-4.0). The `pocket-tts` code is MIT.
- Fallback voice: Kokoro-82M by hexgrad (Apache-2.0).
- Speech recognition: NVIDIA Parakeet TDT 0.6B v3 (CC-BY-4.0) and Silero VAD (MIT), run with sherpa-onnx (Apache-2.0).

## License

MIT. See [LICENSE](LICENSE).
