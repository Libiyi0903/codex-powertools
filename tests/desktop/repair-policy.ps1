# In-memory scenario tests only. All side effects, including the delay, are
# replaced before invoking the state machine. No real desktop is inspected.
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '..\..\scripts\repair-desktop-connection.ps1')
function Start-Sleep([int]$Seconds) { $script:elapsed+=$Seconds }
function Get-PowertoolsRepairSnapshot {
    $kind=$script:queue[0]
    if ($script:queue.Count -gt 1) { $script:queue=@($script:queue | Select-Object -Skip 1) }
    if ($kind -in 'A','B') { return @{kind='ordinary';identity=$kind} }
    if ($kind -eq 'N') { return @{kind='ordinary';identity='A';notificationTag='123'} }
    return @{kind=$kind}
}
function Test-PowertoolsInsideDesktop { return $case.inside }
function Test-PowertoolsRepairReady {
    $script:preflight++
    return $case.failReady -ne $script:preflight
}
function Confirm-PowertoolsRepair { $script:asked++; return !$case.cancel }
function Request-PowertoolsDesktopExit($sample) {
    if ($sample.identity -ne 'A') { throw 'Wrong instance' }
    $script:closed++
    return !$case.refuse
}
function Start-PowertoolsAfterExit { $script:opened++; return !$case.failOpen }

$cases=@(
    @{states='connected'; result='connected'},
    @{states='paused'; result='paused'},
    @{states='legacy'; result='legacy'},
    @{states='detached'; result='detached'},
    @{states='starting'; result='starting'},
    @{states='arguments'; result='arguments'},
    @{states='N'; result='arguments'},
    @{states='A,N'; result='changed'; seconds=8},
    @{states='A,A,N'; result='changed'; seconds=8; ask=1},
    @{states='absent'; result='absent'; seconds=45},
    @{states='unsafe'; result='unsafe'},
    @{states='A'; inside=$true; result='in-client'},
    @{states='A,connected'; result='changed'; seconds=8},
    @{states='A,B'; result='changed'; seconds=8},
    @{states='A,absent'; result='changed'; seconds=8},
    @{states='A'; failReady=1; result='unready'; seconds=8},
    @{states='A'; cancel=$true; result='cancelled'; seconds=8; ask=1},
    @{states='A'; failReady=2; result='unready'; seconds=8; ask=1},
    @{states='A,A,B'; result='changed'; seconds=8; ask=1},
    @{states='A,A,connected'; result='changed'; seconds=8; ask=1},
    @{states='A'; refuse=$true; result='not-closed'; seconds=8; ask=1; close=1},
    @{states='A'; failOpen=$true; result='launch-failed'; seconds=8; ask=1; close=1; open=1},
    @{states='A'; result='repaired'; seconds=8; ask=1; close=1; open=1},
    @{states='absent,absent,A'; result='repaired'; seconds=10; ask=1; close=1; open=1}
)
foreach ($case in $cases) {
    $script:elapsed=$script:preflight=$script:asked=$script:closed=$script:opened=0
    $script:queue=@($case.states -split ',')
    $reason=Invoke-PowertoolsRepair 6>$null
    if ($reason -ne $case.result -or $script:elapsed -ne [int]$case.seconds -or
        $script:asked -ne [int]$case.ask -or $script:closed -ne [int]$case.close -or $script:opened -ne [int]$case.open) {
        throw ('Unexpected action for '+$case.states+' -> '+$reason)
    }
}
Write-Output ('passed='+$cases.Count)
