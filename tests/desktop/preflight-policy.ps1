#requires -Version 7.4
# Run the real entrypoint in inspection mode with a synthetic OS inventory.
$ErrorActionPreference='Stop'
function Get-AppxPackage($Name) {
    if ($Name -ne 'OpenAI.Codex') { throw 'Unexpected package query' }
    @{ InstallLocation='C:\Fixture' }
}
function Get-CimInstance($ClassName,$Filter) {
    if ($ClassName -eq 'Win32_Process' -and $Filter -eq "Name='ChatGPT.exe'") {
        foreach ($line in $inventory) {
            @{ ExecutablePath='C:\Fixture\app\ChatGPT.exe'; CommandLine=$line }
        }
    } elseif ($ClassName -eq 'Win32_PerfFormattedData_PerfOS_Memory') {
        @{ AvailableMBytes=$available; CommitLimit=32GB; CommittedBytes=32GB-$headroom }
    } else { throw 'Unexpected system query' }
}
function Assert-Preflight($scenario,$available,$headroom,$inventory,$expected) {
    try {
        $actual=& (Join-Path $PSScriptRoot 'private-check.ps1') -Mode $scenario -PreflightOnly
    } catch { $actual=$_.Exception.Message }
    if ($actual -notlike ($expected+'*No desktop launched.')) { throw "Unexpected result for $scenario - $actual" }
}
$normal='ChatGPT.exe'
$hidden='ChatGPT.exe --user-data-dir=C:\Temp\another-test --remote-debugging-pipe'
$helper='ChatGPT.exe --type=renderer --user-data-dir=C:\Profile'
foreach ($scenario in 'coexist','coexist-lite','recovery') {
    Assert-Preflight $scenario 16384 18GB @($normal,$hidden) 'Another test profile'
    Assert-Preflight $scenario 3390 18GB @($normal) 'Insufficient headroom'
    Assert-Preflight $scenario 16384 4GB @($normal) 'Insufficient headroom'
    Assert-Preflight $scenario 7168 10GB @($normal,$helper) 'Preflight passed'
}
Assert-Preflight 'coexist' 4284 18GB @($normal) 'Insufficient headroom'
Assert-Preflight 'recovery' 4284 18GB @($normal) 'Preflight passed'
Write-Output '14 desktop resource preflight cases passed without launching a client.'
