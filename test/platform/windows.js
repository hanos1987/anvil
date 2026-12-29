'use strict';
// The Windows checks of smoke.js: what a person gets by following the README. Unlike the other checks they are not contained.
// They run scripts\install.ps1 for the user who runs them, open Anvil from its Start menu shortcut, and install the real AI CLIs
// with their vendors' own installers. No account is used and nothing is signed in: each tab is closed once the CLI asks for the
// sign-in. They are meant for a throwaway machine such as a CI runner.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { CARRIERS } = require('../../server/carrier-defs');

const MINUTE = 60 * 1000;
const PORT = 11460; // the port Anvil uses when nothing says otherwise
const USER_PORT = 11470; // the second user's server, beside the first
const VENDOR_MS = 9 * MINUTE; // the most one vendor's download and install may take
const VENDORS = [['claude', 'Claude'], ['codex', 'Codex'], ['agy', 'Antigravity'], ['muse', 'Muse']];
// Words a sign-in command shows when it waits for the person.
const SIGN_IN = /https?:\/\/\S|paste|code|browser|sign[ -]?in|log[ -]?in|press enter/i;

module.exports = ({ ROOT, outDir, dir, sleep, lastLines, save, until, request, openTerminal, runProgram, notRun, stopTestServer, readToken, packageDir }) => {
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const data = () => path.join(process.env.LOCALAPPDATA, 'Anvil');

  // The environment of a person's own PowerShell window: this one without what CI and this test add.
  function realEnv(extra = {}) {
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
      // The test's own shell is PowerShell 7, whose module folders (PSModulePath) Windows PowerShell cannot load.
      if (/^(ANVIL_|GITHUB_|ACTIONS_|RUNNER_|NODE_OPTIONS$|ELECTRON_|CI$|PSModulePath$)|TOKEN|SECRET|PASSWORD|_KEY$/i.test(key)) continue;
      env[key] = value;
    }
    return { ...env, ...extra };
  }

  // ---- PowerShell -------------------------------------------------------------------------------

  const quoted = (text) => `'${String(text).replaceAll("'", "''")}'`;
  const encoded = (code) => ['-EncodedCommand', Buffer.from(`$ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'\ntry { ${code} } catch { [Console]::Out.WriteLine("$_"); exit 1 }`, 'utf16le').toString('base64')];

  // Asks Windows one thing, and gives what it printed.
  async function query(code, { extra = {}, ms = MINUTE } = {}) {
    const run = await runProgram(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...encoded(code)], { env: realEnv(extra), ms });
    if (run.status !== 0) throw new Error(`PowerShell failed (${run.status}): ${lastLines(run.stdout || run.stderr, 6)}`);
    return run.stdout.trim();
  }

  // Runs PowerShell with its output in a file, which is saved with the results. A file, not a pipe: what it starts and leaves
  // running must not keep this check waiting. Gives { status, text }.
  function runToFile(name, args, ms = 2 * MINUTE) {
    const log = path.join(dir.logs, `${name}.log`);
    const fd = fs.openSync(log, 'w');
    const child = spawn(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], { cwd: ROOT, env: realEnv(), stdio: ['ignore', fd, fd], windowsHide: true });
    fs.closeSync(fd);
    return new Promise((resolve) => {
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
      }, ms);
      const done = (status) => {
        clearTimeout(timer);
        const text = fs.readFileSync(log, 'utf8');
        save(`${name}.log`, text);
        resolve({ status: late ? `nothing after ${ms / MINUTE} minutes` : status, text });
      };
      child.once('error', (e) => done(e.message));
      child.once('exit', (code) => done(code));
    });
  }

  // install.ps1 as the README runs it. Throws with the end of its output when it fails.
  async function installer(name, ...flags) {
    const run = await runToFile(name, ['-File', 'scripts\\install.ps1', ...flags], 15 * MINUTE);
    if (run.status !== 0) throw new Error(`scripts\\install.ps1 ${flags.join(' ')} ended with ${run.status}\n${lastLines(run.text, 15)}`);
  }

  // The two shortcuts' files: the Start menu's, then the one that runs at sign-in.
  const shortcuts = async () => (await query(`[Environment]::GetFolderPath('Programs') + '\\Anvil.lnk'; [Environment]::GetFolderPath('Startup') + '\\Anvil server.lnk'`)).split(/\r?\n/);
  const shortcut = async (file) => JSON.parse(await query(`$l = (New-Object -ComObject WScript.Shell).CreateShortcut(${quoted(file)}); @{ target = $l.TargetPath; args = $l.Arguments; cwd = $l.WorkingDirectory } | ConvertTo-Json -Compress`));
  const splitArgs = (args) => [...args.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);

  // ---- the installed server ---------------------------------------------------------------------

  const token = readToken || (() => fs.readFileSync(path.join(data(), 'client-token'), 'utf8').trim());
  const api = (method, route, body) => request(PORT, token(), method, route, body);
  const health = () => request(PORT, '', 'GET', '/api/health');
  const carrier = async (id) => (await api('GET', '/api/setup')).carriers.find((c) => c.id === id);
  async function needInstalled() {
    await health().catch(() => { throw notRun('the installed server does not answer'); });
  }

  // ---- the checks -------------------------------------------------------------------------------

  async function checkPermissions() {
    for (const name of ['.', 'token', 'client-token']) {
      const ok = await query(`$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $acl = Get-Acl -LiteralPath ${quoted(path.join(data(), name))}
        $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
        $acl.AreAccessRulesProtected -and $rules.Count -eq 1 -and $rules[0].IdentityReference.Value -eq $me`);
      if (ok !== 'True') throw new Error(`${name} has unexpected permissions`);
    }
  }

  async function install() {
    await stopTestServer();
    await installer('install-ps1');
    const wrong = [];
    const answer = await until(`/api/health on port ${PORT}`, health, 30 * 1000).catch((e) => { wrong.push(e.message); });
    for (const file of await shortcuts()) {
      if (!fs.existsSync(file)) {
        wrong.push(`there is no shortcut ${path.basename(file)}`);
        continue;
      }
      const link = await shortcut(file);
      for (const target of [link.target, ...splitArgs(link.args)]) if (!fs.existsSync(target)) wrong.push(`${path.basename(file)} points at ${target}, which is not there`);
    }
    await checkPermissions();
    if (wrong.length) throw new Error(wrong.join('\n'));
    return `install.ps1 ran, version ${answer.version} answers on port ${PORT}, both shortcuts point at files that exist, and only this user can read the tokens`;
  }

  let app = null; // the window opened as the Start menu shortcut opens it, kept for the next check
  let win = null;
  const errors = [];
  const shoot = (name) => win.screenshot({ path: path.join(outDir, name), animations: 'disabled', timeout: 30 * 1000 });

  async function closeApp() {
    if (!app) return;
    const child = app.process();
    await Promise.race([app.close().catch(() => {}), sleep(10 * 1000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
    app = null;
    win = null;
  }

  async function startMenu() {
    const [menu] = await shortcuts();
    if (!fs.existsSync(menu)) throw notRun('there is no Start menu shortcut');
    const link = await shortcut(menu);
    const [main] = splitArgs(link.args);
    const wrong = [];
    fs.mkdirSync(outDir, { recursive: true });

    // First the shortcut itself, as a click in the Start menu runs it, with a picture of the whole desktop.
    await runToFile('start-menu', encoded(`Start-Process -FilePath ${quoted(menu)}`));
    const windows = async () => (await query(`@(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains(${quoted(main)}) }).ProcessId`)).split(/\s+/).filter(Boolean);
    await sleep(15 * 1000);
    const title = await query('(Get-Process electron -ErrorAction SilentlyContinue | Where-Object MainWindowTitle).MainWindowTitle');
    const desktop = await query(`Add-Type -AssemblyName System.Windows.Forms, System.Drawing
      $area = [Windows.Forms.SystemInformation]::VirtualScreen
      $picture = New-Object Drawing.Bitmap $area.Width, $area.Height
      [Drawing.Graphics]::FromImage($picture).CopyFromScreen($area.Location, [Drawing.Point]::Empty, $area.Size)
      $picture.Save(${quoted(path.join(outDir, 'desktop.png'))})`).then(() => 'desktop.png', (e) => `no picture of the desktop (${e.message})`);
    const started = await windows();
    if (!started.length) wrong.push('the Start menu shortcut left no Anvil running');
    else if (!title) wrong.push('the Start menu shortcut started Anvil, but no window with a title showed');
    for (const id of started) try { process.kill(Number(id)); } catch { /* it ended by itself */ }
    await until('that window to close', async () => !(await windows()).length, 30 * 1000);

    // Then the same program and arguments under the test driver, which can look into the page and click.
    const { _electron } = require('playwright');
    app = await _electron.launch({ executablePath: link.target, args: ['--disable-gpu', ...splitArgs(link.args)], cwd: link.cwd || ROOT, env: realEnv(), timeout: MINUTE });
    win = await app.firstWindow({ timeout: MINUTE });
    win.on('pageerror', (e) => errors.push(e.message));
    win.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    try {
      await win.getByRole('heading', { name: 'Pick your AI' }).waitFor({ timeout: MINUTE });
      const shown = await win.locator('article.setup-ai[data-carrier="claude"] .setup-cmd').textContent();
      if (!(await carrier('claude')).installed && !shown.includes(CARRIERS.claude.windows)) wrong.push(`under Claude's name the Windows install command is missing: ${shown}`);
    } finally {
      await shoot('app.png').catch((e) => wrong.push(`no picture of the window: ${e.message}`));
    }
    if (errors.length) save('app.log', errors.join('\n'));
    if (wrong.length) throw new Error(wrong.join('\n'));
    return `the shortcut opened a window titled "${title}" (${desktop}), and it shows "Pick your AI" (app.png)${errors.length ? `, with ${errors.length} page errors (app.log)` : ''}`;
  }

  let clicked = null; // the tab the click opened, for the Claude check

  async function click() {
    if (!win) throw notRun('the window did not open');
    const had = (await carrier('claude')).installed;
    const expected = had ? CARRIERS.claude.login.join(' ') : CARRIERS.claude.windows;
    try {
      await win.locator('article.setup-ai[data-carrier="claude"] button.setup-ai-pick').click({ timeout: 30 * 1000 });
      // A fast install can put a code on screen before the screenshot completes. Never capture this tab.
      await until(`"${expected}" in the terminal tab`, async () => (await win.locator('.xterm-rows').allInnerTexts()).join('').replace(/\s/g, '').includes(expected.replace(/\s/g, '')), MINUTE);
      clicked = (await api('GET', '/api/setup/connect/claude')).agentId;
    } catch {
      throw new Error('could not confirm the command in the Claude tab');
    } finally {
      await closeApp();
    }
    return `a click on Claude opened a terminal tab running "${expected}"${had ? ' (Claude was already on this machine)' : ''}`;
  }

  async function vendor(id, name) {
    await needInstalled();
    const before = (await carrier(id)).installed;
    const agentId = id === 'claude' && clicked ? clicked : (await api('POST', `/api/setup/connect/${id}`, { again: true })).agentId;
    const tab = openTerminal(PORT, token(), agentId, 1000); // wide, so a long link stays on one line
    const login = CARRIERS[id].login.join(' ');
    // What the sign-in command has shown since it was started. A Windows terminal may draw a space as a cursor move.
    const started = new RegExp(`>\\s*${login.split(' ').join('\\s*')}`, 'g');
    const asked = () => {
      const text = tab.text();
      const last = [...text.matchAll(started)].pop();
      return last ? text.slice(last.index + last[0].length) : '';
    };
    let status = { stage: 'starting' };
    const read = async () => { status = await api('GET', `/api/setup/connect/${id}`).catch(() => status); };
    try {
      const end = Date.now() + VENDOR_MS;
      while (Date.now() < end && !tab.closed()) {
        await read();
        if (['failed', 'closed'].includes(status.stage) || (status.stage !== 'installing' && SIGN_IN.test(asked()))) break;
        await sleep(2000);
      }
      await sleep(10 * 1000); // a sign-in command that only printed an error has ended by now
      await read();
      // Only fixed descriptions leave this function. Even an error or close reason can contain a login link or code.
      if (['failed', 'closed'].includes(status.stage)) throw new Error(`${name} did not get to its sign-in`);
      if (status.stage !== 'login' || !SIGN_IN.test(asked())) throw new Error(`${name} showed no sign-in prompt`);
      if (!(await carrier(id)).installed) throw new Error(`the sign-in started, but Anvil does not find the ${name} program`);
      return `${before ? 'it was already on this machine' : "its vendor's installer ran"}, Anvil finds the program, and a sign-in prompt appeared`;
    } finally {
      tab.close();
      await api('POST', `/api/setup/connect/${id}/close`).catch(() => {});
    }
  }

  async function update() {
    await needInstalled();
    const found = async () => (await api('GET', '/api/setup')).carriers.filter((c) => c.installed).map((c) => c.id);
    const before = await found();
    await closeApp();
    await installer('install-again');
    await until(`/api/health on port ${PORT}`, health, 30 * 1000);
    const after = await found();
    const lost = before.filter((id) => !after.includes(id));
    await checkPermissions();
    if (lost.length) throw new Error(`after the second run Anvil no longer finds ${lost.join(', ')}`);
    // Reopen the actual installed window without capturing a sign-in tab, even on failure.
    const link = await shortcut((await shortcuts())[0]);
    app = await require('playwright')._electron.launch({ executablePath: link.target, args: ['--disable-gpu', ...splitArgs(link.args)], cwd: link.cwd || ROOT, env: realEnv(), timeout: MINUTE });
    try {
      const page = await app.firstWindow({ timeout: MINUTE });
      await page.getByRole('heading', { name: 'Pick your AI' }).waitFor({ timeout: MINUTE });
    } catch {
      throw new Error('the window did not show the setup page after the update');
    } finally {
      await closeApp();
    }
    return `the window reopened, the server answers, and Anvil still finds ${after.join(', ') || 'no CLI'}`;
  }

  // A new local user who is not an administrator runs the same install, as a scheduled task of its own.
  async function standardUser() {
    const base = path.join(path.parse(ROOT).root, 'anvil-std');
    const repo = path.join(base, 'anvil');
    const name = 'anvilstd';
    const task = 'anvil-standard-user';
    fs.cpSync(packageDir || ROOT, repo, { recursive: true, filter: (from) => !['node_modules', '.git'].includes(path.basename(from)) });
    const bundled = fs.existsSync(path.join(repo, 'runtime', 'node.zip'));
    const script = path.join(base, 'run.ps1');
    const result = path.join(base, 'result.json');
    const log = path.join(base, 'install.log');
    // Use the same two launchers as a zip download. Only the copy gets npm packages or user data.
    const run = (action, to) => `  cmd.exe /d /c ${quoted(`call "${path.join(repo, action + ' Anvil.cmd')}" ${bundled && action === 'Install' ? '-FetchGit' : ''} ${to} ${log} 2>&1`)}`;
    fs.writeFileSync(script, [
      "$ProgressPreference = 'SilentlyContinue'",
      `$env:ANVIL_PORT = '${USER_PORT}'`,
      ...(bundled ? [String.raw`$env:Path = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0"`] : []),
      '$out = @{}',
      'try {',
      '  $me = [Security.Principal.WindowsIdentity]::GetCurrent()',
      '  $out.admin = ([Security.Principal.WindowsPrincipal]$me).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
      "  $out.missing = @('LocalApplicationData','Programs','Startup' | Where-Object { -not [Environment]::GetFolderPath($_) })",
      "$env:CI = '1'",
      run('Install', '>'),
      '  $out.install = $LASTEXITCODE',
      `  $out.git = Test-Path -LiteralPath ${quoted(path.join(repo, 'runtime', 'git', 'cmd', 'git.exe'))}`,
      `  $out.version = (Invoke-RestMethod http://127.0.0.1:${USER_PORT}/api/health -TimeoutSec 10).version`,
      '} catch { $out.error = "$_" }',
      run('Uninstall', '>>'),
      '  $out.uninstall = $LASTEXITCODE',
      "  $out.shortcutsLeft = @(([Environment]::GetFolderPath('Programs', 'DoNotVerify') + '\\Anvil.lnk'), ([Environment]::GetFolderPath('Startup', 'DoNotVerify') + '\\Anvil server.lnk') | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | ForEach-Object { Split-Path -Leaf $_ })",
      `  try { $null = Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 -Uri "http://127.0.0.1:${USER_PORT}/api/health"; $out.stillUp = $true } catch { $out.stillUp = $false }`,
      "  $out.dataKept = Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'Anvil\\client-token')",
      `$out | ConvertTo-Json | Set-Content -Encoding ascii -LiteralPath ${quoted(`${result}.part`)}`,
      `Move-Item -LiteralPath ${quoted(`${result}.part`)} -Destination ${quoted(result)}`,
    ].join('\r\n'));
    try {
      // The password is made here, for an account that lasts only as long as this check. It is never printed.
      await query(`$secret = $env:ANVIL_STD
        New-LocalUser -Name ${name} -Password (ConvertTo-SecureString $secret -AsPlainText -Force) | Out-Null
        Add-LocalGroupMember -SID 'S-1-5-32-545' -Member ${name}
        Add-LocalGroupMember -SID 'S-1-5-32-559' -Member ${name}
        icacls ${quoted(base)} /grant '${name}:(OI)(CI)F' /t /q | Out-Null
        $action = New-ScheduledTaskAction -Execute ${quoted(powershell)} -Argument ${quoted(`-NoProfile -ExecutionPolicy Bypass -File "${script}"`)}
        Register-ScheduledTask -TaskName ${task} -Action $action -User "$env:COMPUTERNAME\\${name}" -Password $secret -RunLevel Limited | Out-Null
        Start-ScheduledTask -TaskName ${task}`, { extra: { ANVIL_STD: `Aa1!${crypto.randomBytes(18).toString('base64url')}` } });
      const end = Date.now() + 13 * MINUTE;
      while (!fs.existsSync(result) && Date.now() < end) await sleep(5000);
      const logged = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '(no install log)';
      save('install-standard-user.log', logged);
      if (!fs.existsSync(result)) {
        const state = await query(`$i = Get-ScheduledTaskInfo -TaskName ${task}; "$((Get-ScheduledTask -TaskName ${task}).State), last result $($i.LastTaskResult)"`).catch((e) => e.message);
        throw new Error(`the user's task gave no result (${state})\n${lastLines(logged, 12)}`);
      }
      const got = JSON.parse(fs.readFileSync(result, 'utf8'));
      console.log('Missing profile folders before install:', (got.missing || []).join(', ') || 'none');
      if (got.admin !== false) throw new Error('the new user turned out to be an administrator, so this shows nothing');
      if (got.install !== 0 || !got.version) throw new Error(`install.ps1 ended with ${got.install}; ${got.error || 'no health answer'}\n${lastLines(logged, 12)}`);
      if (bundled && !got.git) throw new Error('the test did not install a private Git');
      if (got.uninstall !== 0) throw new Error(`uninstall ended with ${got.uninstall}\n${lastLines(logged, 12)}`);
      const left = Array.isArray(got.shortcutsLeft) ? got.shortcutsLeft : got.shortcutsLeft ? [got.shortcutsLeft] : [];
      if (left.length) throw new Error(`standard-user uninstall left shortcuts: ${left.join(', ')}`);
      if (got.stillUp) throw new Error('the standard user server still answered after uninstall');
      if (!got.dataKept) throw new Error('standard-user uninstall removed the data folder, which it should keep');
      return `a new user without administrator rights installed and uninstalled it, and version ${got.version} answered (run as a scheduled task, without a desktop)`;
    } finally {
      await query(`Stop-ScheduledTask -TaskName ${task} -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName ${task} -Confirm:$false -ErrorAction SilentlyContinue
        Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains(${quoted(`${base}\\`)}) -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Remove-LocalUser -Name ${name} -ErrorAction SilentlyContinue`).catch((e) => console.log(`could not remove the test user: ${e.message}`));
    }
  }

  async function uninstall() {
    await installer('uninstall', '-Uninstall');
    const left = (await shortcuts()).filter((file) => fs.existsSync(file)).map((file) => path.basename(file));
    if (left.length) throw new Error(`still there after uninstall: ${left.join(', ')}`);
    await until('the server to stop', async () => !(await health().catch(() => null)), 30 * 1000);
    if (!fs.existsSync(path.join(data(), 'client-token'))) throw new Error('uninstall removed the data folder, which it should keep');
    return 'the shortcuts are gone, the server stopped, and the data folder is still there';
  }

  return {
    checks: [
      ['win-install', "The README's install steps work", install, 17 * MINUTE],
      ['win-app', 'Anvil from the Start menu shows "Pick your AI"', startMenu, 5 * MINUTE],
      ['win-click', 'Clicking Claude opens a terminal tab that installs it', click, 3 * MINUTE],
      ...VENDORS.map(([id, name]) => [`win-${id}`, `${name}: its installer runs and its sign-in starts`, () => vendor(id, name), VENDOR_MS + 2 * MINUTE]),
      ['win-update', 'Running the install again (the update) works', update, 17 * MINUTE],
      ['win-user', 'A user who is not an administrator can install it', standardUser, 16 * MINUTE],
      ['win-uninstall', 'Uninstall removes the shortcuts and stops the server', uninstall, 4 * MINUTE],
    ],
    cleanUp: closeApp,
  };
};
