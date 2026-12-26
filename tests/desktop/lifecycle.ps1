# Called only with the fresh test root allocated by private-check.ps1.
param([Parameter(Mandatory)][string]$FixtureRoot, [Parameter(Mandatory)][string]$Executable,
    [ValidatePattern('^[1-9][0-9]*,[1-9][0-9]*$')][string]$PeerIds,
    [ValidatePattern('^[a-f0-9]{32},[a-f0-9]{32}$')][string]$PeerRoots)
$ErrorActionPreference='Stop'
if ($PeerIds -and $PeerRoots) { throw 'Expected either simulated or live peers' }
$dir=(Resolve-Path -LiteralPath $FixtureRoot).ProviderPath
$parent=(Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath
$name=Split-Path -Leaf $dir
if ((Split-Path -Parent $dir) -ne $parent.TrimEnd('\') -or $name -notmatch '^codex-powertools-pipe-test-[a-f0-9]{32}$' -or
    (Get-Item -LiteralPath $dir).LinkType -or (Get-ChildItem -LiteralPath $dir -Force)) { throw 'Expected new empty test root' }
$helper=Join-Path $PSScriptRoot 'lifecycle.ts'
$release=& node.exe $helper $dir
if ($LASTEXITCODE -or $release -notmatch '^[a-f0-9]{10}$') { throw 'Fixture setup failed' }
$scripts=Join-Path $dir 'scripts'
$control=Join-Path $scripts 'control-desktop-plugin.ps1'
$desktopStateDir=Join-Path $dir '.runtime\desktop-host'
$legacyStateDir=Join-Path $dir '.runtime\p5'
$profileDir=Join-Path $dir 'profile'
$profileFlag='--user-data-dir='+$profileDir
$expectedPrefix='\A(?:"[^"]+"|\S+)[ \t]+(?:"{0}"|{0})(?=[ \t]|\z)' -f [regex]::Escape($profileFlag)

# These siblings belong to the Node process which launched this driver.
# They are only observed. They are never eligible for an exit request.
function Get-FixturePeers {
    $driver=(Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
    foreach ($number in $PeerIds.Split(',')) {
        $peer=Get-CimInstance Win32_Process -Filter "ProcessId=$number"
        $process=Get-Process -Id ([int]$number)
        $argsList=@([regex]::Matches($peer.CommandLine,'(?:"[^"]+"|\S+)') | ForEach-Object { $_.Value.Trim('"') })
        $pattern='\A--user-data-dir='+[regex]::Escape($parent.TrimEnd('\'))+'\\codex-powertools-pipe-test-[a-f0-9]{32}\\profile\z'
        if ($peer.ParentProcessId -ne $driver -or $peer.ExecutablePath -ne $Executable -or
            $process.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId -or
            [Math]::Abs($process.StartTime.ToFileTimeUtc()-$peer.CreationDate.ToFileTimeUtc()) -ge 10 -or
            $argsList.Count -ne 3 -or $argsList[0] -ne $Executable -or $argsList[1] -notmatch $pattern -or
            $argsList[1] -eq $profileFlag -or $argsList[2] -cne '--remote-debugging-pipe' -or
            $process.MainWindowHandle -ne 0) { throw 'Unexpected sibling identity or visible window' }
        [pscustomobject]@{id=$process.Id; birth=$process.StartTime.ToFileTimeUtc(); flag=$argsList[1]}
    }
}

# Redirect OS resources only in the copy. Require a unique fixture flag and
# an explicitly recorded PID before allowing Restart Manager to close a client.
function Edit-FixtureScript($file,[string]$from,[string]$to) {
    $path=Join-Path $scripts $file
    $body=[IO.File]::ReadAllText($path)
    if ($body.Split([string[]]@($from),[StringSplitOptions]::None).Count -ne 2) { throw "Unexpected fixture source: $file" }
    [IO.File]::WriteAllText($path,$body.Replace($from,$to),[Text.UTF8Encoding]::new($true))
}
foreach ($file in 'control-desktop-plugin.ps1','repair-desktop-connection.ps1','watch-desktop-launch.ps1','manage-desktop-auto-follow.ps1','legacy-desktop.json') {
    $path=Join-Path $scripts $file
    $body=[IO.File]::ReadAllText($path).Replace('\CodexPowertools','\'+$name)
    [IO.File]::WriteAllText($path,$body,[Text.UTF8Encoding]::new($file -ne 'legacy-desktop.json'))
}
foreach ($file in 'control-desktop-plugin.ps1','manage-desktop-auto-follow.ps1') {
    Edit-FixtureScript $file "[Environment]::GetFolderPath('Startup')" '(Split-Path -Parent $PSScriptRoot)'
}
if ($PeerIds) {
    $peers=@(Get-FixturePeers)
    if ($peers[0].flag -eq $peers[1].flag) { throw 'Need two independent profiles' }
    [IO.File]::WriteAllLines((Join-Path $dir 'peer-flags.txt'),[string[]]$peers.flag)
} elseif ($PeerRoots) {
    $flags=foreach ($suffix in $PeerRoots.Split(',')) {
        $sibling=Join-Path $parent ('codex-powertools-pipe-test-'+$suffix)
        if ($sibling -eq $dir) { throw 'Target cannot be a simulated sibling' }
        '--user-data-dir='+(Join-Path $sibling 'profile')
    }
    if ($flags[0] -eq $flags[1]) { throw 'Need two independent profiles' }
    [IO.File]::WriteAllLines((Join-Path $dir 'simulated-flags.txt'),[string[]]$flags)
}
if ($PeerIds -or $PeerRoots) {
    Edit-FixtureScript 'desktop-plugin-host.ts' 'openDesktop(exe, dir, process.argv[3])' 'openDesktop(exe, dir, process.argv[3], true)'
}
$repair='repair-desktop-connection.ps1'
# Scope the inventory at the OS boundary, preserving real CIM objects for
# GetOwnerSid. Only the target's private profile flag stands in for an
# ordinary launch. Both bystanders pass through the full production filter.
Edit-FixtureScript $repair 'function Get-PowertoolsActivation(' @'
$fixtureFlag='--user-data-dir='+(Join-Path $root 'profile')
$flag=[regex]::Escape($fixtureFlag)
$fixturePrefix='\A(?<program>"[^"]+"|\S+)[ \t]+(?:"'+$flag+'"|'+$flag+')(?=[ \t]|\z)'
$peerPath=Join-Path $root 'peer-flags.txt'
$peerFlags=if (Test-Path -LiteralPath $peerPath) { [IO.File]::ReadAllLines($peerPath) }
$mockPath=Join-Path $root 'simulated-flags.txt'
$mockFlags=if (Test-Path -LiteralPath $mockPath) { [IO.File]::ReadAllLines($mockPath) }
function Get-FixtureInventory {
    $main=0
    # No simulated process receives a real PID. Check the same on-disk
    # directory layout and helper ancestry as the three-client scenario.
    foreach ($mockFlag in $mockFlags) {
        $id=-100-($main*2)
        $created=(Get-Item -LiteralPath ($mockFlag.Substring('--user-data-dir='.Length))).CreationTime
        [pscustomobject]@{
            SessionId=$session; ExecutablePath=$exe; ProcessId=$id; ParentProcessId=0; CreationDate=$created
            CommandLine='"'+$exe+'" "'+$mockFlag+'" --remote-debugging-pipe'
        }
        [pscustomobject]@{
            SessionId=$session; ExecutablePath=$exe; ProcessId=($id-1); ParentProcessId=$id
            CreationDate=$created.AddMilliseconds(1); CommandLine='"'+$exe+'" --type=renderer'
        }
        $main++
    }
    foreach ($p in Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'") {
        if (!$p.CommandLine -or $p.SessionId -ne $session -or $p.ExecutablePath -ne $exe) { continue }
        if ($p.CommandLine -cmatch $fixturePrefix) {
            $line=$p.CommandLine -creplace $fixturePrefix,'${program}'
            $p | Add-Member -NotePropertyName CommandLine -NotePropertyValue $line -Force
        } elseif (!$p.CommandLine.Contains($fixtureFlag) -and
            !@($peerFlags | Where-Object { $_ -and $p.CommandLine.Contains($_) }).Count) { continue }
        if ($p.CommandLine -notmatch '(?:^|\s)--type=') { $main++ }
        $p
    }
    if (($peerFlags -or $mockFlags) -and $main -eq 3 -and !(Test-Path -LiteralPath (Join-Path $root 'three.seen'))) {
        [IO.File]::WriteAllText((Join-Path $root 'three.seen'),'3')
    }
}
function Get-PowertoolsActivation(
'@
Edit-FixtureScript $repair 'Get-CimInstance -ClassName Win32_Process -Filter "Name=''ChatGPT.exe''"' 'Get-FixtureInventory'
Edit-FixtureScript $repair '$code=[CodexPowertools.DesktopQuit]::Request($sample.client,$exe,$sample.birth,[ref]$stage,$guard)' @'
    $target=Get-CimInstance Win32_Process -Filter ("ProcessId="+$sample.client.Id)
    if (!$target -or $target.CommandLine -cnotmatch $fixturePrefix -or $target.ExecutablePath -ne $exe -or
        [Math]::Abs($target.CreationDate.ToFileTimeUtc()-$sample.birth) -ge 10 -or
        $target.ProcessId -ne [int][IO.File]::ReadAllText((Join-Path $root 'allowed.pid'))) { throw 'Not our fixture' }
    $scenario=[IO.File]::ReadAllText((Join-Path $root 'scenario.txt'))
    $elapsed=if ($scenario -eq 'slow-start') { $script:slowClock.ElapsedMilliseconds } else { 0 }
    if ($scenario -eq 'slow-start' -and $elapsed -lt 6000) { throw 'Premature exit request' }
    $requestClock=[Diagnostics.Stopwatch]::StartNew()
    if ($scenario -eq 'first-exit-failed' -and !$script:injectedFailure) {
        $script:injectedFailure=$true
        [IO.File]::WriteAllText((Join-Path $root 'first-exit-failed.ready'),'')
        # Keep this visible update instance alive for a full Restart Manager timeout.
        do { Start-Sleep -Milliseconds 250 } while ($requestClock.ElapsedMilliseconds -lt 30000)
        $sample.client.Refresh()
        if ($sample.client.HasExited -or $sample.client.MainWindowHandle -eq 0) { throw 'Expected a live visible update instance' }
        $stage='shutdown'
        $code=351
    } else {
        $code=[CodexPowertools.DesktopQuit]::Request($sample.client,$exe,$sample.birth,[ref]$stage,$guard)
    }
    $attempt=@{client=$target.ProcessId;code=$code;probeMs=$elapsed;requestMs=$requestClock.ElapsedMilliseconds} | ConvertTo-Json -Compress
    [IO.File]::AppendAllText((Join-Path $root 'exits.txt'),$attempt+[Environment]::NewLine)
'@
# Simulate only the external timing and the first OS error in this disposable
# copy. The real window probe must still succeed, as must the final shutdown.
Edit-FixtureScript 'watch-desktop-launch.ps1' 'function Test-PowertoolsDesktopReady($sample) {' @'
function Test-PowertoolsDesktopReady($sample) {
    if ([IO.File]::ReadAllText((Join-Path $root 'scenario.txt')) -eq 'slow-start') {
        if (!$script:slowClock) { $script:slowClock=[Diagnostics.Stopwatch]::StartNew() }
        if ($script:slowClock.ElapsedMilliseconds -lt 6000) { return $false }
    }
'@
# Synchronize the test driver only. Keep the real input observer, hit test,
# process check, shutdown decision and retry active in the follower.
Edit-FixtureScript 'watch-desktop-launch.ps1' 'if ($readiness -ne ''ready'') { return $readiness }' @'
    if ($readiness -ne 'ready') { return $readiness }
    $scenario=[IO.File]::ReadAllText((Join-Path $root 'scenario.txt'))
    if ($scenario -in 'input-active','outside-input') {
        [IO.File]::WriteAllText((Join-Path $root ($scenario+'.ready')),'')
        $sent=Join-Path $root ($scenario+'.sent')
        for ($i=0;$i -lt 200 -and !(Test-Path -LiteralPath $sent);$i++) { Start-Sleep -Milliseconds 50 }
        if (!(Test-Path -LiteralPath $sent)) { throw 'No fixture input' }
    }
'@
Edit-FixtureScript 'watch-desktop-launch.ps1' '$script:followResult=$Result' @'
    [IO.File]::AppendAllText((Join-Path $root 'events.txt'),$Result+[Environment]::NewLine)
    $script:followResult=$Result
'@
. (Join-Path $scripts 'manage-desktop-auto-follow.ps1')
$spec=Get-PowertoolsLoginSpec
if ($spec.file -ne (Join-Path $dir 'Codex Powertools.lnk') -or $spec.directory -ne $dir -or
    !$spec.arguments.EndsWith('"'+$control+'" -Action Follow')) { throw 'Not an isolated link' }
if (!(Get-Command Get-PowertoolsFollowEvent).Definition.Contains("Local\${name}FollowStop")) { throw 'Unexpected stop event' }
if ((Add-PowertoolsLoginLink $spec) -ne 'installed') { throw 'Test link not installed' }
Add-Type -Path (Join-Path $scripts 'DesktopQuit.cs')
if (!$PeerIds -and !$PeerRoots) { Add-Type -Path (Join-Path $PSScriptRoot 'input-fixture.cs') }
function Get-FixtureClients {
    Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" | Where-Object {
        $_.ExecutablePath -eq $Executable -and $_.CommandLine -cmatch $expectedPrefix -and $_.CommandLine -notmatch '(?:^|\s)--type='
    }
}
function Wait-ForFixture([string]$stage,[scriptblock]$check,[int]$seconds=20) {
    $end=[DateTime]::UtcNow.AddSeconds($seconds)
    do {
        if ($PeerRoots -and $stage -in 'automatic reopen','composer and binding') {
            $free=(Get-CimInstance -ClassName Win32_OperatingSystem).FreePhysicalMemory
            if ($free -lt 3328*1024) { throw 'Fixture stopped to preserve memory headroom' }
            $script:minimumMiB=[Math]::Min([long]$script:minimumMiB,[long]($free/1024))
        }
        if (& $check) { return }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $end)
    throw "Timed out at $stage, follow=$((Get-PowertoolsFollowStatus).last)"
}
function Close-Fixture {
    $clients=@(Get-FixtureClients)
    if ($clients.Count -gt 1) { throw 'More than one fixture client' }
    if (!$clients.Count) { return }
    $client=Get-Process -Id $clients[0].ProcessId
    $birth=$client.StartTime.ToFileTimeUtc()
    if ([Math]::Abs($birth-$clients[0].CreationDate.ToFileTimeUtc()) -ge 10) { throw 'Fixture identity changed' }
    if ($client.StartTime -gt (Get-Date).AddSeconds(-5)) { Start-Sleep -Seconds 5 }
    if ($client.HasExited) { return }
    $code=[CodexPowertools.DesktopQuit]::Request($client,$Executable,$birth)
    if ($code -ne 0 -or !$client.WaitForExit(12000)) {
        throw "Fixture $($client.Id) did not close normally (code=$code)"
    }
}
function Start-TestLogin {
    Start-Process -FilePath $spec.file -WindowStyle Hidden
    Wait-ForFixture 'login shortcut' { (Get-PowertoolsFollowStatus).running }
}
function Stop-TestLogin {
    $stop=Get-PowertoolsFollowEvent
    if ($stop) { try { $null=$stop.Set() } finally { $stop.Dispose() } }
    Wait-ForFixture 'follower shutdown' { $event=Get-PowertoolsFollowEvent; if (!$event) {return $true}; $event.Dispose(); return $false }
}

function Read-FixtureState {
    $path=Join-Path $desktopStateDir 'state.json'
    if (Test-Path -LiteralPath $path) { return [IO.File]::ReadAllText($path) | ConvertFrom-Json }
}
function Invoke-Scenario([string]$scenario) {
    $events=Join-Path $dir 'events.txt'
    $exits=Join-Path $dir 'exits.txt'
    $previous=(Read-FixtureState).run
    $before=if (Test-Path $events) { @(Get-Content $events).Count } else { 0 }
    $exitCount=if (Test-Path $exits) { @(Get-Content $exits).Count } else { 0 }
    $retry=$scenario -eq 'first-exit-failed'
    $activation=if ($scenario -in 'update','input-active','outside-input' -or $retry) { '--codex-update-attempt='+[guid]::NewGuid().ToString() } else { '' }
    [IO.File]::WriteAllText((Join-Path $dir 'scenario.txt'),$scenario)
    $script:minimumMiB=[long]::MaxValue
    $timer=[Diagnostics.Stopwatch]::StartNew()
    $initial=& node.exe $helper $dir $Executable $activation
    if ($LASTEXITCODE -or $initial -notmatch '^[1-9][0-9]*$') { throw 'Native launch failed' }
    Write-Host "Testing $scenario (spawned PID $initial)"
    Wait-ForFixture 'native process registration' { @(Get-FixtureClients).Count -eq 1 } 6
    $first=Get-Process -Id ([int]$initial)
    $startup=@(Get-FixtureClients)
    if ($startup.Count -ne 1 -or $startup[0].ProcessId -ne $first.Id) { throw "Wrong fixture process: $($startup.ProcessId)" }
    $tail=($startup[0].CommandLine -creplace $expectedPrefix,'').Trim()
    if ($tail -cne $activation) { throw 'Unexpected startup arguments' }
    [IO.File]::WriteAllText((Join-Path $dir 'allowed.pid'),[string]$first.Id)
    if ($scenario -eq 'app-first') {
        Start-Sleep -Seconds 4
        Start-TestLogin
    }
    if ($scenario -in 'outside-input','input-active' -or $retry) {
        Wait-ForFixture 'window input' {
            $first.Refresh()
            (Test-Path -LiteralPath (Join-Path $dir ($scenario+'.ready'))) -and $first.MainWindowHandle -ne 0
        }
        $outside=$scenario -ne 'input-active'
        $witness=if ($outside) { [Diagnostics.Process]::GetCurrentProcess() } else { $first }
        $receipt=[CodexPowertools.DesktopInput]::new($witness)
        try {
            if ($receipt.Check()) { throw 'Input probe unavailable' }
            [InputFixture]::Wheel($first,$outside)
            if ($receipt.Check() -ne 'input-active') { throw 'Native wheel event not attributed to the test window' }
        } finally { $receipt.Dispose() }
        [IO.File]::WriteAllText((Join-Path $dir ($scenario+'.sent')),'')
        Write-Host "Confirmed native wheel input (outside=$outside)"
    }
    if ($scenario -eq 'input-active') {
        Wait-ForFixture 'input protection' { (Get-PowertoolsFollowStatus).last -eq 'input-active' }
        Start-Sleep -Seconds 2
        $current=@(Get-FixtureClients)
        if ($first.HasExited -or $current.Count -ne 1 -or $current[0].ProcessId -ne $first.Id -or
            @(Get-Content $exits).Count -ne $exitCount -or (Read-FixtureState).run -ne $previous) {
            throw 'Input protection failed'
        }
        [pscustomobject]@{scenario=$scenario; initial=$first.Id; preserved=$true; automaticExits=0} | ConvertTo-Json -Compress
        return
    }
    Wait-ForFixture 'automatic reopen' {
        $steps=@(Get-Content $events -ErrorAction SilentlyContinue | Select-Object -Skip $before)
        if ($steps.Where({$_ -notin 'waiting','checking','repaired'}).Count) { throw "Unexpected lifecycle: $steps" }
        return $steps -contains 'repaired'
    } 105
    if (!$first.HasExited) { throw 'Original test instance still alive' }
    $next=@(Get-FixtureClients)
    if ($next.Count -ne 1 -or $next[0].ProcessId -eq $first.Id) { throw 'Expected one replacement' }
    $newId=$next[0].ProcessId
    $identity=& powershell.exe -NoProfile -NonInteractive -File (Join-Path $PSScriptRoot 'package-check.ps1') -ClientId $newId -TestProfile $profileDir
    if ($LASTEXITCODE -or !($identity | ConvertFrom-Json).appIdMatch) { throw 'Wrong replacement arguments or identity' }
    Wait-ForFixture 'composer and binding' {
        $state=Read-FixtureState
        if (!$state.run -or $state.run -eq $previous) { return $false }
        $proof=Join-Path $dir ('.runtime\'+$state.run)
        if (Test-Path ($proof+'.probe-failed')) {
            $reason=[IO.File]::ReadAllText($proof+'.probe-failed')
            throw "DOM probe failed: $reason, phase=$($state.phase), counts=$($state.summary.counts | ConvertTo-Json -Compress)"
        }
        return $state.phase -eq 'connected' -and $state.summary.counts.bound -eq 1 -and (Test-Path ($proof+'.mounted'))
    } 30
    $status=& powershell.exe -NoProfile -NonInteractive -File $control -Action Status | ConvertFrom-Json
    if ($LASTEXITCODE -or $status.phase -ne 'connected' -or !$status.followRunning -or !$status.followConfigured -or $status.followResult -ne 'repaired' -or
        !$status.nativeLaunchName -or !$status.privatePipe -or $status.instances -ne 1 -or $status.mount -ne 'bound' -or
        $status.bound -ne 1 -or $status.release -ne $release -or $status.contextVisible -ne 1 -or $status.speedVisible -ne 1) {
        throw ('Unexpected mount: '+($status | ConvertTo-Json -Compress))
    }
    if ($PeerIds -or $PeerRoots) {
        $run=(Read-FixtureState).run
        $owner=$next[0].ParentProcessId
        $guardian=Get-CimInstance Win32_Process -Filter "Name='node.exe' AND ProcessId=$owner"
        $service=@(Get-CimInstance Win32_Process -Filter "Name='node.exe' AND ParentProcessId=$owner" |
            Where-Object { $_.CommandLine.Contains((Join-Path $scripts 'desktop-service.ts')) -and $_.CommandLine.Contains($run) })
        if (!$guardian -or !$guardian.CommandLine.Contains((Join-Path $scripts 'desktop-plugin-host.ts')) -or
            $guardian.CreationDate -gt $next[0].CreationDate -or $service.Count -ne 1 -or
            $service[0].CreationDate -lt $guardian.CreationDate -or (Get-Process -Id $newId).MainWindowHandle -ne 0) {
            throw 'Expected one hidden desktop with a matching guardian and service'
        }
        [pscustomobject]@{guardian=$owner;service=$service[0].ProcessId;targetHidden=$true} | ConvertTo-Json -Compress
    }
    $steps=@(Get-Content $events | Select-Object -Skip $before)
    $attempts=@(Get-Content $exits | Select-Object -Skip $exitCount | ConvertFrom-Json)
    $diagnostic=Get-Content -LiteralPath (Join-Path $desktopStateDir 'follow.json') -Raw | ConvertFrom-Json
    $selection=$diagnostic.detection
    if (!$selection.selectedAt -or $selection.selectedAt -gt $diagnostic.time -or
        $null -eq $selection.ageMs -or $selection.ageMs -lt 0 -or $selection.ageMs -gt 120000 -or
        (($PeerIds -or $PeerRoots) -and $selection.multipleSince)) {
        throw 'Missing detection timing or test peers treated as competing icon launches'
    }
    $codes=if ($retry) { '351,0' } else { '0' }
    $stages=if ($retry) { 'shutdown,closed' } else { 'closed' }
    if (($steps -join ',') -notmatch '^(waiting,)?checking,repaired$' -or
        $attempts.Where({$_.client -ne $first.Id}).Count -or ($attempts.code -join ',') -ne $codes -or
        ($scenario -eq 'slow-start' -and $attempts[0].probeMs -lt 6000) -or
        ($retry -and $attempts[0].requestMs -lt 30000) -or
        $diagnostic.result -ne 'repaired' -or ($diagnostic.exits.code -join ',') -ne $codes -or
        ($diagnostic.exits.stage -join ',') -ne $stages) {
        throw "Unexpected repair for $scenario, attempts=$($attempts.code -join ','), stages=$($diagnostic.exits.stage -join ',')"
    }
    [pscustomobject]@{scenario=$scenario; initial=$first.Id; replacement=$newId; seconds=[Math]::Round($timer.Elapsed.TotalSeconds,1)
        follow=$steps; selectedAfterMs=$selection.ageMs; release=$release; privatePipe=$status.privatePipe; mount=$status.mount; bound=$status.bound
        context=$status.contextVisible; speed=$status.speedVisible; inline=$true; git=$true; draftIntact=$true
        packageIdentity=$true; onlyPipeAfterRestart=$true; automaticExits=$attempts.Where({$_.code -eq 0}).Count
        exitCodes=@($attempts.code); requestMs=@($attempts.requestMs); simulatedReadinessMs=$attempts[0].probeMs} | ConvertTo-Json -Compress
}
try {
    if ($PeerIds -or $PeerRoots) {
        Start-TestLogin
        Wait-ForFixture 'watcher first' { (Get-PowertoolsFollowStatus).last -eq 'waiting' }
        $scenarioName=if ($PeerRoots) { 'coexist-lite' } else { 'coexist' }
        Invoke-Scenario $scenarioName
        if (!(Test-Path -LiteralPath (Join-Path $dir 'three.seen'))) { throw 'Missing sibling records' }
        if ($PeerRoots) {
            [pscustomobject]@{concurrentClients=1;simulatedPeers=2;minimumFreeMiB=$script:minimumMiB} | ConvertTo-Json -Compress
        } else {
            if (Compare-Object $peers @(Get-FixturePeers) -Property id,birth,flag) { throw 'Replaced sibling' }
            [pscustomobject]@{concurrentClients=3;peerIdentitiesPreserved=2} | ConvertTo-Json -Compress
        }
        return
    }
    Invoke-Scenario 'app-first'
    # Same follower sees the old managed app close, then a new update activation.
    Close-Fixture
    Invoke-Scenario 'update'
    Stop-TestLogin
    Close-Fixture
    Wait-ForFixture 'host shutdown' { (Read-FixtureState).phase -eq 'client-closed' }
    Start-TestLogin
    Wait-ForFixture 'watcher first' { (Get-PowertoolsFollowStatus).last -eq 'waiting' }
    Invoke-Scenario 'follower-first'
    foreach ($case in 'outside-input','slow-start','first-exit-failed','input-active') {
        Close-Fixture
        Wait-ForFixture 'host shutdown' { (Read-FixtureState).phase -eq 'client-closed' }
        Invoke-Scenario $case
    }
} catch {
    Write-Host ('Scenario failed at line '+$_.InvocationInfo.ScriptLineNumber+': '+$_.Exception.Message)
    throw
} finally {
    try { Stop-TestLogin } finally { Close-Fixture }
    if ($PeerIds -or $PeerRoots) {
        # The guardian may spend up to three seconds draining the service.
        # Never delete its private state while either process is still alive.
        Wait-ForFixture 'guardian and service exit' {
            $remaining=@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
                $_.CommandLine -and ($_.CommandLine.Contains((Join-Path $scripts 'desktop-plugin-host.ts')) -or
                    $_.CommandLine.Contains((Join-Path $scripts 'desktop-service.ts')))
            })
            return !$remaining.Count
        }
    } else { Start-Sleep -Seconds 2 }
}
