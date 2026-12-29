'use strict';
// A small program for the session tests (test/sessions.test.js). It says what it was started with, reports the bytes it reads,
// and does what a line asks. Plain Node, so it runs the same on every system.
//   term-program.js [box <enters>]   box: an input box like Claude Code's, which clears on that many Enters (0: never)
const { spawn } = require('child_process');

const out = (text) => process.stdout.write(`${text}\r\n`);
const show = (name) => (process.env[name] === undefined ? '(unset)' : process.env[name]);
const size = () => `${process.stdout.columns}x${process.stdout.rows}`;

if (process.argv[2] === 'box') {
  const needed = Number(process.argv[3]);
  const rule = '─'.repeat(40);
  let text = '';
  let enters = 0;
  const draw = () => process.stdout.write(`\x1b[2J\x1b[H${rule}\r\n❯ ${text}\r\n${rule}\r\nenters ${enters}\r\n`);
  process.stdout.write('\x1b[?2004h');
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (data) => {
    if (data === '\r') {
      enters++;
      if (enters === needed) text = '';
    } else {
      text += data.replace(/\x1b\[20[01]~/g, '');
    }
    draw();
  });
  draw();
} else {
  let line = '';
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (data) => {
    out(`in ${JSON.stringify(data)}`);
    for (const ch of data.replace(/\x1b\[20[01]~/g, '')) {
      if (ch !== '\r') line += ch;
      else command(line.replace(/\x1b(\[|O)?./g, '')), (line = '');
    }
  });
  process.stdout.on('resize', () => out(`resized ${size()}`));
  for (const name of ['SESSION_VAR', 'ANVIL_TOKEN', 'TERM', 'TMUX']) out(`${name}=${show(name)}`);
  out(`size ${size()}`);
  out('ready');
}

function command(text) {
  const [word, arg] = text.split(' ');
  if (word === 'exit') process.exit(Number(arg) || 0);
  else if (word === 'paste-on') process.stdout.write('\x1b[?2004h');
  else if (word === 'app-keys') process.stdout.write('\x1b[?1h');
  else if (word === 'long') out(`long ${'abcdefghij'.repeat(30)} end`);
  else if (word === 'many') for (let i = 1; i <= Number(arg); i++) out(`row ${i}`);
  else if (word === 'ask') process.stdout.write('\x1b[6n');
  else if (word === 'child') {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    out(`child ${child.pid}`);
  }
  out(`echo: ${text}`);
}
