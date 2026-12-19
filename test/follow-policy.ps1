# Deterministic tests. No real process, UI, startup entry or timer is used.
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '..\scripts\follow.ps1')

function Get-PowertoolsRepairSnapshot {
    $item=$script:steps[0]
    if ($script:steps.Count -gt 1) { $script:steps=@($script:steps | Select-Object -Skip 1) }
    if ($item -notin 'A','B') { return @{kind=$item} }
    $born=$script:birth
    if ($item -eq 'B') { $born++ }
    return @{kind='ordinary'; birth=$born; identity=$item; client=@{HasExited=[bool]$case.exited;MainWindowHandle=[int]$case.visible}}
}
function Test-PowertoolsRepairReady { return !$case.badBuild }
function Test-PowertoolsFollowEnabled { return !$case.removed }
function Confirm-PowertoolsRepair { throw 'Unexpected confirmation' }
function Set-PowertoolsFollowResult($Result) { if ($Result -ne 'checking') { throw 'Unexpected progress' } }
function Request-PowertoolsDesktopExit($sample) {
    if ($sample.identity -ne 'A') { throw 'Wrong process' }
    $script:closed++
    return !$case.refuse
}
function Start-PowertoolsAfterExit { $script:opened++; return !$case.failOpen }

$signal=New-Object PSObject
$signal | Add-Member -MemberType ScriptMethod -Name WaitOne -Value {
    param([int]$timeout)
    if ($timeout -eq 1800) { return [bool]$case.cancel }
    if ($timeout -eq 2500) { $script:delays++; return [bool]$case.cancel }
    if ($timeout -ne 0) { throw 'Unexpected delay' }
    return [bool]$case.lateCancel
}
$cases=@(
    @{ list='A'; expected='repaired'; delay=1; close=1; open=1 },
    @{ list='A'; expected='repaired'; visible=1; delay=1; close=1; open=1 },
    @{ list='A'; expected='repaired'; age=65; delay=1; close=1; open=1 },
    @{ list='connected'; expected='managed' },
    @{ list='starting'; expected='managed' },
    @{ list='starting,connected'; expected='managed' },
    @{ list='starting,A'; expected='repaired'; delay=1; close=1; open=1 },
    @{ list='starting,B'; expected='existing' },
    @{ list='paused'; expected='managed' },
    @{ list='detached'; expected='managed' },
    @{ list='legacy'; expected='managed' },
    @{ list='arguments'; expected='arguments' },
    @{ list='unsafe'; expected='unsafe' },
    @{ list='absent'; expected='unsafe' },
    @{ list='A'; expected='existing'; age=135 },
    @{ list='A'; expected='existing'; age=45; visible=1 },
    @{ list='A'; expected='existing'; existing=$true },
    @{ list='A'; expected='existing'; exited=$true },
    @{ list='B'; expected='existing' },
    @{ list='A,connected'; expected='changed'; delay=1 },
    @{ list='A,B'; expected='changed'; delay=1 },
    @{ list='A,absent'; expected='changed'; delay=1 },
    @{ list='A,A,B'; expected='changed'; delay=1 },
    @{ list='A,A,paused'; expected='changed'; delay=1 },
    @{ list='A'; expected='unready'; delay=1; badBuild=$true },
    @{ list='A'; expected='stopped'; delay=1; removed=$true },
    @{ list='A'; expected='stopped'; delay=1; cancel=$true },
    @{ list='A'; expected='stopped'; delay=1; lateCancel=$true },
    @{ list='A'; expected='not-closed'; delay=1; refuse=$true; close=1 },
    @{ list='A'; expected='launch-failed'; delay=1; failOpen=$true; close=1; open=1 }
)
foreach ($case in $cases) {
    $script:steps=@($case.list -split ',')
    $script:closed=$script:opened=$script:delays=0
    $script:birth=[DateTime]::UtcNow.AddSeconds(-[int]$case.age-1).ToFileTimeUtc()
    $notBefore=if ($case.existing) { $script:birth+1 } else { $script:birth-1 }
    $result=Invoke-PowertoolsAutomaticRepair $script:birth $notBefore $signal
    if ($result -ne $case.expected -or $script:closed -ne [int]$case.close -or
        $script:opened -ne [int]$case.open -or $script:delays -ne [int]$case.delay) {
        throw ('Unexpected automatic repair '+$case.list+' expected '+$case.expected+' got '+$result)
    }
}
# Simulate two consecutive cold starts, their managed replacements, a refused
# request, and a new process appearing during the cooldown. Real loop and
# repair policy, fake processes and clock waits. No OS processes are touched.
function Set-PowertoolsFollowResult([string]$Result) {
    $script:followResult=$Result
    $script:results.Add($Result)
}
function Get-PowertoolsNewProcess {
    if ($script:index -ge $script:sequence.Count) { return }
    $stage=$script:sequence[$script:index++]
    if ($stage -eq 'idle') { return }
    $script:birth=$script:base+$script:index
    $script:steps=if ($stage -eq 'managed') { ,@('connected') } else { ,@('A') }
    $script:case=@{refuse=($stage -eq 'refused')}
    $script:current=[PSCustomObject]@{ StartTime=[DateTime]::FromFileTimeUtc($script:birth); HasExited=$false }
    $script:current | Add-Member -MemberType ScriptMethod -Name Dispose -Value { $script:disposed++ }
    return $script:current
}
$script:base=[DateTime]::UtcNow.AddSeconds(-2).ToFileTimeUtc()
$script:results=[Collections.Generic.List[string]]::new()
$script:sequence=@('existing','idle','ordinary','managed','idle','ordinary','managed','refused','unexpected')
$script:closed=$script:opened=$script:disposed=$script:index=$script:polls=0
$loopSignal=New-Object PSObject
$loopSignal | Add-Member -MemberType ScriptMethod -Name WaitOne -Value {
    param([int]$timeout)
    if (++$script:polls -gt 100) { throw 'Follow loop did not finish' }
    if ($timeout -eq 1500) { $script:current.HasExited=$true }
    return $script:index -ge $script:sequence.Count -and $script:current.HasExited
}
Invoke-PowertoolsFollowLoop $loopSignal @{ file=$PSCommandPath } ($script:base+2)
if ($script:closed -ne 3 -or $script:opened -ne 2 -or $script:disposed -ne 7 -or
    ($script:results -join ',') -ne 'waiting,existing,checking,repaired,checking,repaired,checking,not-closed,cooldown,stopped') {
    throw ('Follow lifecycle failed '+($script:results -join ','))
}
Write-Output ('passed='+$cases.Count+' lifecycle=pass')
