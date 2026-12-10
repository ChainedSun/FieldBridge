<#
.SYNOPSIS
    FieldBridge local server.

.DESCRIPTION
    A tiny HTTP server (localhost only) that the FieldBridge browser extension talks to.

      data\data.json     - the latest captured values (overwritten field by field)
      data\mapping.json  - which element each field is read from, and which fields it fills

    Endpoints:
      GET    /health    -> {"ok":true}
      GET    /data      -> contents of data.json
      POST   /data      -> body {"fields":{"name":"value",...},"source":"<page url>"}; merges into data.json
                           ("name": null removes that one value)
      DELETE /data      -> clears data.json
      GET    /mapping   -> contents of mapping.json
      POST   /mapping   -> replaces mapping.json with the body (must be valid JSON)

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
$DataFile     = Join-Path $DataDir 'data.json'
$MappingFile  = Join-Path $DataDir 'mapping.json'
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
    $res.AddHeader('Access-Control-Allow-Origin', '*')
    $res.AddHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
    $res.AddHeader('Access-Control-Allow-Headers', 'Content-Type')
    $res.AddHeader('Access-Control-Allow-Private-Network', 'true')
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

    $current = ConvertFrom-JsonSafe (Read-TextFile $DataFile $EmptyData)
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
    Write-TextFile $DataFile ($current | ConvertTo-Json -Depth 10)
    return ,$names
}

# ---------------------------------------------------------------- request handling

function Invoke-Request($Context) {
    $req    = $Context.Request
    $method = $req.HttpMethod.ToUpperInvariant()
    $path   = $req.Url.AbsolutePath.TrimEnd('/').ToLowerInvariant()
    if ($path -eq '') { $path = '/' }

    if ($method -eq 'OPTIONS') { Send-Response $Context 204 ''; return }

    try {
        switch ("$method $path") {
            'GET /' {
                Send-Response $Context 200 '{"name":"FieldBridge","endpoints":["GET /health","GET /data","POST /data","DELETE /data","GET /mapping","POST /mapping"]}'
            }
            'GET /health' {
                Send-Response $Context 200 '{"ok":true}'
            }
            'GET /data' {
                if ($LogReads) { Write-Log "GET /data" }
                Send-Response $Context 200 (Read-TextFile $DataFile $EmptyData)
            }
            'POST /data' {
                $names = Merge-Data (Read-Body $req)
                Write-Log ("Saved {0} field(s): {1}" -f $names.Count, ($names -join ', ')) 'Green'
                Send-Response $Context 200 ('{"ok":true,"updated":' + $names.Count + '}')
            }
            'DELETE /data' {
                Write-TextFile $DataFile $EmptyData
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
Write-TextFile $DataFile $EmptyData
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
            try { File.WriteAllText(path, text, new UTF8Encoding(false)); } catch { }
        }
        return false;   // let the default handling continue
    }
}
'@
    [FieldBridgeExitHandler]::Register($DataFile, $EmptyData)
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
Write-Log "Data:    $DataFile"
Write-Log "Mapping: $MappingFile"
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
    try { Write-TextFile $DataFile $EmptyData } catch { }
    Write-Log 'Server stopped. Captured data cleared.' 'Yellow'
}
