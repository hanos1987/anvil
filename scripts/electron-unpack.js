'use strict';
// Electron's own install step can stop after the first file and still report success with a new Node (seen with Node 26 and
// Electron 38), which leaves no program to start. This checks for the program, and when it is not there unpacks Electron's zip
// with the system's own tools instead. Run by scripts/install.ps1 and the platform check, after `npm ci`.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const PROGRAMS = { win32: 'electron.exe', linux: 'electron', darwin: 'Electron.app/Contents/MacOS/Electron' };

async function main() {
  const dir = path.dirname(require.resolve('electron/package.json'));
  const dist = path.join(dir, 'dist');
  const program = PROGRAMS[process.platform];
  const pathFile = path.join(dir, 'path.txt');
  if (fs.existsSync(pathFile) && fs.existsSync(path.join(dist, program))) return 'Electron is unpacked.';

  const { downloadArtifact } = require(require.resolve('@electron/get', { paths: [dir] }));
  const zip = await downloadArtifact({
    version: require(path.join(dir, 'package.json')).version,
    artifactName: 'electron',
    platform: process.platform,
    arch: process.arch,
    checksums: require(path.join(dir, 'checksums.json')),
  });
  fs.rmSync(dist, { recursive: true, force: true });
  fs.mkdirSync(dist);
  // Windows ships a tar that reads zip files; Git's tar, which may come first on PATH, does not.
  const [tool, args] = process.platform === 'win32'
    ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', zip, '-C', dist]]
    : ['unzip', ['-q', zip, '-d', dist]];
  const run = spawnSync(tool, args, { stdio: 'inherit' });
  if (run.status !== 0 || !fs.existsSync(path.join(dist, program))) throw new Error(`could not unpack Electron from ${path.basename(zip)}`);
  fs.writeFileSync(pathFile, program);
  return 'Electron was not unpacked by npm: unpacked it now.';
}

main().then((said) => console.log(said), (err) => {
  console.error(err.message);
  process.exit(1);
});
