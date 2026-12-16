param([switch]$Rollback)
$ErrorActionPreference = 'Stop'
$root = 'F:\soft\Herdr'
$bin = Join-Path $root 'bin'
$before = Join-Path $root 'bin.before-agy-db-20261126'
$staged = Join-Path $root 'bin.candidate-agy-db-20261126'
$old = Join-Path $root 'packages\standalone\releases\0.9.3-local-fold-children-20261124-r2'
$candidate = Join-Path $root 'packages\standalone\releases\0.9.3-local-agy-db-20261126'
$receiptPath = Join-Path $PSScriptRoot 'manual-client-swap-20261126.json'
$sha = '3F3C078797119D8F2027157A908A135F56091BE26DC59C1E22F2124AF8E6BAD3'

function Check-Junction($Path, $Target) {
    $j = Get-Item -LiteralPath $Path
    if ($j.LinkType -ne 'Junction' -or @($j.Target)[0] -ne $Target) {
        throw "Unexpected junction: $Path"
    }
}

function Restore-Old {
    Check-Junction $before $old
    if (Test-Path -LiteralPath $bin) {
        Check-Junction $bin $candidate
        if (Test-Path -LiteralPath $staged) { throw 'Staged junction already exists' }
        [IO.Directory]::Move($bin, $staged)
    }
    [IO.Directory]::Move($before, $bin)
    Check-Junction $bin $old
}

if ($Rollback) {
    Restore-Old
    return
}

function Query([string]$Exe, [string]$Arguments) {
    $s = [Diagnostics.ProcessStartInfo]::new($Exe, "--session default $Arguments")
    $s.UseShellExecute = $false
    $s.CreateNoWindow = $true
    $s.RedirectStandardOutput = $true
    $s.RedirectStandardError = $true
    $s.StandardOutputEncoding = [Text.Encoding]::UTF8
    @('HERDR_ENV','HERDR_WORKSPACE_ID','HERDR_TAB_ID','HERDR_PANE_ID','HERDR_SESSION','HERDR_SOCKET_PATH','HERDR_CLIENT_SOCKET_PATH') |
        ForEach-Object { $s.EnvironmentVariables.Remove($_) }
    $p = [Diagnostics.Process]::Start($s)
    $out = $p.StandardOutput.ReadToEndAsync()
    $err = $p.StandardError.ReadToEndAsync()
    if (!$p.WaitForExit(10000)) { $p.Kill(); throw "Herdr query timed out: $Arguments" }
    if ($p.ExitCode -ne 0) { throw "Herdr query failed: $($err.Result)" }
    $out.Result | ConvertFrom-Json
}

function Get-Server {
    $p = Get-CimInstance Win32_Process -Filter 'ProcessId=9856'
    if (!$p -or $p.CommandLine -ne '"F:\soft\Herdr\bin\herdr.exe" server') { throw 'Original server missing' }
    $p
}

function Assert-Closed {
    $p = Get-CimInstance Win32_Process -Filter "Name='herdr.exe'"
    if (@($p | Where-Object { $_.ProcessId -eq 44756 -or $_.CommandLine -match '^"[^"]+" --session default$' }).Count) {
        throw 'A daily Herdr client is still open'
    }
}

$receipt = [ordered]@{ Started = (Get-Date).ToString('o'); Live = $bin; Backup = $before; Candidate = $candidate }
$changed = $false
try {
    Assert-Closed
    Check-Junction $bin $old
    Check-Junction $staged $candidate
    if (Test-Path -LiteralPath $before) { throw 'Backup junction already exists' }
    if ((Get-FileHash -LiteralPath "$candidate\herdr.exe").Hash -ne $sha) { throw 'Candidate hash mismatch' }
    $server = Get-Server
    $receipt.Server = $server.ProcessId
    $receipt.ServerCreated = $server.CreationDate
    $status = Query "$candidate\herdr.exe" 'status server --json'
    if (!$status.running -or !$status.compatible -or !$status.endpoint_compatible) { throw 'Candidate cannot connect to original server' }
    $from = (Query "$bin\herdr.exe" 'api snapshot').result.snapshot
    $receipt.PanesBefore = @($from.panes.pane_id)
    if (!$receipt.PanesBefore.Count) { throw 'Missing baseline panes' }
    Assert-Closed
    [IO.Directory]::Move($bin, $before)
    $changed = $true
    [IO.Directory]::Move($staged, $bin)
    Check-Junction $bin $candidate
    Check-Junction $before $old
    $to = (Query "$bin\herdr.exe" 'api snapshot').result.snapshot
    $receipt.PanesAfter = @($to.panes.pane_id)
    $receipt.MissingPanes = @($receipt.PanesBefore | Where-Object { $_ -notin $receipt.PanesAfter })
    if ((Get-Server).CreationDate -ne $server.CreationDate -or $receipt.MissingPanes.Count) { throw 'Original server or panes changed' }
    $receipt.Passed = $true
    [pscustomobject]@{ Server = $receipt.Server; Panes = $receipt.PanesAfter.Count; Backup = $before; Candidate = $candidate }
} catch {
    $receipt.Error = $_.Exception.Message
    if ($changed) {
        try { Restore-Old; $receipt.RolledBack = $true }
        catch { $receipt.RollbackError = $_.Exception.Message }
    }
    throw
} finally {
    $receipt.Finished = (Get-Date).ToString('o')
    $receipt | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $receiptPath -Encoding UTF8
}
