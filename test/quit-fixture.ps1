# Only the isolated, empty profile created by private-check.ts may be closed.
[CmdletBinding()]
param([Parameter(Mandatory)][int]$FixtureId, [Parameter(Mandatory)][string]$FixtureRoot, [switch]$Automatic)
$ErrorActionPreference='Stop'
$root=(Resolve-Path -LiteralPath $FixtureRoot).ProviderPath
$parent=(Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath
if ((Split-Path -Parent $root) -ne $parent.TrimEnd('\') -or
    (Split-Path -Leaf $root) -notmatch '^codex-powertools-p5-[0-9a-f]{32}$' -or
    (Get-Item -LiteralPath $root).LinkType) { throw 'Not a test directory' }
$profileDir=Join-Path $root 'profile'
$exe=Join-Path (Get-AppxPackage OpenAI.Codex).InstallLocation 'app\ChatGPT.exe'
$session=[Diagnostics.Process]::GetCurrentProcess().SessionId
. (Join-Path $PSScriptRoot '..\scripts\repair.ps1')
. (Join-Path $PSScriptRoot '..\scripts\follow.ps1')
Add-Type -Path (Join-Path $PSScriptRoot '..\scripts\DesktopQuit.cs')

# The fixture has a profile switch and runs beneath Codex, so isolate its
# inventory explicitly. Exercise the actual delay, identity checks, Windows
# exit request and process drain. The parent test owns the subsequent launch.
function Get-PowertoolsProcessFamily {
    Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" | Where-Object {
        $_.SessionId -eq $session -and $_.ExecutablePath -eq $exe -and $_.CommandLine.Contains($profileDir)
    }
}
function Get-PowertoolsRepairSnapshot {
    $client=Get-Process -Id $FixtureId
    $info=Get-CimInstance Win32_Process -Filter "ProcessId=$FixtureId"
    $birth=$client.StartTime.ToFileTimeUtc()
    if ($client.Path -ne $exe -or $info.ExecutablePath -ne $exe -or $client.SessionId -ne $session -or
        !$info.CommandLine.Contains('--user-data-dir='+$profileDir) -or $info.CommandLine -match '--type=|--remote-debugging-' -or
        (Get-Item -LiteralPath $profileDir).LinkType -or [Math]::Abs($birth - $info.CreationDate.ToFileTimeUtc()) -ge 10) {
        throw 'Wrong test instance'
    }
    return @{ kind='ordinary'; identity=([string]$client.Id+'-'+$birth); birth=$birth; client=$client }
}
function Test-PowertoolsInsideDesktop { return $false }
function Test-PowertoolsRepairReady { return (Test-Path -LiteralPath $profileDir -PathType Container) }
function Confirm-PowertoolsRepair {
    if ($Automatic) { throw 'No confirmation allowed in automatic mode' }
    $script:confirmations++
    return $true
}
function Test-PowertoolsFollowEnabled { return $Automatic.IsPresent }
function Start-PowertoolsAfterExit { $script:launches++; return @(Get-PowertoolsProcessFamily).Count -eq 0 }
$script:confirmations=$script:launches=0
if ($Automatic) {
    $first=Get-PowertoolsRepairSnapshot
    $signal=[Threading.ManualResetEvent]::new($false)
    try { $reason=Invoke-PowertoolsAutomaticRepair $first.birth ($first.birth-1) $signal }
    finally { $signal.Dispose() }
} else {
    $reason=Invoke-PowertoolsRepair 6>$null
}
if ($reason -ne 'repaired' -or $script:confirmations -ne [int](!$Automatic) -or $script:launches -ne 1) {
    throw ('Unexpected exit policy '+$reason)
}
Write-Output 'graceful-exit-confirmed'
