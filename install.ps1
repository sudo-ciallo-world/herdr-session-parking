$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$runtime = Join-Path $root 'runtime'
$taskName = 'HerdrSessionParking'
$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$config = @{
    node = $node
    herdr_env = @{
        HERDR_ENV = '1'
        HERDR_PANE_ID = $env:HERDR_PANE_ID
        HERDR_SOCKET_PATH = $env:HERDR_SOCKET_PATH
    }
}
if (-not $config.herdr_env.HERDR_SOCKET_PATH) { throw 'Run installation inside the intended Herdr instance.' }
$config | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $runtime 'service.json') -Encoding utf8NoBOM
$action = New-ScheduledTaskAction -Execute 'C:\Python314\pythonw.exe' -Argument ('"' + (Join-Path $root 'launch.pyw') + '"') -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Highest
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Event-driven parking of completed Herdr conversations moved above the retention separator.' -Force | Out-Null
$dashboardPath = 'C:\Users\user\Downloads\code\galgame-alarm\ai-jobs.json'
$dashboard = Get-Content -LiteralPath $dashboardPath -Raw | ConvertFrom-Json
if (-not ($dashboard.jobs | Where-Object id -EQ 'herdr-session-parking')) {
    $dashboard.jobs += [pscustomobject]@{
        id = 'herdr-session-parking'
        name = 'Herdr Session Parking'
        purpose = 'Manage Herdr session parking and keep one blank agy, Codex and Claude ready in debug+dev.'
        task_name = $taskName
        project_dir = $root
        schedule = @{ kind = 'logon' }
        provider = ''
        model = ''
        effort = ''
        model_label = 'Local events; no model requests'
        log_paths = @((Join-Path $runtime 'watcher.log'), (Join-Path $runtime 'service.log'))
        failure_markers = @('reconcile-error', 'Traceback', 'Error:')
        note = 'No listening port. Connected status and pending conversations: runtime/watcher-state.json.'
        command = @{
            execute = 'C:\Python314\pythonw.exe'
            arguments = '"' + (Join-Path $root 'launch.pyw') + '"'
            working_directory = $root
        }
    }
    $temporary = $dashboardPath + '.parking.tmp'
    $dashboard | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $temporary -Encoding utf8NoBOM
    Move-Item -LiteralPath $temporary -Destination $dashboardPath -Force
}
Start-ScheduledTask -TaskName $taskName
Get-ScheduledTask -TaskName $taskName | Select-Object TaskName,State | ConvertTo-Json
