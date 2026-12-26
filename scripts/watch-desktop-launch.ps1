# Per-session companion. Keeps a process handle while ChatGPT is open. Does
# not query page content, read a conversation or start ChatGPT on its own.
function Set-PowertoolsFollowResult([string]$Result) {
    # Two distinct launches may have the same outcome. Only suppress a
    # repeated scan failure, not the timestamp of the next launch.
    if ($Result -eq 'failed' -and $script:followResult -eq $Result) { return }
    $null=[IO.Directory]::CreateDirectory($desktopStateDir)
    $file=Join-Path $desktopStateDir 'follow.json'
    $info=@{ result=$Result; time=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
    if ($script:followDetection) { $info.detection=$script:followDetection }
    if ($script:exitAttempts.Count) { $info.exits=$script:exitAttempts }
    [IO.File]::WriteAllText($file,($info | ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
    $script:followResult=$Result
}

function Test-PowertoolsFollowEnabled {
    return (Get-PowertoolsLoginKind (Get-PowertoolsLoginSpec)) -eq 'ours'
}

function Test-PowertoolsNewClient($sample,[long]$NotBefore,[switch]$Retry) {
    if ($sample.kind -ne 'ordinary' -or !$sample.identity -or $sample.client.HasExited -or
        $sample.birth -lt $NotBefore) { return $false }
    # The factory StartupTask can finish before Explorer runs the shortcut.
    # Never apply a delayed logon check to an established interactive session.
    $age=([DateTime]::UtcNow.ToFileTimeUtc()-$sample.birth)/[TimeSpan]::TicksPerSecond
    if ($age -lt 0 -or $age -gt 120) { return $false }
    # Only an already verified fresh startup can reach this branch. Windows
    # can spend 30 seconds in RmShutdown. Keep the same window guard throughout.
    $visibleLimit=if ($Retry) { 60 } else { 30 }
    if ($age -gt $visibleLimit -and $sample.client.MainWindowHandle -ne 0) { return $false }
    return $true
}

function New-PowertoolsInputGuard($sample) {
    return [CodexPowertools.DesktopInput]::new($sample.client)
}

function Test-PowertoolsDesktopReady($sample) {
    return [CodexPowertools.DesktopQuit]::WindowReady($sample.client)
}

function Test-PowertoolsSameLaunch($sample,$first) {
    return $sample.kind -eq 'ordinary' -and $sample.identity -eq $first.identity -and
        $sample.notificationTag -ceq $first.notificationTag -and $sample.update -eq $first.update
}

function Wait-PowertoolsDesktopReady($sample,$stop) {
    # Require two responsive observations. Never infer readiness from elapsed
    # time alone or try to exit after an unbounded slow start.
    $previous=$false
    for ($i=0;$i -le 40;$i++) {
        if ($sample.client.HasExited) { return 'changed' }
        $ready=Test-PowertoolsDesktopReady $sample
        if ($previous -and $ready) { return 'ready' }
        $previous=$ready
        if ($i -lt 40 -and $stop.WaitOne(500)) { return 'stopped' }
    }
    return 'window-timeout'
}

function Invoke-PowertoolsAutomaticRepair([long]$Birth,[long]$NotBefore,$StopSignal) {
    $lock=[Threading.Mutex]::new($false,'Local\CodexPowertoolsRepair')
    $held=$false
    $guard=$null
    try {
        try { $held=$lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held=$true }
        if (!$held) { return 'busy' }
        $first=Get-PowertoolsRepairSnapshot
        # A rapid quit/reopen can overlap the previous host's shutdown. The
        # loop observes each PID just once, so allow a bounded drain here.
        for ($attempt=0;$first.kind -eq 'starting' -and $attempt -lt 4;$attempt++) {
            if ($StopSignal.WaitOne(1800)) { return 'stopped' }
            $first=Get-PowertoolsRepairSnapshot
        }
        if ($first.kind -in 'connected','starting','paused','protected','stopped','legacy','detached') { return 'managed' }
        if ($first.kind -eq 'arguments') { return 'arguments' }
        if ($first.kind -ne 'ordinary') { return 'unsafe' }
        if ($first.birth -ne $Birth -or !(Test-PowertoolsNewClient $first $NotBefore)) { return 'existing' }
        Set-PowertoolsFollowResult 'checking'
        $guard=New-PowertoolsInputGuard $first
        $blocked=$guard.Check()
        if ($blocked) { return $blocked }
        $candidate=$first
        for ($attempt=0;$attempt -lt 2;$attempt++) {
            $retry=$attempt -eq 1
            if ($retry) {
                if ($StopSignal.WaitOne(1000)) { return 'stopped' }
                $candidate=Get-PowertoolsRepairSnapshot
                if (!(Test-PowertoolsSameLaunch $candidate $first) -or
                    !(Test-PowertoolsNewClient $candidate $NotBefore -Retry)) { return 'changed' }
            }
            $readiness=Wait-PowertoolsDesktopReady $candidate $StopSignal
            if ($readiness -ne 'ready') { return $readiness }
            if (!(Test-PowertoolsSameLaunch (Get-PowertoolsRepairSnapshot) $first)) { return 'changed' }
            if (!(Test-PowertoolsRepairReady)) { return 'unready' }
            if (!(Test-PowertoolsFollowEnabled)) { return 'stopped' }
            $final=Get-PowertoolsRepairSnapshot
            if (!(Test-PowertoolsSameLaunch $final $first) -or
                !(Test-PowertoolsNewClient $final $NotBefore -Retry:$retry) -or
                !(Test-PowertoolsDesktopReady $final)) { return 'changed' }
            $blocked=$guard.Check()
            if ($blocked) { return $blocked }
            if ($StopSignal.WaitOne(0)) { return 'stopped' }
            $closed=Request-PowertoolsDesktopExit $final $guard
            if ($final.exit.stage -in 'input-active','input-unavailable') { return $final.exit.stage }
            $script:exitAttempts+=@($final.exit)
            if ($closed) { break }
            # ERROR_FAIL_SHUTDOWN only. Never retry an identity mismatch,
            # cancellation, drain failure, changed input or uncertain result.
            if ($retry -or $final.exit.stage -ne 'shutdown' -or $final.exit.code -ne 351 -or
                $final.client.HasExited) {
                return 'not-closed'
            }
            $blocked=$guard.Check()
            if ($blocked) { return $blocked }
        }
        $guard.Dispose()
        $guard=$null
        # Once the old client has closed, finish this single re-open even if
        # the watcher was disabled in the meantime.
        if (!(Start-PowertoolsAfterExit $final.notificationTag)) { return 'launch-failed' }
        return 'repaired'
    } finally {
        if ($guard) { $guard.Dispose() }
        if ($held) { $lock.ReleaseMutex() }
        $lock.Dispose()
    }
}

function Get-PowertoolsLaunchRoot($scan) {
    $main=@(Get-PowertoolsClients)
    $scan.instances=$main.Count
    if ($main.Count -ne 1) { return }
    # An unknown profile remains in the inventory for every safety check.
    # Never wait on its handle: the next scan may see an icon launch too.
    if ($main[0].CommandLine -match '--user-data-dir') {
        $scan.otherProfile=$true
        return
    }
    return $main[0]
}

function Get-PowertoolsNewProcess($scan) {
    $apps=[Diagnostics.Process]::GetProcessesByName('ChatGPT')
    try {
        $present=$false
        foreach ($p in $apps) {
            try { if ($p.SessionId -eq $session) { $present=$true; break } } catch {}
        }
        if (!$present) { return }
    } finally { foreach ($p in $apps) { $p.Dispose() } }
    # A Store update may have changed the installation path since logon.
    $installed=@(Get-AppxPackage -Name OpenAI.Codex)
    if ($installed.Count -ne 1 -or $installed[0].PackageFamilyName -ne 'OpenAI.Codex_2p2nqsd0c76g0') { return }
    $script:package=$installed[0]
    $script:exe=Join-Path $script:package.InstallLocation 'app\ChatGPT.exe'
    $main=Get-PowertoolsLaunchRoot $scan
    if (!$main) { return }
    $p=Get-Process -Id $main.ProcessId -ErrorAction SilentlyContinue
    if (!$p) { return }
    if (!$p.HasExited -and $p.Path -eq $exe -and $p.SessionId -eq $session -and
        [Math]::Abs($p.StartTime.ToFileTimeUtc()-$main.CreationDate.ToFileTimeUtc()) -lt 10) { return $p }
    $p.Dispose()
}

function Invoke-PowertoolsFollowLoop($stop,$spec,[long]$notBefore) {
    $observed=$null
    $script:followDetection=$null
    try {
        Set-PowertoolsFollowResult 'waiting'
        $lastBirth=0L
        $cooldown=0L
        while (!$stop.WaitOne(0) -and (Test-Path -LiteralPath $spec.file -PathType Leaf)) {
            try {
                if ($observed -and !$observed.HasExited) {
                    $null=$stop.WaitOne(1500)
                    continue
                }
                if ($observed) { $observed.Dispose(); $observed=$null }
                $scan=@{instances=0}
                $observed=Get-PowertoolsNewProcess $scan
                if ($scan.instances -gt 1) {
                    # No process is safe to select. Report the first conflicting
                    # scan once, without persisting identities or command lines.
                    if ($script:followResult -ne 'multiple') {
                        $script:exitAttempts=@()
                        $script:followDetection=@{
                            multipleCount=$scan.instances
                            multipleSince=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
                        }
                        Set-PowertoolsFollowResult 'multiple'
                    }
                } elseif ($scan.otherProfile) {
                    if ($script:followResult -ne 'arguments') {
                        $script:exitAttempts=@()
                        $script:followDetection=$null
                        Set-PowertoolsFollowResult 'arguments'
                    }
                } elseif ($observed) {
                    $birth=$observed.StartTime.ToFileTimeUtc()
                    if ($birth -ne $lastBirth) {
                        $lastBirth=$birth
                        $script:exitAttempts=@()
                        $now=[DateTimeOffset]::UtcNow
                        if ($script:followResult -ne 'multiple') { $script:followDetection=@{} }
                        $script:followDetection.selectedAt=$now.ToUnixTimeMilliseconds()
                        $script:followDetection.ageMs=[long]($now.UtcDateTime-[DateTime]::FromFileTimeUtc($birth)).TotalMilliseconds
                        $outcome=if ($birth -lt $notBefore) { 'existing' }
                            elseif ($birth -lt $cooldown) { 'cooldown' }
                            else { Invoke-PowertoolsAutomaticRepair $birth $notBefore $stop }
                        if ($outcome -ne 'repaired' -and $script:exitAttempts.Count) {
                            $cooldown=[DateTime]::UtcNow.AddSeconds(45).ToFileTimeUtc()
                        }
                        if ($outcome -ne 'managed' -or $script:followResult -ne 'repaired') {
                            Set-PowertoolsFollowResult $outcome
                        }
                    }
                } elseif ($script:followResult -in 'multiple','arguments' -and !$scan.instances) {
                    $script:followDetection=$null
                    Set-PowertoolsFollowResult 'waiting'
                }
            } catch {
                if ($script:followResult -eq 'checking') {
                    $cooldown=[DateTime]::UtcNow.AddSeconds(45).ToFileTimeUtc()
                }
                Set-PowertoolsFollowResult 'failed'
            }
            $null=$stop.WaitOne(1200)
        }
        Set-PowertoolsFollowResult 'stopped'
    } finally {
        if ($observed) { $observed.Dispose() }
    }
}

function Start-PowertoolsFollow([bool]$SkipExisting) {
    $gate=[Threading.Mutex]::new($false,'Local\CodexPowertoolsFollow')
    $owned=$false
    $stop=$null
    $notBefore=[DateTime]::UtcNow.AddSeconds(-120).ToFileTimeUtc()
    if ($SkipExisting) { $notBefore=[DateTime]::UtcNow.ToFileTimeUtc() }
    try {
        try { $owned=$gate.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned=$true }
        if (!$owned -or !(Test-PowertoolsFollowEnabled)) { return }
        $spec=Get-PowertoolsLoginSpec
        # Load the native checks before accepting a launch. The temporary
        # input window itself exists only while checking a fresh client.
        if (!('CodexPowertools.DesktopInput' -as [type])) { Add-Type -Path (Join-Path $PSScriptRoot 'DesktopQuit.cs') }
        $stop=[Threading.EventWaitHandle]::new($false,[Threading.EventResetMode]::ManualReset,'Local\CodexPowertoolsFollowStop')
        Invoke-PowertoolsFollowLoop $stop $spec $notBefore
    } finally {
        if ($stop) { $stop.Dispose() }
        if ($owned) { $gate.ReleaseMutex() }
        $gate.Dispose()
    }
}
