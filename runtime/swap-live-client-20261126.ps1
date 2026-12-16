$ErrorActionPreference = 'Stop'
$root = 'F:\soft\Herdr'
$live = Join-Path $root 'bin'
$backup = Join-Path $root 'bin.before-agy-db-20261126'
$staged = Join-Path $root 'bin.candidate-agy-db-20261126'
$old = Join-Path $root 'packages\standalone\releases\0.9.3-local-fold-children-20261124-r2'
$release = Join-Path $root 'packages\standalone\releases\0.9.3-local-agy-db-20261126'
$candidate = Join-Path $PSScriptRoot 'agy-candidate-050674d5\candidate'
$sha = '3F3C078797119D8F2027157A908A135F56091BE26DC59C1E22F2124AF8E6BAD3'
$launcher = 'F:\work\debug+dev\doubao-ime-repair-20261025'
$terminal = Join-Path $launcher 'portable-trial\terminal-1.25.2733.0\WindowsTerminal.exe'
$receipt = Join-Path $PSScriptRoot 'client-swap-20261126.json'
$info = [ordered]@{started=(Get-Date).ToString('o'); release=$release; rollback=$backup}

function Run-Quiet([string]$Program, [string]$Arguments) {
    $start = [Diagnostics.ProcessStartInfo]::new($Program,$Arguments)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [Text.Encoding]::UTF8
    @('HERDR_ENV','HERDR_WORKSPACE_ID','HERDR_TAB_ID','HERDR_PANE_ID','HERDR_SESSION','HERDR_SOCKET_PATH','HERDR_CLIENT_SOCKET_PATH') | ForEach-Object { $start.EnvironmentVariables.Remove($_) }
    $proc = [Diagnostics.Process]::Start($start)
    $out = $proc.StandardOutput.ReadToEndAsync()
    $err = $proc.StandardError.ReadToEndAsync()
    if (!$proc.WaitForExit(15000)) { $proc.Kill(); throw "Timed out: $Program $Arguments" }
    if ($proc.ExitCode -ne 0) { throw "$Program $Arguments exited $($proc.ExitCode): $($err.Result)" }
    return $out.Result
}

function Server-Check([string]$Exe) {
    $current = Get-CimInstance Win32_Process -Filter 'ProcessId=9856'
    if (!$current -or $current.CreationDate -ne $server.CreationDate -or $current.CommandLine -ne $server.CommandLine) { throw 'The original server changed' }
    $status = Run-Quiet $Exe '--session default status server --json' | ConvertFrom-Json
    if (!$status.running -or $status.endpoint_compatible -eq $false -or $status.compatible -eq $false) { throw 'Client cannot connect to the existing server' }
    return $status
}

function Clients {
    @(Get-CimInstance Win32_Process -Filter "Name='herdr.exe'" |
        Where-Object { $_.ExecutablePath -eq "$live\herdr.exe" -and $_.CommandLine -match '^"[^"]+" --session default$' })
}

function Launch-Client {
    $stamp = Get-Date
    $null = Run-Quiet "$env:SystemRoot\System32\schtasks.exe" '/run /tn HerdrDoubaoIme'
    $path = Join-Path $launcher 'patched-terminal.json'
    $deadline = (Get-Date).AddSeconds(24)
    while ((Get-Date) -lt $deadline) {
        if ((Get-Item -LiteralPath $path).LastWriteTime -ge $stamp) {
            try { $state = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json } catch { $state = $null }
            if ($state.state -match 'failed') { throw "Client startup failed: $($state.error)" }
            if ($state.state -eq 'patch_loaded') {
                $attached = @(Clients | Where-Object ParentProcessId -eq $state.pid)
                if ($attached.Count -eq 1) {
                    $info.newClient = $attached[0].ProcessId
                    $info.window = $state
                    if ($state.foreground_after -eq $state.windows[0].hwnd) { throw 'The new window took foreground focus' }
                    return
                }
            }
        }
        Start-Sleep -Milliseconds 300
    }
    throw 'No new attached client appeared'
}

function Close-ClientWindow([int]$WindowPid) {
    $window = Get-Process -Id $WindowPid
    if ($window.Path -ne $terminal -or !$window.MainWindowHandle) { throw 'The specific portable Terminal window could not be identified' }
    $owned = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$WindowPid")
    $clients = @(Clients | Where-Object ParentProcessId -eq $WindowPid)
    if ($clients.Count -ne 1 -or @($owned | Where-Object Name -NotIn @('herdr.exe','OpenConsole.exe')).Count -or @($owned | Where-Object Name -eq 'herdr.exe').Count -ne 1) {
        throw 'Portable Terminal has unexpected children; no window was closed'
    }
    if (!$window.CloseMainWindow()) { throw 'Could not close the identified Herdr window' }
    if (!$window.WaitForExit(9000)) { throw 'Portable Terminal did not close; no force was used' }
    $wait = Get-Process -Id $clients[0].ProcessId -ErrorAction SilentlyContinue
    if ($wait -and !$wait.WaitForExit(6000)) { throw 'The old client remained attached' }
}

$oldClosed = $false
$moved = $false
try {
    $server = Get-CimInstance Win32_Process -Filter 'ProcessId=9856'
    if (!$server -or $server.CommandLine -ne '"F:\soft\Herdr\bin\herdr.exe" server') { throw 'Original server identity unknown' }
    $info.serverPid = $server.ProcessId
    $j = Get-Item -LiteralPath $live
    if ($j.LinkType -ne 'Junction' -or @($j.Target)[0] -ne $old -or (Test-Path -LiteralPath $backup) -or (Test-Path -LiteralPath $staged) -or (Test-Path -LiteralPath $release)) { throw 'Unexpected installation paths; no switch made' }
    if ((Get-FileHash -LiteralPath "$candidate\herdr.exe").Hash -ne $sha) { throw 'Candidate hash mismatch' }
    Copy-Item -LiteralPath $candidate -Destination $release -Recurse
    if ((Get-FileHash -LiteralPath "$release\herdr.exe").Hash -ne $sha) { throw 'Installed image hash mismatch' }
    $info.compatibility = Server-Check "$release\herdr.exe"
    $info.oldClient = @(Clients | Where-Object ParentProcessId -eq 48764 | Select-Object -ExpandProperty ProcessId)
    if ($info.oldClient.Count -ne 1 -or $info.oldClient[0] -ne 7900) { throw 'Original client identity changed' }
    $baseline = Run-Quiet "$live\herdr.exe" '--session default api snapshot' | ConvertFrom-Json
    $info.panesBefore = @($baseline.result.snapshot.panes | Where-Object agent | ForEach-Object pane_id)
    if (!$info.panesBefore.Count) { throw 'Could not read live pane identities' }
    $junction = New-Item -ItemType Junction -Path $staged -Target $release
    if ($junction.LinkType -ne 'Junction' -or @($junction.Target)[0] -ne $release) { throw 'Staged junction target mismatch' }
    [IO.Directory]::Move($live,$backup)
    $moved = $true
    [IO.Directory]::Move($staged,$live)
    if ((Get-FileHash -LiteralPath "$live\herdr.exe").Hash -ne $sha) { throw 'Live image hash mismatch' }
    Close-ClientWindow 48764
    $oldClosed = $true
    $null = Server-Check "$live\herdr.exe"
    Launch-Client
    $null = Server-Check "$live\herdr.exe"
    $after = Run-Quiet "$live\herdr.exe" '--session default api snapshot' | ConvertFrom-Json
    $info.missingPanes = @($info.panesBefore | Where-Object { $_ -notin $after.result.snapshot.panes.pane_id })
    if ($info.missingPanes.Count) { throw 'Original panes missing after reconnect' }
    $info.passed = $true
} catch {
    $info.error = $_.Exception.Message
    if ($moved) {
        try {
            if (Test-Path -LiteralPath $live) { [IO.Directory]::Move($live,$staged) }
            [IO.Directory]::Move($backup,$live)
            if ($info.newClient -and $info.window.pid) { Close-ClientWindow $info.window.pid }
            if ($oldClosed -or !(Get-Process -Id 48764 -ErrorAction SilentlyContinue)) { Launch-Client }
            $info.rolledBack = $true
        } catch { $info.rollbackError = $_.Exception.Message }
    }
    throw
} finally {
    $info.finished = (Get-Date).ToString('o')
    $info | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $receipt -Encoding UTF8
}
