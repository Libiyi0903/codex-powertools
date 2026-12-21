# Only the isolated, empty profile created by private-check.ts may be closed.
[CmdletBinding()]
param([Parameter(Mandatory)][int]$FixtureId, [Parameter(Mandatory)][string]$FixtureRoot, [switch]$Automatic, [switch]$Notification)
$ErrorActionPreference='Stop'
if ($Notification -and !$Automatic) { throw 'Notification requires automatic mode' }
$root=(Resolve-Path -LiteralPath $FixtureRoot).ProviderPath
$parent=(Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath
if ((Split-Path -Parent $root) -ne $parent.TrimEnd('\') -or
    (Split-Path -Leaf $root) -notmatch '^codex-powertools-pipe-test-[0-9a-f]{32}$' -or
    (Get-Item -LiteralPath $root).LinkType) { throw 'Not a test directory' }
$profileDir=Join-Path $root 'profile'
$desktopStateDir=Join-Path $root '.runtime\desktop-host'
$profileSwitch=[regex]::Escape('--user-data-dir='+$profileDir)
$fixturePrefix='\A(?<program>"[^"]+"|\S+)[ \t]+(?:"'+$profileSwitch+'"|'+$profileSwitch+')(?=[ \t]|\z)'
$exe=Join-Path (Get-AppxPackage OpenAI.Codex).InstallLocation 'app\ChatGPT.exe'
$session=[Diagnostics.Process]::GetCurrentProcess().SessionId
. (Join-Path $PSScriptRoot '..\..\scripts\repair-desktop-connection.ps1')
. (Join-Path $PSScriptRoot '..\..\scripts\watch-desktop-launch.ps1')
Add-Type -Path (Join-Path $PSScriptRoot '..\..\scripts\DesktopQuit.cs')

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
        $info.CommandLine -cnotmatch $fixturePrefix -or $info.CommandLine -match '--type=|--remote-debugging-' -or
        (Get-Item -LiteralPath $profileDir).LinkType -or [Math]::Abs($birth - $info.CreationDate.ToFileTimeUtc()) -ge 10) {
        throw 'Wrong test instance'
    }
    # Remove only our exact profile switch. Production code must recognize
    # the remaining command line, including the original activation argument.
    $line=$info.CommandLine -creplace $fixturePrefix,'${program}'
    $activation=Get-PowertoolsActivation $line $exe
    if ($activation.kind -ne 'ordinary' -or [bool]$activation.notificationTag -ne $Notification.IsPresent) {
        throw 'Unexpected fixture activation'
    }
    return @{ kind='ordinary'; identity=([string]$client.Id+'-'+$birth); birth=$birth; client=$client
        notificationTag=$activation.notificationTag }
}
function Test-PowertoolsInsideDesktop { return $false }
function Test-PowertoolsRepairReady { return (Test-Path -LiteralPath $profileDir -PathType Container) }
function Confirm-PowertoolsRepair {
    if ($Automatic) { throw 'No confirmation allowed in automatic mode' }
    $script:confirmations++
    return $true
}
function Test-PowertoolsFollowEnabled { return $Automatic.IsPresent }
function Start-PowertoolsAfterExit([string]$NotificationTag) {
    $script:launches++
    $script:forwardedTag=$NotificationTag
    return @(Get-PowertoolsProcessFamily).Count -eq 0
}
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
if ($Notification) {
    if (!$script:forwardedTag -or $script:forwardedTag -cne $first.notificationTag) { throw 'Notification tag lost' }
    Write-Output $script:forwardedTag
} else {
    if ($script:forwardedTag) { throw 'Unexpected notification tag' }
    Write-Output 'graceful-exit-confirmed'
}
