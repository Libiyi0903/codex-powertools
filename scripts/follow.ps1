# Per-session companion. Keeps a process handle while ChatGPT is open. Does
# not query page content, read a conversation or start ChatGPT on its own.
function Set-PowertoolsFollowResult([string]$Result) {
    if ($script:followResult -eq $Result) { return }
    $folder=Join-Path $root '.runtime\p5'
    $null=[IO.Directory]::CreateDirectory($folder)
    $file=Join-Path $folder 'follow.json'
    $info=@{ result=$Result; time=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
    [IO.File]::WriteAllText($file,($info | ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
    $script:followResult=$Result
}

function Test-PowertoolsFollowEnabled {
    return (Get-PowertoolsLoginKind (Get-PowertoolsLoginSpec)) -eq 'ours'
}

function Test-PowertoolsNewClient($sample,[long]$NotBefore) {
    if ($sample.kind -ne 'ordinary' -or !$sample.identity -or $sample.client.HasExited -or
        $sample.birth -lt $NotBefore) { return $false }
    # The factory StartupTask can finish before Explorer runs the shortcut.
    # Never apply a delayed logon check to an established interactive session.
    $age=([DateTime]::UtcNow.ToFileTimeUtc()-$sample.birth)/[TimeSpan]::TicksPerSecond
    if ($age -lt 0 -or $age -gt 120) { return $false }
    if ($age -gt 30 -and $sample.client.MainWindowHandle -ne 0) { return $false }
    return $true
}

function Invoke-PowertoolsAutomaticRepair([long]$Birth,[long]$NotBefore,$StopSignal) {
    $lock=[Threading.Mutex]::new($false,'Local\CodexPowertoolsRepair')
    $held=$false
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
        if ($first.kind -in 'connected','starting','paused','legacy','detached') { return 'managed' }
        if ($first.kind -eq 'arguments') { return 'arguments' }
        if ($first.kind -ne 'ordinary') { return 'unsafe' }
        if ($first.birth -ne $Birth -or !(Test-PowertoolsNewClient $first $NotBefore)) { return 'existing' }
        Set-PowertoolsFollowResult 'checking'
        # Two observations separated by a short startup grace. A missing
        # composer or a disconnected worker is never a restart signal.
        if ($StopSignal.WaitOne(2500)) { return 'stopped' }
        $second=Get-PowertoolsRepairSnapshot
        if ($second.kind -ne 'ordinary' -or $second.identity -ne $first.identity -or
            $second.notificationTag -cne $first.notificationTag) { return 'changed' }
        if (!(Test-PowertoolsRepairReady)) { return 'unready' }
        if (!(Test-PowertoolsFollowEnabled)) { return 'stopped' }
        $final=Get-PowertoolsRepairSnapshot
        if ($final.identity -ne $first.identity -or $final.notificationTag -cne $first.notificationTag -or
            !(Test-PowertoolsNewClient $final $NotBefore)) { return 'changed' }
        if ($StopSignal.WaitOne(0)) { return 'stopped' }
        if (!(Request-PowertoolsDesktopExit $final)) { return 'not-closed' }
        # Once the old client has closed, finish this single re-open even if
        # the watcher was disabled in the meantime. No second exit attempt.
        if (!(Start-PowertoolsAfterExit $final.notificationTag)) { return 'launch-failed' }
        return 'repaired'
    } finally {
        if ($held) { $lock.ReleaseMutex() }
        $lock.Dispose()
    }
}

function Get-PowertoolsNewProcess {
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
    $main=@(Get-PowertoolsClients)
    if ($main.Count -ne 1) { return }
    $p=Get-Process -Id $main[0].ProcessId -ErrorAction SilentlyContinue
    if (!$p) { return }
    if (!$p.HasExited -and $p.Path -eq $exe -and $p.SessionId -eq $session -and
        [Math]::Abs($p.StartTime.ToFileTimeUtc()-$main[0].CreationDate.ToFileTimeUtc()) -lt 10) { return $p }
    $p.Dispose()
}

function Invoke-PowertoolsFollowLoop($stop,$spec,[long]$notBefore) {
    $observed=$null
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
                $observed=Get-PowertoolsNewProcess
                if ($observed) {
                    $birth=$observed.StartTime.ToFileTimeUtc()
                    if ($birth -ne $lastBirth) {
                        $lastBirth=$birth
                        $outcome=if ($birth -lt $notBefore) { 'existing' }
                            elseif ($birth -lt $cooldown) { 'cooldown' }
                            else { Invoke-PowertoolsAutomaticRepair $birth $notBefore $stop }
                        if ($outcome -in 'not-closed','launch-failed') {
                            $cooldown=[DateTime]::UtcNow.AddSeconds(45).ToFileTimeUtc()
                        }
                        if ($outcome -ne 'managed' -or $script:followResult -ne 'repaired') {
                            Set-PowertoolsFollowResult $outcome
                        }
                    }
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
        $stop=[Threading.EventWaitHandle]::new($false,[Threading.EventResetMode]::ManualReset,'Local\CodexPowertoolsFollowStop')
        Invoke-PowertoolsFollowLoop $stop $spec $notBefore
    } finally {
        if ($stop) { $stop.Dispose() }
        if ($owned) { $gate.ReleaseMutex() }
        $gate.Dispose()
    }
}
