# Called only with the fresh test root allocated by private-check.ps1.
param([Parameter(Mandatory)][string]$FixtureRoot, [Parameter(Mandatory)][string]$Executable)
$ErrorActionPreference='Stop'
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

# Redirect OS resources only in the copy. Require a unique fixture flag and
# an explicitly recorded PID before allowing Restart Manager to close a client.
function Edit-FixtureScript($file,[string]$from,[string]$to) {
    $path=Join-Path $scripts $file
    $body=[IO.File]::ReadAllText($path)
    if ($body.Split([string[]]@($from),[StringSplitOptions]::None).Count -ne 2) { throw "Unexpected fixture source: $file" }
    [IO.File]::WriteAllText($path,$body.Replace($from,$to),[Text.UTF8Encoding]::new($true))
}
foreach ($file in 'control-desktop-plugin.ps1','watch-desktop-launch.ps1','manage-desktop-auto-follow.ps1','legacy-desktop.json') {
    $path=Join-Path $scripts $file
    $body=[IO.File]::ReadAllText($path).Replace('\CodexPowertools','\'+$name)
    [IO.File]::WriteAllText($path,$body,[Text.UTF8Encoding]::new($file -ne 'legacy-desktop.json'))
}
foreach ($file in 'control-desktop-plugin.ps1','manage-desktop-auto-follow.ps1') {
    Edit-FixtureScript $file "[Environment]::GetFolderPath('Startup')" '(Split-Path -Parent $PSScriptRoot)'
}
Edit-FixtureScript 'control-desktop-plugin.ps1' 'function Get-PowertoolsClients {' @'
$fixtureFlag='--user-data-dir='+(Join-Path $root 'profile')
$flag=[regex]::Escape($fixtureFlag)
$fixturePrefix='\A(?<program>"[^"]+"|\S+)[ \t]+(?:"'+$flag+'"|'+$flag+')(?=[ \t]|\z)'
function Get-PowertoolsClients {
'@
Edit-FixtureScript 'control-desktop-plugin.ps1' '$_.ExecutablePath -eq $exe -and' '$_.ExecutablePath -eq $exe -and $_.CommandLine -cmatch $fixturePrefix -and'
Edit-FixtureScript 'control-desktop-plugin.ps1' '--user-data-dir|--remote-debugging-port' '--remote-debugging-port'
$repair='repair-desktop-connection.ps1'
Edit-FixtureScript $repair 'Get-PowertoolsActivation $info.CommandLine $exe' 'Get-PowertoolsActivation ($info.CommandLine -creplace $fixturePrefix,''$1'') $exe'
Edit-FixtureScript $repair '$_.ExecutablePath -eq $exe }' '$_.ExecutablePath -eq $exe -and $_.CommandLine.Contains($fixtureFlag) }'
Edit-FixtureScript $repair '$code=[CodexPowertools.DesktopQuit]::Request' @'
    $target=Get-CimInstance Win32_Process -Filter ("ProcessId="+$sample.client.Id)
    if (!$target -or $target.CommandLine -cnotmatch $fixturePrefix -or
        $target.ProcessId -ne [int][IO.File]::ReadAllText((Join-Path $root 'allowed.pid'))) { throw 'Not our fixture' }
    [IO.File]::AppendAllText((Join-Path $root 'exits.txt'),[string]$target.ProcessId+[Environment]::NewLine)
    $code=[CodexPowertools.DesktopQuit]::Request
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
function Get-FixtureClients {
    Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" | Where-Object {
        $_.ExecutablePath -eq $Executable -and $_.CommandLine -cmatch $expectedPrefix -and $_.CommandLine -notmatch '(?:^|\s)--type='
    }
}
function Wait-ForFixture([string]$stage,[scriptblock]$check,[int]$seconds=20) {
    $end=[DateTime]::UtcNow.AddSeconds($seconds)
    do {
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
    $activation=if ($scenario -eq 'update') { '--codex-update-attempt='+[guid]::NewGuid().ToString() } else { '' }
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
    Wait-ForFixture 'automatic reopen' {
        $steps=@(Get-Content $events -ErrorAction SilentlyContinue | Select-Object -Skip $before)
        if ($steps.Where({$_ -notin 'waiting','checking','repaired'}).Count) { throw "Unexpected lifecycle: $steps" }
        return $steps -contains 'repaired'
    } 65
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
        if (Test-Path ($proof+'.probe-failed')) { throw 'DOM probe failed' }
        return $state.phase -eq 'connected' -and $state.summary.counts.bound -eq 1 -and (Test-Path ($proof+'.mounted'))
    } 30
    $status=& powershell.exe -NoProfile -NonInteractive -File $control -Action Status | ConvertFrom-Json
    if ($LASTEXITCODE -or $status.phase -ne 'connected' -or !$status.followRunning -or !$status.followConfigured -or $status.followResult -ne 'repaired' -or
        !$status.nativeLaunchName -or !$status.privatePipe -or $status.instances -ne 1 -or $status.mount -ne 'bound' -or
        $status.bound -ne 1 -or $status.release -ne $release -or $status.contextVisible -ne 1 -or $status.speedVisible -ne 1) {
        throw ('Unexpected mount: '+($status | ConvertTo-Json -Compress))
    }
    $steps=@(Get-Content $events | Select-Object -Skip $before)
    $closed=@(Get-Content $exits | Select-Object -Skip $exitCount)
    if (($steps -join ',') -notmatch '^(waiting,)?checking,repaired$' -or $closed.Count -ne 1 -or $closed[0] -ne $initial) {
        throw 'Expected one automatic repair'
    }
    [pscustomobject]@{scenario=$scenario; initial=$first.Id; replacement=$newId; seconds=[Math]::Round($timer.Elapsed.TotalSeconds,1)
        follow=$steps; release=$release; privatePipe=$status.privatePipe; mount=$status.mount; bound=$status.bound
        context=$status.contextVisible; speed=$status.speedVisible; inline=$true; git=$true; draftIntact=$true
        packageIdentity=$true; onlyPipeAfterRestart=$true; automaticExits=$closed.Count} | ConvertTo-Json -Compress
}
try {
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
} catch {
    Write-Host ('Scenario failed at line '+$_.InvocationInfo.ScriptLineNumber+': '+$_.Exception.Message)
    throw
} finally {
    try { Stop-TestLogin } finally { Close-Fixture }
    Start-Sleep -Seconds 2
}
