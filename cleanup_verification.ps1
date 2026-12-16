param([switch]$Execute)
$ErrorActionPreference = 'Stop'
$Root = [IO.Path]::GetFullPath($PSScriptRoot)
$Runtime = Join-Path $Root 'runtime'
$Sessions = Join-Path $HOME '.omp\agent\sessions'
$Index = Get-Content -LiteralPath (Join-Path $Runtime 'evidence-index-20261030.json') -Raw | ConvertFrom-Json
$Date = [DateTime]::ParseExact($Index.date, 'yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture)

function Assert-Contained([string]$Target, [string]$Parent) {
    $Full = [IO.Path]::GetFullPath($Target)
    $Base = [IO.Path]::GetFullPath($Parent).TrimEnd('\') + '\'
    if (-not $Full.StartsWith($Base, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Cleanup target escaped boundary: $Full"
    }
    if (Test-Path -LiteralPath $Full) {
        $Items = @((Get-Item -LiteralPath $Full)) + @(Get-ChildItem -LiteralPath $Full -Recurse -Force)
        if ($Items | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }) {
            throw "Cleanup refuses linked paths within: $Full"
        }
    }
    return $Full
}

$Runs = @(Get-ChildItem -LiteralPath $Runtime -Directory | Where-Object {
    $_.Name -match '^(omp|parking|broker|review)-test-[0-9a-f]+$' -and
    $_.CreationTime.Date -eq $Date
})
$Processes = @(Get-CimInstance Win32_Process)
foreach ($Run in $Runs) {
    if ($Processes | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($Run.Name) }) {
        throw "Test process still references $($Run.Name); cleanup stopped"
    }
}
if (-not (Test-Path -LiteralPath (Join-Path $Runtime 'acceptance-review-20261030.json'))) {
    throw 'Capture supplemental acceptance before cleanup'
}
foreach ($Name in $Index.directories) {
    if (-not (Test-Path -LiteralPath (Join-Path $Runtime $Name) -PathType Container)) {
        throw "Missing retained evidence: $Name"
    }
}
$Targets = @()
foreach ($Run in $Runs) {
    if ($Run.Name -notin $Index.directories) {
        $Targets += Assert-Contained $Run.FullName $Runtime
    }
}
$Cache = Assert-Contained (Join-Path $Root '.pytest_cache') $Root
if (Test-Path -LiteralPath $Cache) { $Targets += $Cache }

# This probe alone used the default history directory. Match every session's cwd
# before removing its disposable folder outside runtime.
$Result = Get-Content -LiteralPath (Join-Path $Runtime $Index.evidence.review_default_history_and_aborted) -Raw |
    ConvertFrom-Json
$SessionDir = Assert-Contained ([IO.Path]::GetDirectoryName($Result.first_session.file)) $Sessions
$ProbeRun = [IO.Path]::GetDirectoryName((Join-Path $Runtime $Index.evidence.review_default_history_and_aborted))
$ExpectedCwd = Assert-Contained (Join-Path $ProbeRun 'auto-foo') $Runtime
if (Test-Path -LiteralPath $SessionDir) {
    foreach ($History in Get-ChildItem -LiteralPath $SessionDir -File -Recurse) {
        if ($History.Extension -ne '.jsonl') { throw "Unexpected test history file: $($History.FullName)" }
        $Header = Get-Content -LiteralPath $History.FullName -TotalCount 4 |
            ForEach-Object { $_ | ConvertFrom-Json } |
            Where-Object { $_.type -eq 'session' } | Select-Object -First 1
        if ($Header.type -ne 'session' -or -not $Header.cwd -or
            [IO.Path]::GetFullPath($Header.cwd).TrimEnd('\') -ne $ExpectedCwd.TrimEnd('\')) {
            throw "Session does not belong to this probe: $($History.FullName)"
        }
    }
    $Targets += $SessionDir
}
if ($Execute) {
    foreach ($Path in $Targets) {
        Remove-Item -LiteralPath $Path -Recurse -Force
    }
    [ordered]@{ completed_at = [DateTime]::UtcNow.ToString('o');
        date = $Index.date; removed = $Targets; retained_evidence = $Index.directories } |
        ConvertTo-Json -Depth 10 |
        Set-Content -LiteralPath (Join-Path $Runtime 'cleanup-review-20261030.json') -Encoding UTF8
}
[ordered]@{ execute = [bool]$Execute; count = $Targets.Count; targets = $Targets;
    retained_evidence = $Index.directories } | ConvertTo-Json -Depth 10
