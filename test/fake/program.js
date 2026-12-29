'use strict';
// A test CLI on PATH. Match the npm shim shape used by server/programs on Windows.
const fs = require('fs');
const path = require('path');
function link(dir, name, script) {
  if (process.platform !== 'win32') return fs.symlinkSync(script, path.join(dir, name));
  const relative = name + '.js';
  fs.writeFileSync(path.join(dir, relative), `require(${JSON.stringify(script)});\n`);
  fs.writeFileSync(path.join(dir, name + '.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0\\${relative}" %*\r\n`);
}
module.exports = { link };
