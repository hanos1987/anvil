# Installs Anvil for the Windows user who runs it, from this folder, and updates it when run again. No administrator rights.
#
#   powershell -ExecutionPolicy Bypass -File scripts\install.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Uninstall
#
# It checks for Node 22.12 or later and git, runs `npm ci`, makes %LOCALAPPDATA%\Anvil readable by this user only, adds Anvil to
# the Start menu, has the server start with no window at every sign-in (a shortcut in the Startup folder) and starts it now.
# -Uninstall removes the two shortcuts and stops Anvil. It keeps %LOCALAPPDATA%\Anvil and this folder.
[CmdletBinding()]
param([switch]$Uninstall, [switch]$FetchGit)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
# A PowerShell 7 further up may have left its own module folders here, and Windows PowerShell cannot load those.
if ($PSVersionTable['PSEdition'] -ne 'Core') {
    $env:PSModulePath = (@($env:PSModulePath -split ';' | Where-Object { $_ -match 'WindowsPowerShell' })) -join ';'
}

$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$data = Join-Path $env:LOCALAPPDATA 'Anvil'
# A new account may have no Startup folder until the first desktop sign-in.
function Get-MenuFolder([string]$name) {
    $option = if ($Uninstall) { 'DoNotVerify' } else { 'Create' }
    $folder = [Environment]::GetFolderPath($name, $option)
    if (-not $folder) { throw "Windows could not locate the $name folder for this account." }
    return $folder
}
$menuLink = Join-Path (Get-MenuFolder 'Programs') 'Anvil.lnk'
$startupLink = Join-Path (Get-MenuFolder 'Startup') 'Anvil server.lnk'
$electron = Join-Path $repo 'node_modules\electron\dist\electron.exe'
$port = 11460
if ($env:ANVIL_PORT) { $port = [int]$env:ANVIL_PORT }

function Fail([string]$message) {
    $prefix = if ($Uninstall) { 'Anvil was not fully uninstalled' } else { 'Anvil was not installed' }
    Write-Host ''
    Write-Host "${prefix}: $message" -ForegroundColor Red
    exit 1
}

# Anvil's own programs: node and Electron processes whose command line names one of these paths in this folder. Never this
# script's own ancestors, which matters when it is run from a terminal inside Anvil.
function Get-OwnProcess([string[]]$paths) {
    $all = @(Get-CimInstance Win32_Process)
    $byId = @{}
    foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }
    $parents = @{}
    $id = [int]$PID
    while ($id -and -not $parents.ContainsKey($id)) {
        $parents[$id] = $true
        $cur = $byId[$id]
        if (-not $cur) { break }
        $parentId = [int]$cur.ParentProcessId
        if (-not $parentId -or $parentId -eq $id) { break }
        $parent = $byId[$parentId]
        # Windows reuses process IDs once a parent exits; a younger process with that ID is not an ancestor.
        if (-not $parent -or -not $cur.CreationDate -or -not $parent.CreationDate -or $parent.CreationDate -gt $cur.CreationDate) { break }
        $id = $parentId
    }
    $rank = {
        param($line)
        if ($line.IndexOf("$repo\bin\anvil-server.js", [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
            $line.IndexOf("$repo\app\start-server.js", [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
            $line.IndexOf("$repo\app\main.js", [StringComparison]::OrdinalIgnoreCase) -ge 0) { return 0 }
        return 1
    }
    @(
        $all | Where-Object {
            ($_.Name -ieq 'node.exe' -or $_.Name -ieq 'electron.exe') -and
            $_.CommandLine -and
            -not $parents.ContainsKey([int]$_.ProcessId) -and
            @(
                $norm = $_.CommandLine.Replace('/', '\')
                $paths | Where-Object { $norm.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 }
            ).Count -gt 0
        } | Sort-Object { & $rank $_.CommandLine.Replace('/', '\') }, ProcessId
    )
}

function Stop-OwnProcess([string[]]$paths) {
    $stopped = @{}
    $errors = @()
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    while ($true) {
        $found = @(Get-OwnProcess $paths)
        if ($found.Count -eq 0) { break }
        $handles = @()
        foreach ($process in $found) {
            $id = [int]$process.ProcessId
            $created = $process.CreationDate
            $key = if ($created) { "$id`:$($created.Ticks)" } else { "$id" }
            $live = Get-Process -Id $id -ErrorAction SilentlyContinue
            if (-not $live) { continue }
            if ($created) {
                try {
                    if ([Math]::Abs(($live.StartTime.ToUniversalTime() - $created.ToUniversalTime()).TotalSeconds) -gt 5) { continue }
                } catch { continue }
            }
            try {
                Stop-Process -InputObject $live -Force -ErrorAction Stop
                $stopped[$key] = $true
                $handles += $live
            } catch {
                if (Get-Process -Id $id -ErrorAction SilentlyContinue) {
                    $errors += "$($process.Name) ($id): $($_.Exception.Message)"
                } else {
                    $stopped[$key] = $true
                }
            }
        }
        foreach ($live in $handles) {
            try { $null = $live.WaitForExit(5000) } catch { }
        }
        if ([DateTime]::UtcNow -ge $deadline) { break }
        Start-Sleep -Milliseconds 200
    }
    $remaining = @(Get-OwnProcess $paths)
    if ($remaining.Count -gt 0) {
        $detail = ($remaining | ForEach-Object { "$($_.Name) ($($_.ProcessId))" }) -join ', '
        if ($errors.Count -gt 0) { $detail = "$detail; $($errors[0])" }
        Fail "could not stop Anvil's running programs: $detail"
    }
    return $stopped.Count
}

function Test-Server {
    try {
        return (Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 -Uri "http://127.0.0.1:$port/api/health").StatusCode -eq 200
    } catch {
        return $false
    }
}

$stateFile = Join-Path $data 'install.json'
function Read-InstallState {
    if (-not (Test-Path -LiteralPath $stateFile)) { return $null }
    try { return [IO.File]::ReadAllText($stateFile) | ConvertFrom-Json } catch { return $null }
}

if ($Uninstall) {
    foreach ($link in $menuLink, $startupLink) {
        if (Test-Path -LiteralPath $link) { Remove-Item -LiteralPath $link -Force }
    }
    $before = Read-InstallState
    $otherFolder = $before -and $before.PSObject.Properties['repo'] -and $before.repo -and
        ($before.repo.TrimEnd('\') -ine $repo.TrimEnd('\'))
    $stopped = Stop-OwnProcess @("$repo\")
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    while ((Test-Server) -and [DateTime]::UtcNow -lt $deadline) {
        $stopped += Stop-OwnProcess @("$repo\")
        Start-Sleep -Milliseconds 250
    }
    if (Test-Server) {
        if ($otherFolder) {
            Write-Host "Note: a server on port $port from another folder ($($before.repo)) is still running and was left alone."
        } else {
            Fail "Anvil's shortcuts were removed, but the server on port $port is still answering."
        }
    }
    Write-Host "Anvil's shortcuts are removed and $stopped of its programs were stopped, with any agents they were running."
    Write-Host "Your data is still in $data, and the program in $repo."
    exit 0
}

. (Join-Path $PSScriptRoot 'windows-tools.ps1')
$runtime = Join-Path $repo 'runtime'
$archive = Join-Path $runtime 'node.zip'
if (Test-Path -LiteralPath $archive) {
    $arch = (Get-Content -LiteralPath (Join-Path $runtime 'arch.txt') -Raw).Trim()
    $tools = Get-AnvilTools $arch
    $bundle = Join-Path $runtime 'node'
    if (-not (Test-Path -LiteralPath $bundle)) {
        Write-Host "Unpacking Node and npm inside $runtime..."
        Expand-Tools $archive $tools.nodeHash $bundle
    }
    $nodeDir = Join-Path $bundle $tools.nodeName
    if (-not (Test-Path -LiteralPath (Join-Path $nodeDir 'node.exe'))) { Fail 'The included Node program is missing.' }
    $env:Path = "$nodeDir;$env:Path"
}
$found = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $found) {
    Fail "Node 22.12 or later is needed. Install it with:`n  winget install OpenJS.NodeJS.LTS`nThen open a new PowerShell window and run this again."
}
$node = $found.Source
$version = & $node --version
if ([version]$version.TrimStart('v') -lt [version]'22.12.0') {
    Fail "Node $version is too old: 22.12 or later is needed. Install it with:`n  winget install OpenJS.NodeJS.LTS`nThen open a new PowerShell window and run this again."
}
$gitDir = Join-Path $runtime 'git\cmd'
$gitExe = Join-Path $gitDir 'git.exe'
if (-not (Test-Path -LiteralPath $gitExe) -and -not (Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue)) {
    $tools = Get-AnvilTools (& $node -p 'process.arch')
    $agree = $FetchGit -or ((Read-Host "Git is missing. Download MinGit from Git for Windows (about 53 MB) into $runtime for Anvil only? [y/N]") -match '^(y|yes)$')
    if ($agree) {
        New-Item -ItemType Directory -Path $runtime -Force | Out-Null
        $zip = [IO.Path]::GetTempFileName()
        try {
            $ProgressPreference = 'SilentlyContinue'
            Invoke-WebRequest -Uri $tools.gitUrl -UseBasicParsing -OutFile $zip
            Expand-Tools $zip $tools.gitHash (Join-Path $runtime 'git')
        } finally {
            Remove-Item -LiteralPath $zip -Force
        }
    }
}
if (Test-Path -LiteralPath $gitExe) { $env:Path = "$gitDir;$env:Path" }
if (-not (Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue)) {
    Fail "git is needed. Install it with:`n  winget install Git.Git`nThen open a new PowerShell window and run this again."
}
& git.exe --version
if ($LASTEXITCODE) { Fail 'Git could not start.' }
$npm = Join-Path (Split-Path -Parent $node) 'npm.cmd'
if (-not (Test-Path -LiteralPath $npm)) { $npm = 'npm.cmd' }

# The server first: it is started again at the end, with the new code.
$stoppedServer = Stop-OwnProcess @("$repo\bin\anvil-server.js", "$repo\server\index.js")
if ($stoppedServer -gt 0) {
    $deadline = [DateTime]::UtcNow.AddSeconds(5)
    while ((Test-Server) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 250 }
}
if (Test-Server) { Fail "something else already answers on port $port (an Anvil from another folder?). Stop it first." }

# Replace the access list, including explicit grants left by older installs. Combining
# icacls /inheritance:r and /grant:r kept the profile's SYSTEM and Administrators entries.
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
function Protect-AnvilPath([string]$file, [bool]$directory) {
    $item = Get-Item -Force -LiteralPath $file
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Fail "cannot set permissions on a link: $file" }
    if ($directory) {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $flags = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    } else {
        $acl = [Security.AccessControl.FileSecurity]::new()
        $flags = [Security.AccessControl.InheritanceFlags]::None
    }
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', $flags, 'None', 'Allow'))
    Set-Acl -LiteralPath $file -AclObject $acl
    $actual = Get-Acl -LiteralPath $file
    $rules = $actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if (-not $actual.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value -or
        $rules[0].AccessControlType -ne 'Allow' -or $rules[0].InheritanceFlags -ne $flags -or $rules[0].FileSystemRights -ne 'FullControl') {
        Fail "Windows could not limit access to this account: $file"
    }
}
New-Item -ItemType Directory -Force -Path $data | Out-Null
Protect-AnvilPath $data $true
$secrets = Join-Path $data 'secrets'
New-Item -ItemType Directory -Force -Path $secrets | Out-Null
Protect-AnvilPath $secrets $true
$tokens = @((Join-Path $data 'token'), (Join-Path $data 'client-token'))
foreach ($file in $tokens) {
    if (Test-Path -LiteralPath $file) { Protect-AnvilPath $file $false }
}

# npm ci only when the packages changed: it replaces files that running agents and the open window hold.
$hash = [Security.Cryptography.SHA256]::Create().ComputeHash([IO.File]::ReadAllBytes((Join-Path $repo 'package-lock.json')))
$lock = [BitConverter]::ToString($hash)
$before = Read-InstallState
$installed = $before -and $before.PSObject.Properties['lock'] -and $before.lock -eq $lock -and $before.repo -eq $repo -and
    (Test-Path -LiteralPath (Join-Path $repo 'node_modules\.package-lock.json'))
if (-not $installed) {
    $closed = Stop-OwnProcess @("$repo\")
    if ($closed) { Write-Host "Closed $closed running Anvil programs, since their files are about to change. Agents that were running have ended." }
    Write-Host 'Installing the packages (npm ci)...'
    Push-Location -LiteralPath $repo
    try {
        & $npm ci --no-audit --no-fund
        $code = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($code -ne 0) { Fail "npm ci failed (exit code $code). The lines above say why." }
}
& $node (Join-Path $repo 'scripts\electron-unpack.js')
if ($LASTEXITCODE -ne 0) { Fail 'Electron could not be unpacked. The lines above say why.' }

# The token files, made now so that they are there before anything reads them.
& $node (Join-Path $repo 'bin\anvil-server.js') --init
if ($LASTEXITCODE -ne 0) { Fail "the data folder $data could not be set up." }
foreach ($file in $tokens) { Protect-AnvilPath $file $false }
$state = @{ repo = $repo; node = $node; lock = $lock; port = $port } | ConvertTo-Json
[IO.File]::WriteAllText($stateFile, $state, (New-Object Text.UTF8Encoding($false)))

# Both shortcuts run Electron, which opens no console window.
$shell = New-Object -ComObject WScript.Shell
function New-Shortcut([string]$file, [string]$script, [string]$about) {
    $link = $shell.CreateShortcut($file)
    $link.TargetPath = $electron
    $link.Arguments = '"' + (Join-Path $repo $script) + '"'
    $link.WorkingDirectory = $repo
    $link.IconLocation = (Join-Path $repo 'app\icon.ico') + ',0'
    $link.Description = $about
    $link.Save()
}
New-Shortcut $menuLink 'app\main.js' 'Anvil'
New-Shortcut $startupLink 'app\start-server.js' 'Starts the Anvil server at sign-in'

Write-Host 'Starting the server...'
Start-Process -FilePath $startupLink
for ($i = 0; $i -lt 120 -and -not (Test-Server); $i++) { Start-Sleep -Milliseconds 500 }
if (-not (Test-Server)) {
    $log = Join-Path $data 'logs\server.log'
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 20 | Write-Host }
    Fail "the server did not answer on port $port. Its log is $log"
}
Write-Host ''
Write-Host 'Anvil is installed. Open it from the Start menu.'
exit 0
