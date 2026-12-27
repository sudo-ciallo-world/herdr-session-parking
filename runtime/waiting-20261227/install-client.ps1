$ErrorActionPreference = 'Stop'
$root = 'F:\soft\Herdr'
$bin = Join-Path $root 'bin'
$expected = Join-Path $root 'packages\standalone\releases\0.9.3-local-session-20261225'
$release = Join-Path $root 'packages\standalone\releases\0.9.3-local-waiting-20261227'
$stage = Join-Path $root 'bin.next-waiting-20261227'
$backup = Join-Path $root 'bin.before-waiting-20261227'
$candidate = Join-Path $PSScriptRoot 'candidate'
$oldHash = '4d23db7453cd19442ce0441c3a671d8984c644c3399fa8481d1540b5c1c1b06b'
$newHash = 'b5990ec841d12a099e6fffdd123e953fe3f8e7d5f90c505152481f25ec28c440'
function Assert-CurrentHerdr {
    $current = Get-Item -LiteralPath $bin
    if ($current.LinkType -ne 'Junction' -or $current.Target -ne $expected -or
        (Get-FileHash -LiteralPath "$bin\herdr.exe").Hash -ne $oldHash) { throw 'Installed target changed' }
}
function Assert-HerdrCompatibility([string]$exe) {
    $status = (& $exe --session default status server) -join "`n"
    if ($LASTEXITCODE -ne 0 -or $status -notmatch 'status: running' -or $status -notmatch 'endpoint_compatible: yes' -or
        $status -notmatch 'private_protocol_compatible: yes') { throw $status }
}
Assert-CurrentHerdr
foreach ($p in @($release,$stage,$backup)) {
    if (Test-Path -LiteralPath $p) { throw "Path exists: $p" }
}
if ((Get-FileHash -LiteralPath "$candidate\herdr.exe").Hash -ne $newHash) { throw 'Candidate changed' }
Assert-HerdrCompatibility "$candidate\herdr.exe"
$processes = @(Get-Process -Id 69720,71852 | Where-Object ProcessName -eq 'herdr')
if ($processes.Count -ne 2) { throw 'Main processes changed' }
New-Item -ItemType Directory -Path $release | Out-Null
foreach ($leaf in @('herdr.exe','conpty','THIRD-PARTY-NOTICES','ssh.exe')) {
    Copy-Item -LiteralPath (Join-Path $candidate $leaf) -Destination $release -Recurse
}
@{version='herdr 0.9.3'; base=$expected; old_sha256=$oldHash; sha256=$newHash; source="$candidate\herdr.exe"} |
    ConvertTo-Json | Set-Content -LiteralPath "$release\local-build.json" -Encoding utf8NoBOM
New-Item -ItemType Junction -Path $stage -Target $release | Out-Null
Assert-CurrentHerdr
Rename-Item -LiteralPath $bin -NewName 'bin.before-waiting-20261227'
try {
    Rename-Item -LiteralPath $stage -NewName 'bin'
    if ((Get-FileHash -LiteralPath "$bin\herdr.exe").Hash -ne $newHash) { throw 'Wrong binary' }
    Assert-HerdrCompatibility "$bin\herdr.exe"
    foreach ($p in $processes) {
        if ($p.HasExited -or (Get-Process -Id $p.Id).StartTime -ne $p.StartTime) { throw 'Main process changed' }
    }
} catch {
    if ((Get-Item -LiteralPath $bin -ErrorAction SilentlyContinue).Target -eq $release) {
        Rename-Item -LiteralPath $bin -NewName 'bin.next-waiting-20261227'
    }
    Rename-Item -LiteralPath $backup -NewName 'bin'
    throw
}
@{release=$release; backup=$backup; existingProcesses=$processes.Id; clientReconnectRequired=$true} | ConvertTo-Json
