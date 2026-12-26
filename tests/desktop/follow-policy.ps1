# Deterministic tests. No real process, UI, startup entry or timer is used.
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '..\..\scripts\repair-desktop-connection.ps1')
. (Join-Path $PSScriptRoot '..\..\scripts\watch-desktop-launch.ps1')

$exe='C:\Program Files\Example.App_1.0\ChatGPT.exe'
$tag='00123456789012345678'
$plain='"'+$exe+'"'
$toast=$plain+' type=click&tag='+$tag
$quoted=$plain+' "type=click&tag='+$tag+'"'
$marker='--codex-update-attempt=12345678-90ab-4cde-89ab-0123456789ab'
$updated=$plain+' '+$marker
# Replay concurrent test roots and their helpers, including a grandchild.
# Mock the OS inventory and directory attributes, not the production filters.
& {
    $session=2
    $dir=Join-Path ([IO.Path]::GetTempPath()) ('codex-powertools-pipe-test-'+('a'*32))
    $other=$dir.Replace(('a'*32),('b'*32))
    $profileFlag='--user-data-dir='+$dir+'\profile'
    $first=$plain+' "'+$profileFlag+'" --remote-debugging-pipe'
    $second=$first.Replace($dir,$other)
    if ($other -notmatch '\s') { $second=$plain+' --user-data-dir='+$other+'\profile --remote-debugging-pipe' }
    function Get-CimInstance($ClassName,$Filter) {
        if ($ClassName -ne 'Win32_Process' -or $Filter -ne "Name='ChatGPT.exe'") { throw 'Unexpected inventory' }
        return $inventory
    }
    function Get-Item($LiteralPath,[switch]$Force,$ErrorAction) {
        if ($LiteralPath -eq $missing) { return }
        if ($LiteralPath -eq $ownerPath) {
            $flags=if ($LiteralPath -eq $link) { [IO.FileAttributes]::ReparsePoint } else { [IO.FileAttributes]::Normal }
            return @{PSIsContainer=$false;Attributes=$flags;Length=$ownerValue.Length}
        }
        $flags=[IO.FileAttributes]::Directory
        if ($LiteralPath -eq $link) { $flags=$flags -bor [IO.FileAttributes]::ReparsePoint }
        return @{PSIsContainer=$true;Attributes=$flags}
    }
    function Get-Content($LiteralPath,[switch]$Raw,$Encoding,$ErrorAction) {
        if ($LiteralPath -ne $ownerPath -or !$Raw -or $unreadable) { throw 'Cannot read owner' }
        return $ownerValue
    }
    function New-ClientSample($id,$parent,$command,$born) {
        [pscustomobject]@{ProcessId=$id; ParentProcessId=$parent; SessionId=$session; ExecutablePath=$exe
            CommandLine=$command; CreationDate=[datetime]::UtcNow.Date.AddSeconds($born)}
    }
    $renderer=$plain+' --type=renderer'
    $tests=@(
        (New-ClientSample 202 201 $renderer 3)
        (New-ClientSample 201 200 ($plain+' --type=crashpad-handler') 2)
        (New-ClientSample 101 100 $renderer 2)
        (New-ClientSample 100 10 $first 1)
        (New-ClientSample 200 11 $second 1)
    )
    $original=New-ClientSample 300 12 $plain 5
    $inventory=$tests+@($original,(New-ClientSample 301 300 $renderer 6))
    $clients=@(Get-PowertoolsClients)
    if ($clients.Count -ne 1 -or $clients[0].ProcessId -ne 300) { throw 'Isolation masked the fresh launch' }
    $inventory=$tests
    if (@(Get-PowertoolsProcessFamily).Count) { throw 'Test helpers prevented profile drain' }
    $inventory=$tests+@((New-ClientSample 301 300 $renderer 6),(New-ClientSample 302 100 $renderer 0))
    if (@(Get-PowertoolsProcessFamily).Count -ne 2) { throw 'Ignored an orphan or recycled parent PID' }
    foreach ($line in @($plain, $updated, $toast, ($first+' --unknown'), ($first+' '+$profileFlag),
        ($first.Replace($dir,($dir+'a'))), ($first.Replace('\profile','\profile-old')),
        ($first.Replace($dir,('C:\outside\'+(Split-Path -Leaf $dir)))), ($first.Replace($exe,'other.exe')),
        ($plain+' "--user-data-dir=C:\x --type=renderer"'), ($plain+' --user-data-dir=custom'), '')) {
        $inventory=$tests+@($original,(New-ClientSample 400 200 $line 9))
        if (@(Get-PowertoolsClients).Count -ne 2) { throw 'Unknown or second real launch was ignored' }
    }
    foreach ($link in @($dir,($dir+'\profile'),($dir+'\empty-home'))) {
        $inventory=$tests
        if (@(Get-PowertoolsClients).Count -ne 1) { throw 'Reparse point treated as verified test' }
    }
    $link=$null
    $missing=$dir+'\empty-home'
    if (@(Get-PowertoolsClients).Count -ne 1) { throw 'Unverified test directory ignored' }
    $missing=$null
    $ordinary=$plain+' "'+$profileFlag+'"'
    foreach ($line in @($ordinary, ($ordinary+' '+$marker), ($ordinary+' type=click&tag=42'), ($first+' type=click&tag=42'))) {
        $inventory=@((New-ClientSample 400 12 $line 1))
        if (@(Get-PowertoolsClients).Count) { throw 'Known isolated activation blocked follow' }
    }
    # start-isolated-desktop.ps1 can be running alone before an icon launch,
    # in warm-start mode or alongside the two pipe tests above.
    $mount=$dir.Replace('pipe-test-', 'mount-test-')
    $warm=$ordinary.Replace($dir,$mount)
    $options=' --remote-debugging-address=127.0.0.1 --remote-debugging-port=0'
    $probe=$warm+$options
    foreach ($line in @($warm,$probe)) {
        $inventory=@((New-ClientSample 500 13 $line 1),(New-ClientSample 501 500 $renderer 2))
        if (@(Get-PowertoolsProcessFamily).Count) { throw 'Follower can latch onto a mount test before icon launch' }
        $inventory+=$tests+@($original)
        $clients=@(Get-PowertoolsClients)
        if ($clients.Count -ne 1 -or $clients[0].ProcessId -ne 300) { throw 'Mixed tests hid an icon launch' }
    }
    foreach ($line in @(($probe+' --unknown'), ($probe+'1'), ($probe.Replace('127.0.0.1','0.0.0.0')),
        ($ordinary+$options), ($warm+' --remote-debugging-pipe'), ($warm+' '+$marker))) {
        $inventory=@($original,(New-ClientSample 500 13 $line 1))
        if (@(Get-PowertoolsClients).Count -ne 2) { throw 'Unknown test arguments escaped the single-client check' }
    }
    $inventory=@((New-ClientSample 500 13 $probe 1))
    $missing=$mount+'\codex-home'
    if (@(Get-PowertoolsClients).Count -ne 1) { throw 'Mount test without its own home was ignored' }
    $missing=$null
    $link=$mount+'\codex-home'
    if (@(Get-PowertoolsClients).Count -ne 1) { throw 'Mount test with a redirected home was ignored' }
    # An unverified profile must block a competing launch, but must not
    # become the process handle that puts the follower to sleep.
    $scan=@{}
    if ((Get-PowertoolsLaunchRoot $scan) -or !$scan.otherProfile -or $scan.instances -ne 1) { throw 'Latched onto a custom profile' }
    $inventory+=@($original)
    $scan=@{}
    if ((Get-PowertoolsLaunchRoot $scan) -or $scan.instances -ne 2) { throw 'Custom profile did not block a competing launch' }
    $link=$null
    $scan=@{}
    if ((Get-PowertoolsLaunchRoot $scan).ProcessId -ne 300 -or $scan.instances -ne 1) { throw 'Did not notice newly verified isolation' }

    # Only the complete offline recovery launch and its own disposable home qualify.
    $recoveryId='c'*32
    $recovery=Join-Path ([IO.Path]::GetTempPath()) ('codex-powertools-recovery-'+$recoveryId)
    $ownerPath=$recovery+'\owner.txt'
    $ownerValue=$recoveryId
    $offline=' --remote-debugging-pipe --disable-background-networking --disable-sync --disable-quic --no-first-run '+
        '--proxy-server=http://127.0.0.1:51001 "--host-resolver-rules=MAP * ~NOTFOUND"'
    $recoveryProfile='--user-data-dir='+$recovery+'\profile'
    $check=$plain+' "'+$recoveryProfile+'"'+$offline
    $inventory=@((New-ClientSample 600 14 $check 1),(New-ClientSample 601 600 $renderer 2))
    if (@(Get-PowertoolsProcessFamily).Count) { throw 'Recovery test prevented drain' }
    $inventory+=$tests+@($original)
    $scan=@{}
    if ((Get-PowertoolsLaunchRoot $scan).ProcessId -ne 300 -or $scan.instances -ne 1) { throw 'Recovery test blocked an icon launch' }
    if ($recovery -notmatch '\s' -and !(Test-PowertoolsIsolatedClient ($plain+' '+$recoveryProfile+$offline))) {
        throw 'Unquoted recovery profile blocked follow'
    }
    foreach ($line in @(($check+' --unknown'), ($check.Replace($recoveryId,($recoveryId+'0'))),
        ($check.Replace($recovery,('C:\outside\'+(Split-Path -Leaf $recovery)))), ($check.Replace('\profile','\profile-old')),
        ($check.Replace('127.0.0.1','0.0.0.0')), ($check.Replace(':51001',':0')), ($check.Replace(':51001',':65536')),
        ($check.Replace(' --disable-sync','')), ($check.Replace('~NOTFOUND','localhost')), ($ordinary+$offline))) {
        if (Test-PowertoolsIsolatedClient $line) { throw 'Unexpected recovery arguments bypassed the single-client check' }
    }
    foreach ($suffix in '','\profile','\user','\user\.codex','\roaming','\local','\temp','\owner.txt') {
        $missing=$recovery+$suffix
        if (Test-PowertoolsIsolatedClient $check) { throw 'Missing recovery fixture accepted' }
        $missing=$null
        $link=$recovery+$suffix
        if (Test-PowertoolsIsolatedClient $check) { throw 'Redirected recovery fixture accepted' }
        $link=$null
    }
    $unreadable=$true
    if (Test-PowertoolsIsolatedClient $check) { throw 'Unreadable recovery owner accepted' }
    $unreadable=$false
    $ownerValue='d'*32
    if (@(Get-PowertoolsClients).Count -ne 2) { throw 'Mismatched recovery owner hid a competing client' }
}
foreach ($launch in @($toast,$quoted,($exe+[char]9+'type=click&tag='+$tag))) {
    $item=Get-PowertoolsActivation $launch $exe
    if ($item.kind -ne 'ordinary' -or $item.notificationTag -cne $tag) { throw 'Lost notification activation' }
}
foreach ($launch in @($plain,$exe)) {
    $item=Get-PowertoolsActivation $launch $exe
    if ($item.kind -ne 'ordinary' -or $item.notificationTag) { throw 'Broken icon activation' }
}
foreach ($launch in @(
    '', ($plain+' type=click&tag='), ($plain+' type=click&tag=+1'), ($toast+'0'),
    ($toast+' --profile-directory=test'), ($toast+' type=click&tag=2'), ($toast+'&action=send'),
    ($plain+' --single-argument codex://'), ($plain+' --remote-debugging-pipe'),
    ($plain+' --codex-update-attempt='), ($updated+'0'), ($updated.Replace('-4cde-','-4cde')),
    ($updated.Replace('-89ab-','-c9ab-')), ($updated+' '+$marker), ($updated+' codex://'),
    ($updated+' --profile-directory=test'), ($toast+' '+$marker), ($updated+' type=click&tag=42'),
    ($plain+' type=Click&tag=42'), ($plain+' type=click&tag=１２'), ($plain+' type=reply&tag=1'),
    ($plain+' "type=click&tag=1'), ($plain+'type=click&tag=1'), ($toast+'"'), ($toast+[char]10),
    ($plain+' "file.txt"'), ($toast.Replace('ChatGPT.exe','ChatGPTXexe'))
)) {
    $item=Get-PowertoolsActivation $launch $exe
    if ($item.kind -ne 'arguments' -or $item.notificationTag) { throw 'Unexpected launch allowed' }
}

function Get-PowertoolsRepairSnapshot {
    $item=$script:steps[0]
    if ($script:steps.Count -gt 1) { $script:steps=@($script:steps | Select-Object -Skip 1) }
    if ($item -notin 'A','B','N','M','U') { return @{kind=$item} }
    $born=$script:birth
    if ($item -eq 'B') { $born++ }
    $launch=switch ($item) { 'N' {$toast} 'M' {$quoted.Replace($tag,'42')} 'U' {$updated} default {$plain} }
    $activation=Get-PowertoolsActivation $launch $exe
    $activation.birth=$born
    $activation.identity=if ($item -eq 'B') { 'B' } else { 'A' }
    $activation.client=@{HasExited=[bool]$case.exited;MainWindowHandle=[int]$case.visible}
    return $activation
}
function Test-PowertoolsRepairReady { return !$case.badBuild }
function Test-PowertoolsFollowEnabled { return !$case.removed }
function Test-PowertoolsDesktopReady($sample) {
    if ($sample.identity -ne 'A') { throw 'Probed a replacement' }
    $script:probes++
    return $script:probes -gt [int]$case.slow -and !($case.lostReady -and $script:closed)
}
function New-PowertoolsInputGuard($sample) {
    if ($sample.identity -ne 'A' -or $script:guardOpen) { throw 'Wrong guard lifetime' }
    $script:guardOpen=$true
    $guard=[pscustomobject]@{identity=$sample.identity}
    $guard | Add-Member -MemberType ScriptMethod -Name Check -Value {
        if (!$script:guardOpen) { throw 'Guard already closed' }
        if ($case.noInputInfo -or ($case.lostInput -and $script:closed)) { return 'input-unavailable' }
        if ($case.input -and $script:closed) { return 'input-active' }
        if ($case.earlyInput -and $script:probes) { return 'input-active' }
        if ($case.lateInput -and $script:delays -ge 2) { return 'input-active' }
        if ($case.otherWindow -and $script:probes) { $script:otherEvents++ }
    }
    $guard | Add-Member -MemberType ScriptMethod -Name Dispose -Value {
        if (!$script:guardOpen) { throw 'Guard already closed' }
        $script:guardOpen=$false
    }
    return $guard
}
function Confirm-PowertoolsRepair { throw 'Unexpected confirmation' }
function Set-PowertoolsFollowResult($Result) { if ($Result -ne 'checking') { throw 'Unexpected progress' } }
function Request-PowertoolsDesktopExit($sample,$guard) {
    if ($sample.identity -ne 'A' -or !$script:guardOpen -or $guard.identity -ne $sample.identity) { throw 'Wrong process' }
    if ($case.finalInput) {
        $sample.exit=@{stage='input-active';code=-3}
        return $false
    }
    if ($case.slow -and $script:probes -le $case.slow) { throw 'Exit requested before startup completed' }
    $script:closed++
    if ($case.failure -and ($script:closed -eq 1 -or $case.permanent)) {
        $sample.exit=@{stage='shutdown';code=$case.failure}
        if ($case.exitStage) { $sample.exit.stage=$case.exitStage }
        if ($case.expired) { $script:birth=[DateTime]::UtcNow.AddSeconds(-62).ToFileTimeUtc() }
        return $false
    }
    $sample.exit=@{stage='closed';code=0}
    return !$case.refuse
}
function Get-PowertoolsStatus {
    if ($script:launched) { return @{phase='connected'; privatePipe=(!$case.failOpen)} }
    return @{assistantRunning=[bool]$case.otherHost; instances=[int]$case.otherClient}
}
function Invoke-PowertoolsDesktopStart([string]$NotificationTag) {
    if ($script:guardOpen) { throw 'Input monitor outlived its target' }
    $script:forwarded=$NotificationTag
    $script:opened++
    $script:launched=$true
}

$signal=New-Object PSObject
$signal | Add-Member -MemberType ScriptMethod -Name WaitOne -Value {
    param([int]$timeout)
    if ($timeout -eq 1800) { return [bool]$case.cancel }
    if ($timeout -eq 500) { $script:delays++; return [bool]$case.cancel }
    if ($timeout -eq 1000) { return [bool]$case.stopRetry }
    if ($timeout -ne 0) { throw 'Unexpected delay' }
    return [bool]$case.lateCancel
}
$cases=@(
    @{ list='protected'; expected='managed' },
    @{ list='stopped'; expected='managed' },
    @{ list='A'; expected='repaired'; otherWindow=$true; visible=1; delay=1; close=1; open=1 },
    @{ list='A'; expected='repaired'; otherWindow=$true; visible=1; failure=351; delay=2; close=2; open=1 },
    @{ list='A'; expected='input-active'; earlyInput=$true; visible=1; delay=1 },
    @{ list='A'; expected='input-active'; finalInput=$true; visible=1; delay=1 },
    @{ list='U'; expected='repaired'; failure=351; delay=2; close=2; open=1 },
    @{ list='U'; expected='repaired'; slow=12; delay=13; close=1; open=1 },
    @{ list='U'; expected='window-timeout'; slow=99; delay=40 },
    @{ list='N'; expected='repaired'; failure=351; delay=2; close=2; open=1; tag=$tag },
    @{ list='A'; expected='not-closed'; failure=351; permanent=$true; delay=2; close=2 },
    @{ list='A'; expected='input-active'; failure=351; input=$true; delay=1; close=1 },
    @{ list='A'; expected='input-active'; failure=351; lateInput=$true; delay=2; close=1 },
    @{ list='U'; expected='input-active'; slow=9; earlyInput=$true; visible=1; delay=10 },
    @{ list='A'; expected='repaired'; failure=351; age=65; delay=2; close=2; open=1 },
    @{ list='A'; expected='input-unavailable'; noInputInfo=$true },
    @{ list='A'; expected='input-unavailable'; failure=351; lostInput=$true; delay=1; close=1 },
    @{ list='A'; expected='not-closed'; failure=5; delay=1; close=1 },
    @{ list='A'; expected='not-closed'; failure=351; exitStage='register'; delay=1; close=1 },
    @{ list='A'; expected='stopped'; failure=351; stopRetry=$true; delay=1; close=1 },
    @{ list='A,A,A,B'; expected='changed'; failure=351; delay=1; close=1 },
    @{ list='N,N,N,M'; expected='changed'; failure=351; delay=1; close=1 },
    @{ list='A,A,A,connected'; expected='changed'; failure=351; delay=1; close=1 },
    @{ list='U,U,U,A'; expected='changed'; failure=351; delay=1; close=1 },
    @{ list='A'; expected='changed'; failure=351; expired=$true; visible=1; delay=1; close=1 },
    @{ list='A'; expected='window-timeout'; failure=351; lostReady=$true; delay=41; close=1 },
    @{ list='U'; expected='repaired'; delay=1; close=1; open=1 },
    @{ list='starting,U'; expected='repaired'; delay=1; close=1; open=1 },
    @{ list='U'; expected='existing'; existing=$true },
    @{ list='U'; expected='existing'; age=45; visible=1 },
    @{ list='U,U,arguments'; expected='changed'; delay=1 },
    @{ list='U'; expected='launch-failed'; delay=1; close=1; otherHost=$true },
    @{ list='A'; expected='launch-failed'; delay=1; close=1; otherClient=$true },
    @{ list='A'; expected='repaired'; delay=1; close=1; open=1 },
    @{ list='A'; expected='repaired'; visible=1; delay=1; close=1; open=1 },
    @{ list='N'; expected='repaired'; visible=1; delay=1; close=1; open=1; tag=$tag },
    @{ list='N'; expected='existing'; existing=$true },
    @{ list='N'; expected='existing'; age=45; visible=1 },
    @{ list='N'; expected='existing'; age=135 },
    @{ list='N,M'; expected='changed'; delay=1 },
    @{ list='N,N,M'; expected='changed'; delay=1 },
    @{ list='A,A,N'; expected='changed'; delay=1 },
    @{ list='N,A'; expected='changed'; delay=1 },
    @{ list='N,N,arguments'; expected='changed'; delay=1 },
    @{ list='N'; expected='not-closed'; delay=1; refuse=$true; close=1 },
    @{ list='N'; expected='stopped'; delay=1; lateCancel=$true },
    @{ list='N'; expected='launch-failed'; delay=1; failOpen=$true; close=1; open=1; tag=$tag },
    @{ list='starting,starting,N'; expected='repaired'; delay=1; close=1; open=1; tag=$tag },
    @{ list='starting,starting,A'; expected='repaired'; delay=1; close=1; open=1 },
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
    $script:closed=$script:opened=$script:delays=$script:probes=$script:otherEvents=0
    $script:launched=$false
    $script:forwarded=''
    $script:birth=[DateTime]::UtcNow.AddSeconds(-[int]$case.age-1).ToFileTimeUtc()
    $notBefore=if ($case.existing) { $script:birth+1 } else { $script:birth-1 }
    $result=Invoke-PowertoolsAutomaticRepair $script:birth $notBefore $signal
    if ($script:guardOpen -or ($case.otherWindow -and !$script:otherEvents) -or
        $result -ne $case.expected -or $script:forwarded -cne [string]$case.tag -or $script:closed -ne [int]$case.close -or
        $script:opened -ne [int]$case.open -or $script:delays -ne [int]$case.delay) {
        throw ('Unexpected automatic repair '+$case.list+' expected '+$case.expected+' got '+$result+
            ' delays='+$script:delays+' closes='+$script:closed+' opens='+$script:opened)
    }
}
# Simulate two consecutive cold starts, their managed replacements, a refused
# request, and a new process appearing during the cooldown. Real loop and
# repair policy, fake processes and clock waits. No OS processes are touched.
function Set-PowertoolsFollowResult([string]$Result) {
    $script:followResult=$Result
    $script:results.Add($Result)
    if ($script:followDetection) { $script:detections.Add($script:followDetection.Clone()) }
    else { $script:detections.Add($null) }
}
function Get-PowertoolsNewProcess($scan) {
    if ($script:index -ge $script:sequence.Count) { return }
    $stage=$script:sequence[$script:index++]
    if ($stage -eq 'multiple') { $scan.instances=3; return }
    if ($stage -eq 'custom') { $scan.instances=1; $scan.otherProfile=$true; return }
    if ($stage -eq 'idle') { return }
    $script:birth=$script:base+$script:index
    $script:steps=if ($stage -eq 'managed') { ,@('connected') } else { ,@('A') }
    $script:case=@{refuse=($stage -eq 'refused')}
    $script:launched=$false
    $script:current=[PSCustomObject]@{ StartTime=[DateTime]::FromFileTimeUtc($script:birth); HasExited=$false }
    $script:current | Add-Member -MemberType ScriptMethod -Name Dispose -Value { $script:disposed++ }
    return $script:current
}
$script:base=[DateTime]::UtcNow.AddSeconds(-2).ToFileTimeUtc()
$script:results=[Collections.Generic.List[string]]::new()
$script:detections=[Collections.Generic.List[object]]::new()
$script:sequence=@('multiple','multiple','existing','idle','ordinary','managed','custom','custom','multiple','idle','ordinary','managed','refused','unexpected')
$script:closed=$script:opened=$script:disposed=$script:index=$script:polls=0
$loopSignal=New-Object PSObject
$loopSignal | Add-Member -MemberType ScriptMethod -Name WaitOne -Value {
    param([int]$timeout)
    if (++$script:polls -gt 100) { throw 'Follow loop did not finish' }
    if ($timeout -eq 1500) { $script:current.HasExited=$true }
    return $script:index -ge $script:sequence.Count -and $script:current.HasExited
}
Invoke-PowertoolsFollowLoop $loopSignal @{ file=$PSCommandPath } ($script:base+4)
if ($script:closed -ne 3 -or $script:opened -ne 2 -or $script:disposed -ne 7 -or
    ($script:results -join ',') -ne 'waiting,multiple,existing,checking,repaired,arguments,multiple,waiting,checking,repaired,checking,not-closed,cooldown,stopped') {
    throw ('Follow lifecycle failed '+($script:results -join ','))
}
$conflict=$script:detections[1]
$selected=$script:detections[2]
if ($conflict.multipleCount -ne 3 -or $conflict.selectedAt -or !$conflict.multipleSince -or
    $selected.multipleCount -ne 3 -or $selected.multipleSince -ne $conflict.multipleSince -or
    $selected.selectedAt -lt $conflict.multipleSince -or $selected.ageMs -lt 1900 -or
    $script:detections[3].multipleSince -or $script:detections[8].multipleSince) {
    throw 'Missing or stale launch detection timing'
}
Write-Output ('passed='+$cases.Count+' lifecycle=pass')
