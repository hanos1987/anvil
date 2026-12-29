'use strict';
// Terminal websocket (/term/:agentId): a headed agent's terminal relayed to the browser. With tmux that is a node-pty running
// `tmux attach`; with holder processes (server/sessions-holder.js) the session is connected to directly.
const pty = require('node-pty');

const CLOSE_NOT_RUNNING = 4404;

const clamp = (n, lo, hi, fallback) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : fallback;
};

// Calls fn with each message the page's terminal sends: { type: 'input', data } or { type: 'resize', cols, rows }.
function onClientMessage(ws, fn) {
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch (e) {
      return;
    }
    if (msg) fn(msg);
  });
}

// Creates the terminal relay. Needs ctx.agents, ctx.tmux and ctx.config.
function create(ctx) {
  // One websocket on a holder session. It sends the screen and scrollback first, then the output.
  async function relay(ws, agentId, session, cols, rows) {
    let view = null;
    let closed = false;
    const early = []; // what the page sent before the session was connected
    const apply = (msg) => {
      if (msg.type === 'input' && typeof msg.data === 'string') view.write(msg.data);
      else if (msg.type === 'resize') view.resize(clamp(msg.cols, 2, 1000, cols), clamp(msg.rows, 2, 500, rows));
    };
    onClientMessage(ws, (msg) => (view ? apply(msg) : early.push(msg)));
    ws.on('close', () => {
      closed = true;
      if (view) view.close();
    });
    try {
      view = await ctx.tmux.attach(session, {
        cols,
        rows,
        onData: (data) => {
          if (ws.readyState === ws.OPEN) ws.send(data);
        },
        onExit: () => {
          if (ws.readyState === ws.OPEN) ws.close(1000, 'terminal closed');
        },
      });
    } catch (e) {
      ctx.log(`terminal failed for ${agentId}: ${e.message}`);
      ws.close(1011, 'terminal failed');
      return;
    }
    // The page may have gone while the session was looked up, before anything here listened for it.
    if (closed || ws.readyState !== ws.OPEN) view.close();
    else early.splice(0).forEach(apply);
  }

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
    if (ctx.tmux.attach) {
      await relay(ws, agentId, agent.tmuxSession, cols, rows);
      return;
    }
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
    onClientMessage(ws, (msg) => {
      try {
        if (msg.type === 'input' && typeof msg.data === 'string') term.write(msg.data);
        else if (msg.type === 'resize') term.resize(clamp(msg.cols, 2, 1000, cols), clamp(msg.rows, 2, 500, rows));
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
