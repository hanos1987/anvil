# Shared by the ZIP build and the installer. Preserve the original Node archive, including npm and its licenses.
function Get-AnvilTools([string]$arch) {
    switch ($arch) {
        'x64' {
            $nodeHash = 'd2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e'
            $gitHash = 'e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28'
            $gitArch = '64-bit'
        }
        'arm64' {
            $nodeHash = '41319cc1ed09ff2ec785fcc23343867d03e9479c5ebed3546a7fa50fb220729a'
            $gitHash = '84ae1d8b39131a6ad363004a3681cc9fa7490ce8eb82bc4f956fa047a2701caf'
            $gitArch = 'arm64'
        }
        default { throw "No Windows test package for $arch." }
    }
    $nodeName = "node-v26.15.1-win-$arch"
    return @{
        nodeName = $nodeName
        nodeUrl = "https://nodejs.org/dist/v26.15.1/$nodeName.zip"
        nodeHash = $nodeHash
        gitUrl = "https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-$gitArch.zip"
        gitHash = $gitHash
    }
}

function Confirm-Archive([string]$zip, [string]$expected) {
    if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $expected) {
        throw "Checksum mismatch for $zip. Nothing was unpacked."
    }
}

function Expand-Tools([string]$zip, [string]$expected, [string]$destination) {
    Confirm-Archive $zip $expected
    $temp = "$destination-$([Guid]::NewGuid().ToString('N'))"
    New-Item -ItemType Directory -Path $temp | Out-Null
    try {
        & "$env:SystemRoot\System32\tar.exe" -xf $zip -C $temp
        if ($LASTEXITCODE) { throw "Could not unpack $zip. Try a shorter folder name." }
        [IO.Directory]::Move($temp, $destination)
    } finally {
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
    }
}
