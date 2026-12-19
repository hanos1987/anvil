'use strict';
// Terminal websocket (/term/:agentId): a node-pty running `tmux attach` for a headed agent, relayed to the browser.
const pty = require('node-pty');

const CLOSE_NOT_RUNNING = 4404;

const clamp = (n, lo, hi, fallback) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : fallback;
};

// Creates the terminal relay. Needs ctx.agents, ctx.tmux and ctx.config.
function create(ctx) {
  // Attaches one websocket to an agent's tmux session. Closing the socket only detaches; the agent keeps running.
  async function attach(ws, agentId, query = {}) {
    let agent = null;
    try {
      agent = ctx.agents.get(agentId);
    } catch (e) {
      agent = null;
    }
    if (!agent || agent.mode !== 'headed' || !agent.tmuxSession || !(await ctx.tmux.hasSession(agent.tmuxSession))) {
      ws.close(CLOSE_NOT_RUNNING, 'agent is not running');
      return;
    }
    const cols = clamp(query.cols, 2, 1000, 120);
    const rows = clamp(query.rows, 2, 500, 40);
    const [file, ...args] = ctx.tmux.attachArgv(agent.tmuxSession);
    const env = { ...ctx.config.env, TERM: 'xterm-256color' };
    delete env.TMUX; // if the backend runs inside a tmux, attach must not treat it as ours
    let term;
    try {
      term = pty.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd: agent.projectPath, env });
    } catch (e) {
      ctx.log(`terminal failed for ${agentId}: ${e.message}`);
      ws.close(1011, 'terminal failed');
      return;
    }
    term.onData((data) => {
      if (ws.readyState === ws.OPEN) ws.send(data);
    });
    term.onExit(() => {
      if (ws.readyState === ws.OPEN) ws.close(1000, 'terminal closed');
    });
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch (e) {
        return;
      }
      try {
        if (msg && msg.type === 'input' && typeof msg.data === 'string') term.write(msg.data);
        else if (msg && msg.type === 'resize') term.resize(clamp(msg.cols, 2, 1000, cols), clamp(msg.rows, 2, 500, rows));
      } catch (e) {
        // the terminal already exited
      }
    });
    ws.on('close', () => {
      try {
        term.kill();
      } catch (e) {
        // already exited
      }
    });
  }

  return { attach };
}

module.exports = { create };
