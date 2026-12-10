# Brings this FieldBridge folder up to date from GitHub (ChainedSun/FieldBridge).
# Run it through Update-FieldBridge.bat. Needs nothing but Windows PowerShell and internet.
# Only FieldBridge's own files are replaced; your settings live in the browser, and
# server\data is never touched.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # the progress bar makes downloads in Windows PowerShell very slow
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$repo = 'ChainedSun/FieldBridge'
$branch = 'main'
$root = Split-Path -Parent $PSScriptRoot
$stamp = Join-Path $root '.fieldbridge-commit'   # which GitHub version this folder holds
$headers = @{ 'User-Agent' = 'FieldBridge-Updater'; 'Accept' = 'application/vnd.github+json' }

function Say($text, $color = 'Gray') { Write-Host $text -ForegroundColor $color }
function Get-FieldBridgeVersion {
    try { (Get-Content (Join-Path $root 'extension\manifest.json') -Raw | ConvertFrom-Json).version } catch { '?' }
}

Say "FieldBridge update" 'Cyan'
Say "Folder: $root"
Say ""

if (Test-Path (Join-Path $root '.git')) {
    Say "This folder is a Git working copy (the development PC). Update it with git pull instead." 'Yellow'
    exit 1
}

$before = Get-FieldBridgeVersion
$old = if (Test-Path $stamp) { (Get-Content $stamp -Raw).Trim() } else { $null }
$work = Join-Path ([IO.Path]::GetTempPath()) ("FieldBridge-update-" + [Guid]::NewGuid().ToString('N'))
$changes = $null

try {
    Say "Checking GitHub for a new version..."
    $latest = Invoke-RestMethod "https://api.github.com/repos/$repo/commits/$branch" -Headers $headers
    $new = $latest.sha
    if ($old -eq $new) {
        Say ""
        Say "Already up to date (version $before)." 'Green'
        exit 0
    }

    # What changed since this folder's version (unknown on the first run).
    if ($old) {
        try {
            $changes = Invoke-RestMethod "https://api.github.com/repos/$repo/compare/$old...$new" -Headers $headers
            Say ""
            Say "What's new:" 'Cyan'
            $changes.commits | ForEach-Object { Say ("  - " + ($_.commit.message -split "`n")[0]) }
        } catch { $changes = $null }
    }

    Say ""
    Say "Downloading..."
    New-Item -ItemType Directory -Path $work | Out-Null
    $zip = Join-Path $work 'fieldbridge.zip'
    Invoke-WebRequest "https://codeload.github.com/$repo/zip/$new" -OutFile $zip -UseBasicParsing -Headers @{ 'User-Agent' = 'FieldBridge-Updater' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, (Join-Path $work 'x'))
    $src = Get-ChildItem (Join-Path $work 'x') -Directory | Select-Object -First 1
    if (-not (Test-Path (Join-Path $src.FullName 'extension\manifest.json'))) { throw "the download does not look like FieldBridge." }

    # Copy every file over the folder (this script included; Windows PowerShell has already read it).
    Get-ChildItem $src.FullName -Recurse -File -Force | ForEach-Object {
        $rel = $_.FullName.Substring($src.FullName.Length + 1)
        $dest = Join-Path $root $rel
        New-Item -ItemType Directory -Path (Split-Path $dest) -Force | Out-Null
        Copy-Item $_.FullName $dest -Force
    }
    # Files that FieldBridge no longer has.
    if ($changes) {
        $changes.files | Where-Object { $_.status -eq 'removed' } | ForEach-Object {
            $gone = Join-Path $root ($_.filename -replace '/', '\')
            if (Test-Path $gone) { Remove-Item $gone -Force }
        }
    }
    Set-Content $stamp $new
} catch {
    Say ""
    Say "The update did not finish: $($_.Exception.Message)" 'Red'
    Say "Check the internet connection and run this again."
    exit 1
} finally {
    if (Test-Path $work) { Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue }
}

$after = Get-FieldBridgeVersion
Say ""
Say "Updated: version $before -> $after." 'Green'
Say ""
Say "Next:" 'Cyan'
$files = if ($changes) { @($changes.files | ForEach-Object { $_.filename }) } else { @('extension/', 'server/') }
$extension = $files | Where-Object { $_ -like 'extension/*' }
$server = $files | Where-Object { $_ -like 'server/*' -and $_ -notlike 'server/Update-FieldBridge.*' }
if ($extension) {
    Say "  1. In each browser, open its extensions page (chrome://extensions, opera://extensions...) and click the reload arrow on FieldBridge."
    Say "  2. Refresh the target and source pages (F5)."
}
if ($server) {
    Say "  - Close the FieldBridge server window and start it again with Start-Server.bat."
}
if (-not $extension -and -not $server) {
    Say "  Nothing to reload."
}
