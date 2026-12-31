<#
.SYNOPSIS
    FieldBridge local server.

.DESCRIPTION
    A tiny HTTP server (localhost only) that the FieldBridge browser extension talks to.

      data\data.bin       - the latest captured values (overwritten field by field), ENCRYPTED
      data\recovery\*.bin - crash-recovery records of the forms filled in (one per case), ENCRYPTED
      data\mapping.json   - which element each field is read from, and which fields it fills
                            (no patient data, so it stays readable)
      data\diagnostics.txt - how long FieldBridge's steps take, while that is turned on in the popup
                            (times, counts and names from the mapping; nothing from the page)

    Encryption: Windows DPAPI for the current user. Only this Windows account on this PC can read
    the .bin files; copied to another PC or opened by another account they are unreadable. There
    is no password or key to keep.

    Endpoints (each request must carry the header "X-FieldBridge: 1"; only the extension sends it,
    and web pages cannot, so no website can read or change anything here):
      GET    /health          -> {"ok":true}
      GET    /data            -> the captured values
      POST   /data            -> body {"fields":{"name":"value",...},"source":"<page url>"}; merges them
                                 ("name": null removes that one value)
      DELETE /data            -> clears the captured values
      GET    /mapping         -> contents of mapping.json
      POST   /mapping         -> replaces mapping.json with the body (must be valid JSON)
      GET    /recovery        -> list of the recovery records (no field values)
      GET    /recovery/<id>   -> one record
      PUT    /recovery/<id>   -> saves a record; body {"keepHours":72, ...record...}
      DELETE /recovery/<id>   -> deletes one record;  DELETE /recovery -> deletes them all
      GET    /diagnostics     -> {"path":"...","text":"..."}: the report of what is slow
      POST   /diagnostics     -> body {"lines":["..."]}; adds them, each with the time
      DELETE /diagnostics     -> clears the report

    Captured values are cleared when the server starts or stops. Recovery records are kept until
    they expire ("keepHours" after their last change, 72 by default) or are deleted from the popup:
    they are there to survive a crash.

    Binds to http://localhost:<Port>/ only, which needs no admin rights and is not reachable
    from other machines. Stop with Ctrl+C.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\FieldBridgeServer.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File .\FieldBridgeServer.ps1 -Port 9000 -LogReads
#>
param(
    [int]$Port = 8765,
    [string]$DataDir = '',
    [switch]$LogReads
)

$ErrorActionPreference = 'Stop'

if (-not $DataDir) { $DataDir = Join-Path $PSScriptRoot 'data' }
if (-not (Test-Path -LiteralPath $DataDir)) { New-Item -ItemType Directory -Path $DataDir | Out-Null }

$Utf8NoBom    = New-Object System.Text.UTF8Encoding $false
$DataFile     = Join-Path $DataDir 'data.bin'
$OldDataFile  = Join-Path $DataDir 'data.json'      # before 1.11: captured values in plain text
$RecoveryDir  = Join-Path $DataDir 'recovery'
$MappingFile  = Join-Path $DataDir 'mapping.json'
$DiagFile     = Join-Path $DataDir 'diagnostics.txt'
$DefaultKeepHours = 72
if (-not (Test-Path -LiteralPath $RecoveryDir)) { New-Item -ItemType Directory -Path $RecoveryDir | Out-Null }
$EmptyData    = "{`n  `"updatedAt`": null,`n  `"fields`": {}`n}"
$EmptyMapping = "{`n  `"_guide`": [`"Edit this in the FieldBridge extension's Options page. The full guide to every section is written here the first time the mapping is saved.`"],`n  `"sources`": {},`n  `"targets`": [],`n  `"clicks`": [],`n  `"formats`": {}`n}"

# ---------------------------------------------------------------- helpers

function Write-Log([string]$Text, [string]$Color = 'Gray') {
    Write-Host ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $Text) -ForegroundColor $Color
}

function Read-TextFile([string]$Path, [string]$Default) {
    if (Test-Path -LiteralPath $Path) {
        $t = [System.IO.File]::ReadAllText($Path, $Utf8NoBom)
        if ($t.Trim().Length -gt 0) { return $t }
    }
    return $Default
}

function Write-TextFile([string]$Path, [string]$Text) {
    [System.IO.File]::WriteAllText($Path, $Text, $Utf8NoBom)
}

# ---- encrypted files (Windows DPAPI, current user)

Add-Type -AssemblyName System.Security
$Entropy = $Utf8NoBom.GetBytes('FieldBridge patient data v1')
$UserScope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser

function Write-SecretFile([string]$Path, [string]$Text) {
    $bytes = [System.Security.Cryptography.ProtectedData]::Protect($Utf8NoBom.GetBytes($Text), $Entropy, $UserScope)
    $tmp = "$Path.tmp"
    [System.IO.File]::WriteAllBytes($tmp, $bytes)
    Move-Item -LiteralPath $tmp -Destination $Path -Force   # a crash mid-write never leaves half a file
}

# The text, or $Default when the file is missing or can't be read (another user's, or damaged).
function Read-SecretFile([string]$Path, [string]$Default) {
    if (-not (Test-Path -LiteralPath $Path)) { return $Default }
    try {
        $bytes = [System.Security.Cryptography.ProtectedData]::Unprotect([System.IO.File]::ReadAllBytes($Path), $Entropy, $UserScope)
        $t = $Utf8NoBom.GetString($bytes)
        if ($t.Trim().Length -gt 0) { return $t }
    } catch {
        Write-Log "Could not read $([System.IO.Path]::GetFileName($Path)) (made by another Windows user, or damaged)." 'Yellow'
    }
    return $Default
}

# Adds lines to the diagnostics report, with the time. Past 1 MB the older half is dropped.
function Add-Diagnostics([string]$Body) {
    $time = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    $text = ''
    foreach ($l in @((ConvertFrom-JsonSafe $Body).lines)) {
        $one = ([string]$l) -replace '\s+', ' '
        if ($one.Length -gt 2000) { $one = $one.Substring(0, 2000) }
        if ($one.Trim()) { $text += "$time $one`r`n" }
    }
    if (-not $text) { return }
    if ((Test-Path -LiteralPath $DiagFile) -and (Get-Item -LiteralPath $DiagFile).Length -gt 1MB) {
        $old = [System.IO.File]::ReadAllText($DiagFile, $Utf8NoBom)
        $cut = $old.IndexOf("`n", [int]($old.Length / 2)) + 1
        Write-TextFile $DiagFile $old.Substring($cut)
    }
    [System.IO.File]::AppendAllText($DiagFile, $text, $Utf8NoBom)
}

function Clear-Data {
    if (Test-Path -LiteralPath $DataFile) { Remove-Item -LiteralPath $DataFile -Force }
    if (Test-Path -LiteralPath $OldDataFile) { Remove-Item -LiteralPath $OldDataFile -Force }
}

# ---- recovery records: data\recovery\<id>.bin, each an encrypted JSON record

function Test-RecordId([string]$Id) { return $Id -match '^[A-Za-z0-9_-]{1,80}$' }
function Get-RecordPath([string]$Id) { return Join-Path $RecoveryDir "$Id.bin" }

# Deletes the records whose time is up. Returns the ones left, newest first.
function Get-Records {
    $now = [DateTimeOffset]::UtcNow
    $list = @()
    foreach ($f in Get-ChildItem -LiteralPath $RecoveryDir -Filter '*.bin' -File -ErrorAction SilentlyContinue) {
        $rec = $null
        try { $rec = ConvertFrom-JsonSafe (Read-SecretFile $f.FullName '') } catch { }
        $expired = $true
        if ($rec -and $rec.expires) {
            try { $expired = [DateTimeOffset]::Parse([string]$rec.expires) -lt $now } catch { }
        }
        if ($expired) { Remove-Item -LiteralPath $f.FullName -Force; continue }
        $list += $rec
    }
    return ,@($list | Sort-Object -Property { [string]$_.updated } -Descending)
}

function Save-Record([string]$Id, [string]$Body) {
    $rec = ConvertFrom-JsonSafe $Body
    if ($null -eq $rec) { throw 'Record body is empty.' }
    $hours = $DefaultKeepHours
    if ($rec.keepHours -and [double]$rec.keepHours -gt 0) { $hours = [Math]::Min([double]$rec.keepHours, 24 * 365) }
    $path = Get-RecordPath $Id
    $created = $null
    if (Test-Path -LiteralPath $path) {
        try { $created = (ConvertFrom-JsonSafe (Read-SecretFile $path '{}')).created } catch { }
    }
    $now = [DateTimeOffset]::Now
    if (-not $created) { $created = $now.ToString('o') }
    $rec.PSObject.Properties.Remove('keepHours')
    foreach ($p in @{ id = $Id; created = $created; updated = $now.ToString('o'); expires = $now.AddHours($hours).ToString('o'); keepHours = $hours }.GetEnumerator()) {
        $rec | Add-Member -NotePropertyName $p.Key -NotePropertyValue $p.Value -Force
    }
    Write-SecretFile $path ($rec | ConvertTo-Json -Depth 10 -Compress)
}

# The list for the popup: when, where and what it is named by, and how much it holds. No values.
function Get-RecordList {
    $out = foreach ($r in (Get-Records)) {
        [pscustomobject][ordered]@{
            id      = $r.id
            created = $r.created
            updated = $r.updated
            expires = $r.expires
            url     = $r.url
            title   = $r.title
            names   = $r.names
            fields  = @($r.fields).Count
            clicks  = @($r.clicks).Count
        }
    }
    return (ConvertTo-Json -InputObject @($out) -Depth 6 -Compress)
}

# PowerShell 7 turns ISO-looking strings into DateTime objects unless told not to,
# which would corrupt captured text such as "2026-11-20". Windows PowerShell 5.1 never does.
$script:JsonHasDateKind = (Get-Command ConvertFrom-Json).Parameters.ContainsKey('DateKind')
function ConvertFrom-JsonSafe([string]$Text) {
    if ($script:JsonHasDateKind) { return ($Text | ConvertFrom-Json -DateKind String) }
    return ($Text | ConvertFrom-Json)
}

function Read-Body($Request) {
    $reader = New-Object System.IO.StreamReader($Request.InputStream, $Utf8NoBom)
    try { return $reader.ReadToEnd() } finally { $reader.Close() }
}

function Send-Response($Context, [int]$Status, [string]$Body) {
    $res = $Context.Response
    $res.StatusCode = $Status
    # Access-Control-* headers only for the extension itself (it normally needs none: it has
    # permission for localhost). Web pages get none, so they may not read anything here.
    $origin = [string]$Context.Request.Headers['Origin']
    if ($origin -match '^chrome-extension://[a-p]{32}$') {
        $res.AddHeader('Access-Control-Allow-Origin', $origin)
        $res.AddHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
        $res.AddHeader('Access-Control-Allow-Headers', 'Content-Type, X-FieldBridge')
        $res.AddHeader('Access-Control-Allow-Private-Network', 'true')
    }
    $res.AddHeader('Cache-Control', 'no-store')
    if ($Body) {
        $res.ContentType = 'application/json; charset=utf-8'
        $bytes = $Utf8NoBom.GetBytes($Body)
        $res.ContentLength64 = $bytes.Length
        $res.OutputStream.Write($bytes, 0, $bytes.Length)
    } else {
        $res.ContentLength64 = 0
    }
    $res.OutputStream.Close()
    $res.Close()
}

function ConvertTo-ErrorJson([string]$Message) {
    return (@{ error = $Message } | ConvertTo-Json -Compress)
}

# Merge {"fields":{name:value}} into data.json. Each field is overwritten with the latest value;
# fields that are not in the request are left alone.
function Merge-Data([string]$Body) {
    $incoming = ConvertFrom-JsonSafe $Body
    if ($null -eq $incoming -or $null -eq $incoming.fields) { throw "Body must contain a 'fields' object." }

    $current = ConvertFrom-JsonSafe (Read-SecretFile $DataFile $EmptyData)
    if ($null -eq $current) { $current = ConvertFrom-JsonSafe $EmptyData }
    if ($null -eq $current.fields) {
        $current | Add-Member -NotePropertyName fields -NotePropertyValue (New-Object PSObject) -Force
    }

    $now    = (Get-Date).ToString('o')
    $source = [string]$incoming.source
    $names  = @()
    foreach ($p in $incoming.fields.PSObject.Properties) {
        if (-not $p.Name) { continue }
        if ($null -eq $p.Value) {
            # null = forget this one value (e.g. "Clear" in the popup or Options); the others stay.
            $current.fields.PSObject.Properties.Remove($p.Name)
            $names += $p.Name
            continue
        }
        $entry = [pscustomobject][ordered]@{
            value     = [string]$p.Value
            updatedAt = $now
            source    = $source
        }
        $current.fields | Add-Member -NotePropertyName $p.Name -NotePropertyValue $entry -Force
        $names += $p.Name
    }
    $current | Add-Member -NotePropertyName updatedAt -NotePropertyValue $now -Force
    Write-SecretFile $DataFile ($current | ConvertTo-Json -Depth 10)
    return ,$names
}

# ---------------------------------------------------------------- request handling

function Invoke-Request($Context) {
    $req    = $Context.Request
    $method = $req.HttpMethod.ToUpperInvariant()
    $path   = $req.Url.AbsolutePath.TrimEnd('/').ToLowerInvariant()
    if ($path -eq '') { $path = '/' }

    if ($method -eq 'OPTIONS') { Send-Response $Context 204 ''; return }

    # Only the extension: it sends this header; a web page can't without asking first (OPTIONS,
    # which is answered without permission above). A request from a web page also names its origin.
    $origin = [string]$req.Headers['Origin']
    if ($req.Headers['X-FieldBridge'] -ne '1' -or ($origin -and $origin -notmatch '^chrome-extension://')) {
        Write-Log "Refused $method $path from $(if ($origin) { $origin } else { 'a program without the FieldBridge header' })" 'Red'
        Send-Response $Context 403 (ConvertTo-ErrorJson 'Only the FieldBridge extension may use this server.')
        return
    }

    try {
        switch ("$method $path") {
            'GET /' {
                Send-Response $Context 200 '{"name":"FieldBridge","endpoints":["GET /health","GET /data","POST /data","DELETE /data","GET /mapping","POST /mapping","GET /recovery","GET /recovery/<id>","PUT /recovery/<id>","DELETE /recovery/<id>","DELETE /recovery","GET /diagnostics","POST /diagnostics","DELETE /diagnostics"]}'
            }
            'GET /health' {
                Send-Response $Context 200 '{"ok":true}'
            }
            'GET /data' {
                if ($LogReads) { Write-Log "GET /data" }
                Send-Response $Context 200 (Read-SecretFile $DataFile $EmptyData)
            }
            'POST /data' {
                $names = Merge-Data (Read-Body $req)
                Write-Log ("Saved {0} field(s): {1}" -f $names.Count, ($names -join ', ')) 'Green'
                Send-Response $Context 200 ('{"ok":true,"updated":' + $names.Count + '}')
            }
            'DELETE /data' {
                Clear-Data
                Write-Log 'Data cleared' 'Yellow'
                Send-Response $Context 200 '{"ok":true}'
            }
            'GET /mapping' {
                if ($LogReads) { Write-Log "GET /mapping" }
                Send-Response $Context 200 (Read-TextFile $MappingFile $EmptyMapping)
            }
            { $_ -eq 'POST /mapping' -or $_ -eq 'PUT /mapping' } {
                $body = Read-Body $req
                $parsed = ConvertFrom-JsonSafe $body   # throws on invalid JSON
                if ($null -eq $parsed) { throw 'Mapping body is empty.' }
                Write-TextFile $MappingFile $body
                Write-Log 'Mapping saved' 'Cyan'
                Send-Response $Context 200 '{"ok":true}'
            }
            'GET /diagnostics' {
                Send-Response $Context 200 ([pscustomobject]@{ path = $DiagFile; text = [string](Read-TextFile $DiagFile '') } | ConvertTo-Json)
            }
            'POST /diagnostics' {
                Add-Diagnostics (Read-Body $req)
                Send-Response $Context 200 '{"ok":true}'
            }
            'DELETE /diagnostics' {
                if (Test-Path -LiteralPath $DiagFile) { Remove-Item -LiteralPath $DiagFile -Force }
                Write-Log 'Diagnostics report cleared' 'Yellow'
                Send-Response $Context 200 '{"ok":true}'
            }
            'GET /recovery' {
                Send-Response $Context 200 (Get-RecordList)
            }
            'DELETE /recovery' {
                Get-ChildItem -LiteralPath $RecoveryDir -Filter '*.bin' -File | Remove-Item -Force
                Write-Log 'All recovery records deleted' 'Yellow'
                Send-Response $Context 200 '{"ok":true}'
            }
            { $_ -match '^(GET|PUT|POST|DELETE) /recovery/([^/]+)$' } {
                $null = $_ -match '^(GET|PUT|POST|DELETE) /recovery/([^/]+)$'   # $Matches of the test above stays in its own scope
                $id = $Matches[2]
                if (-not (Test-RecordId $id)) { throw "Bad record id." }
                $file = Get-RecordPath $id
                switch ($Matches[1]) {
                    'GET' {
                        $null = Get-Records   # drops expired ones first
                        if (-not (Test-Path -LiteralPath $file)) { Send-Response $Context 404 (ConvertTo-ErrorJson 'No such record (it may have expired).'); return }
                        Send-Response $Context 200 (Read-SecretFile $file '{}')
                    }
                    'DELETE' {
                        if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
                        Write-Log 'Recovery record deleted' 'Yellow'
                        Send-Response $Context 200 '{"ok":true}'
                    }
                    default {
                        $isNew = -not (Test-Path -LiteralPath $file)
                        Save-Record $id (Read-Body $req)
                        if ($isNew) { Write-Log 'Recovery record started' 'Cyan'; $null = Get-Records }
                        Send-Response $Context 200 '{"ok":true}'
                    }
                }
            }
            default {
                Send-Response $Context 404 (ConvertTo-ErrorJson "Not found: $method $path")
            }
        }
    } catch {
        $msg = $_.Exception.Message
        Write-Log "ERROR $method $path : $msg" 'Red'
        try { Send-Response $Context 500 (ConvertTo-ErrorJson $msg) } catch { }
    }
}

# ---------------------------------------------------------------- main

# Captured data never outlives the server: it is cleared on start (covers crashes, power loss or a
# killed process), on Ctrl+C, and when the console window is closed or Windows logs off / shuts down.
# (Recovery records are not: they are kept until they expire, to survive exactly those cases.)
Clear-Data
$null = Get-Records   # drop expired recovery records
if (-not (Test-Path -LiteralPath $MappingFile)) { Write-TextFile $MappingFile $EmptyMapping }

# Closing the window (X), logoff and shutdown kill PowerShell without running 'finally' blocks, so a
# small native console handler clears the file in those cases. It runs on its own thread, which is
# why it is C# rather than a PowerShell script block.
try {
    Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class FieldBridgeExitHandler {
    private delegate bool HandlerRoutine(int ctrlType);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetConsoleCtrlHandler(HandlerRoutine handler, bool add);

    private static HandlerRoutine handler;   // kept in a field so it is never garbage-collected
    private static string path;
    private static string text;

    public static void Register(string dataPath, string emptyText) {
        path = dataPath;
        text = emptyText;
        handler = OnConsoleEvent;
        SetConsoleCtrlHandler(handler, true);
    }

    // 0 = Ctrl+C, 1 = Ctrl+Break (PowerShell handles those), 2 = window closed, 5 = logoff, 6 = shutdown.
    private static bool OnConsoleEvent(int ctrlType) {
        if (ctrlType >= 2) {
            try { File.Delete(path); } catch { }
        }
        return false;   // let the default handling continue
    }
}
'@
    [FieldBridgeExitHandler]::Register($DataFile, '')
} catch {
    Write-Log "Could not register the window-close handler ($($_.Exception.Message)). Data is still cleared on Ctrl+C and on the next start." 'Yellow'
}

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
try {
    $listener.Start()
} catch {
    Write-Log "Could not start on port ${Port}: $($_.Exception.Message)" 'Red'
    Write-Log "Is another copy already running? Try a different port with -Port and set the same port in the extension options." 'Red'
    exit 1
}

Write-Log "FieldBridge server listening on http://localhost:$Port/" 'Green'
Write-Log "Data:     $DataFile (encrypted for this Windows user)"
Write-Log "Recovery: $RecoveryDir (encrypted; each record is kept until it expires)"
Write-Log "Mapping:  $MappingFile"
Write-Log 'Press Ctrl+C to stop. Captured data is cleared when the server stops or starts.'

try {
    while ($listener.IsListening) {
        $task = $listener.GetContextAsync()
        # Wait in short slices so Ctrl+C is noticed between them.
        while (-not $task.AsyncWaitHandle.WaitOne(500)) { }
        $context = $null
        try { $context = $task.GetAwaiter().GetResult() } catch { continue }
        Invoke-Request $context
    }
} finally {
    if ($listener.IsListening) { $listener.Stop() }
    $listener.Close()
    try { Clear-Data } catch { }
    Write-Log 'Server stopped. Captured data cleared.' 'Yellow'
}
