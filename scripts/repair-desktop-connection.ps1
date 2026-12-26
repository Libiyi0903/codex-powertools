# Shared checks and graceful exit for manual repair and automatic fresh starts.
# The one-shot scripts/launchers/Repair-DesktopConnection.cmd keeps the confirmation for an existing desktop.
function Get-PowertoolsActivation([string]$Line,[string]$Executable) {
    # Match the entire command. A toast tag is an opaque decimal string, not
    # a thread id. Never pass through arbitrary switches, protocols or files.
    $program=[regex]::Escape($Executable)
    $prefix='\A(?i:"'+$program+'"|'+$program+')'
    $click='type=click&tag=(?<tag>[0-9]{1,20})'
    # The Store app consumes this one-shot restart marker on startup. Accept
    # it only as the sole argument and never replay it on the pipe launch.
    $update='--codex-update-attempt=[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
    $pattern=$prefix+'(?:[ \t]+(?:"'+$click+'"|'+$click+'|'+$update+'))?\z'
    $match=[regex]::Match($Line.Trim([char[]]@(32,9)), $pattern)
    if (!$match.Success) { return @{kind='arguments'} }
    return @{kind='ordinary'; notificationTag=$match.Groups['tag'].Value; update=$match.Value.Contains('--codex-update-attempt=')}
}

function Get-PowertoolsRepairSnapshot {
    $status=Get-PowertoolsStatus
    if ($status.assistantRunning -or $status.phase -in 'connected','starting','paused','protected','stopped','legacy','detached') {
        return @{ kind=$status.phase }
    }
    if (!$status.instances) { return @{ kind='absent' } }
    if ($status.instances -ne 1 -or $status.phase -ne 'ordinary') { return @{ kind='unsafe' } }
    $list=@(Get-PowertoolsClients)
    if ($list.Count -ne 1) { return @{ kind='unsafe' } }
    $info=$list[0]
    $activation=Get-PowertoolsActivation $info.CommandLine $exe
    if ($activation.kind -ne 'ordinary') { return $activation }
    $sid=(Invoke-CimMethod -InputObject $info -MethodName GetOwnerSid).Sid
    if (!$sid -or $sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { return @{kind='unsafe'} }
    $client=Get-Process -Id $info.ProcessId -ErrorAction SilentlyContinue
    if (!$client -or $client.HasExited -or $client.Path -ne $exe -or $client.SessionId -ne $session) {
        return @{ kind='unsafe' }
    }
    $birth=$client.StartTime.ToFileTimeUtc()
    if ([Math]::Abs($birth-$info.CreationDate.ToFileTimeUtc()) -ge 10) { return @{kind='unsafe'} }
    return @{ kind='ordinary'; client=$client; birth=$birth; identity=([string]$client.Id+'-'+$birth)
        notificationTag=$activation.notificationTag; update=$activation.update }
}

function Test-PowertoolsInsideDesktop {
    if ($env:CODEX_THREAD_ID) { return $true }
    # Never let an assistant run from within the desktop restart its own parent.
    $current=$PID
    for ($i=0;$i -lt 16 -and $current;$i++) {
        $proc=Get-CimInstance Win32_Process -Filter "ProcessId=$current"
        if (!$proc -or $proc.Name -eq 'explorer.exe') { break }
        if ($proc.Name -in 'ChatGPT.exe','Codex.exe') { return $true }
        $current=$proc.ParentProcessId
    }
    return $false
}

function Test-PowertoolsLaunchReady {
    if (!$nodeReady -or !(Test-Path -LiteralPath $hostEntry -PathType Leaf)) { return $false }
    $current=@(Get-AppxPackage -Name OpenAI.Codex)
    if ($current.Count -ne 1 -or $current[0].PackageFullName -ne $package.PackageFullName) { return $false }
    Push-Location -LiteralPath $root
    try {
        # Validate the package-scoped execution alias before asking the old app
        # to quit. Node rechecks the target again at the actual launch.
        & $node --input-type=module -e "import {desktopReady} from './scripts/desktop-plugin-host.ts';import {packageLauncher} from './scripts/private-pipe-launcher.ts';await Promise.all([desktopReady(),packageLauncher(process.argv[1])]).catch(()=>process.exit(2))" $exe
        if ($LASTEXITCODE -ne 0) { return $false }
    } finally { Pop-Location }
    return $true
}

function Test-PowertoolsRepairReady {
    if (!(Test-PowertoolsLaunchReady)) { return $false }
    if (!('CodexPowertools.DesktopQuit' -as [type])) { Add-Type -Path (Join-Path $PSScriptRoot 'DesktopQuit.cs') }
    return $true
}

function Confirm-PowertoolsRepair {
    $notice='原厂启动的 ChatGPT 没有插件连接。要正常退出所有 ChatGPT 窗口，使用原配置带参数重开一次吗？'+
        "`r`n`r`n"+'请确认所有任务已结束、草稿已保存。正在执行的任务可能中断，未发送的内容可能丢失。'+
        "`r`n`r`n"+'本次仅追加 --remote-debugging-pipe，不改原厂自启或快捷方式。90 秒未确认将取消。'
    $shell=New-Object -ComObject WScript.Shell
    # Yes/No, question icon, default No. Timeout and closing the dialog cancel.
    return $shell.Popup($notice,90,'Codex Powertools · 确认重启',292) -eq 6
}

function Test-PowertoolsRecoveryClient([string]$Dir,[string]$FixtureId,[string]$Extra) {
    # recovery-check.mjs passes the resolver rule as one quoted argument.
    $options='\A --remote-debugging-pipe --disable-background-networking --disable-sync --disable-quic --no-first-run '+
        '--proxy-server=http://127\.0\.0\.1:(?<port>[1-9][0-9]{0,4}) "--host-resolver-rules=MAP \* ~NOTFOUND"\z'
    if ($Extra -cnotmatch $options -or [int]$Matches.port -gt 65535) { return $false }
    try {
        foreach ($suffix in '','\profile','\user','\user\.codex','\roaming','\local','\temp') {
            $item=Get-Item -LiteralPath ($Dir+$suffix) -Force -ErrorAction Stop
            if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
        }
        $marker=$Dir+'\owner.txt'
        $item=Get-Item -LiteralPath $marker -Force -ErrorAction Stop
        if ($item.PSIsContainer -or $item.Length -ne 32 -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
        return (Get-Content -LiteralPath $marker -Raw -Encoding UTF8 -ErrorAction Stop) -ceq $FixtureId
    } catch { return $false }
}

function Test-PowertoolsIsolatedClient([string]$Line) {
    # Only the disposable layout and argument order used by our test launchers.
    # A different profile or an extra argument must still block an ambiguous repair.
    $program='\A(?:"(?<exe>[^"]+)"|(?<exe>[^"\s]+))[ \t]+'
    $flag='(?:"--user-data-dir=(?<path>[^"]+)"|--user-data-dir=(?<path>[^"\s]+))'
    $launch=[regex]::Match($Line,$program+$flag+'(?<args>[ \t]+[^\r\n]*)?\z')
    if (!$launch.Success -or $launch.Groups['exe'].Value -ne $exe) { return $false }
    $extra=$launch.Groups['args'].Value
    $temp=[regex]::Escape([IO.Path]::GetTempPath())
    $path=$launch.Groups['path'].Value
    if ($path -cmatch ('\A(?<dir>(?i:'+$temp+')codex-powertools-recovery-(?<id>[0-9a-f]{32}))\\profile\z')) {
        return Test-PowertoolsRecoveryClient $Matches.dir $Matches.id $extra
    }
    if ($path -notmatch ('\A(?<dir>'+$temp+'codex-powertools-(?<test>pipe|mount)-test-[0-9a-f]{32})\\profile\z')) { return $false }
    $dir=$Matches.dir
    if ($Matches.test -eq 'mount') {
        # start-isolated-desktop.ps1 starts its warm-up without the two flags.
        if ($extra -and $extra -cnotmatch '\A[ \t]+--remote-debugging-address=127\.0\.0\.1[ \t]+--remote-debugging-port=0\z') { return $false }
        $testHome=$dir+'\codex-home'
    } else {
        if ($extra -cnotmatch '\A[ \t]+--remote-debugging-pipe(?:[ \t]+type=click&tag=[0-9]{1,20})?\z' -and
            (Get-PowertoolsActivation ('"'+$exe+'"'+$extra) $exe).kind -ne 'ordinary') { return $false }
        $testHome=$dir+'\empty-home'
    }
    foreach ($part in @($dir,$path,$testHome)) {
        $item=Get-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue
        if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
    }
    return $true
}

function Test-PowertoolsDesktopHelper([string]$Line) {
    return $Line -cmatch '\A(?:"[^"]+"|[^"\s]+)[ \t]+--type=[a-z0-9-]+(?:[ \t]|\z)'
}

function Get-PowertoolsProcessFamily {
    $apps=Get-CimInstance -ClassName Win32_Process -Filter "Name='ChatGPT.exe'" |
        Where-Object { $_.SessionId -eq $session -and $_.ExecutablePath -eq $exe } |
        Sort-Object CreationDate
    # A helper can lack the profile flag. Require a verified ancestor in this
    # snapshot and compare birth times so a recycled PID cannot hide a process.
    $isolated=@{}
    foreach ($app in $apps) {
        $helper=Test-PowertoolsDesktopHelper $app.CommandLine
        $parent=$isolated[$app.ParentProcessId]
        if (($helper -and $parent -and $parent -lt $app.CreationDate) -or
            (!$helper -and (Test-PowertoolsIsolatedClient $app.CommandLine))) {
            $isolated[$app.ProcessId]=$app.CreationDate
            continue
        }
        $app
    }
}

function Get-PowertoolsClients {
    Get-PowertoolsProcessFamily | Where-Object { !(Test-PowertoolsDesktopHelper $_.CommandLine) }
}

function Request-PowertoolsDesktopExit($sample,$guard=$null) {
    $sample.exit=@{stage='exited';code=$null}
    if ($sample.client.HasExited) { return $false }
    $stage=''
    $code=[CodexPowertools.DesktopQuit]::Request($sample.client,$exe,$sample.birth,[ref]$stage,$guard)
    $sample.exit=@{stage=$stage;code=$code}
    if ($code -ne 0) { return $false }
    $sample.exit.stage='wait'
    if (!$sample.client.WaitForExit(12000)) { return $false }
    # Allow the original profile lock and desktop helpers to exit. If a different
    # launch has already won the race, never close or adopt its process.
    $clear=0
    $sample.exit.stage='drain'
    for ($i=0;$i -lt 24;$i++) {
        Start-Sleep -Milliseconds 400
        $remaining=@(Get-PowertoolsProcessFamily)
        if (@($remaining | Where-Object { !(Test-PowertoolsDesktopHelper $_.CommandLine) }).Count) {
            $sample.exit.stage='replaced'
            return $false
        }
        if ($remaining.Count) { $clear=0 } else { $clear++ }
        if ($clear -ge 2) { $sample.exit.stage='closed'; return $true }
    }
    return $false
}

function Invoke-PowertoolsDesktopStart([string]$NotificationTag) {
    & (Join-Path $PSScriptRoot 'control-desktop-plugin.ps1') -Action Start -NotificationTag $NotificationTag
}

function Start-PowertoolsAfterExit([string]$NotificationTag) {
    # Recheck both current and legacy hosts in case another launch won the race.
    $before=Get-PowertoolsStatus
    if ($before.assistantRunning -or $before.instances) { return $false }
    Invoke-PowertoolsDesktopStart $NotificationTag
    $after=Get-PowertoolsStatus
    return $after.phase -eq 'connected' -and $after.privatePipe
}

function Invoke-PowertoolsRepair {
    $first=Get-PowertoolsRepairSnapshot
    if ($first.kind -eq 'absent') {
        Write-Host '等待原厂启动 ChatGPT，最多 45 秒。按 Ctrl+C 可取消。'
        for ($i=0;$i -lt 45 -and $first.kind -eq 'absent';$i++) {
            Start-Sleep -Seconds 1
            $first=Get-PowertoolsRepairSnapshot
        }
    }
    if ($first.kind -ne 'ordinary') { return $first.kind }
    # A manual repair can be hours later. Never replay an old click.
    if ($first.notificationTag) { return 'arguments' }
    if (Test-PowertoolsInsideDesktop) { return 'in-client' }
    Write-Host '第一次检查未发现插件连接，等待 8 秒后再核对同一实例。'
    Start-Sleep -Seconds 8
    $second=Get-PowertoolsRepairSnapshot
    if ($second.kind -ne 'ordinary' -or $second.notificationTag -or !$first.identity -or $first.identity -ne $second.identity) { return 'changed' }
    if (!(Test-PowertoolsRepairReady)) { return 'unready' }
    if (!(Confirm-PowertoolsRepair)) { return 'cancelled' }
    if (!(Test-PowertoolsRepairReady)) { return 'unready' }
    $final=Get-PowertoolsRepairSnapshot
    if ($final.kind -ne 'ordinary' -or $final.notificationTag -or $final.identity -ne $first.identity) { return 'changed' }
    Write-Host '正在请求正常退出，等待原进程完全结束。'
    if (!(Request-PowertoolsDesktopExit $final)) { return 'not-closed' }
    Write-Host '正在用原配置和私有管道重新打开 ChatGPT。'
    if (!(Start-PowertoolsAfterExit)) { return 'launch-failed' }
    return 'repaired'
}

function Invoke-PowertoolsRepairCommand {
    $mutex=[Threading.Mutex]::new($false,'Local\CodexPowertoolsRepair')
    $own=$false
    try {
        try { $own=$mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $own=$true }
        if (!$own) { Write-Host '另一个重启检查已在运行。'; return 2 }
        $reason=Invoke-PowertoolsRepair
        $message=@{
            connected='助手已有连接。等待会话或输入框就绪时无需重启。'
            starting='助手正在连接或等待响应，不重复重启。'
            protected='插件服务异常，已保留原窗口。当前不重开客户端。'
            stopped='插件已停止，原窗口保持打开。下次完整启动时可重新连接。'
            paused='插件已暂停。双击 scripts/launchers/Resume-DesktopPlugin.cmd 恢复，无需重启。'
            detached='原私有管道已断开。请在任务完成后从托盘完全退出，再用 scripts/launchers/Start-DesktopPlugin.cmd 打开。'
            legacy='已有旧版调试连接，已保留当前客户端。'
            absent='没有检测到 ChatGPT。可直接双击 scripts/launchers/Start-DesktopPlugin.cmd。'
            unsafe='无法唯一核对本用户的客户端，已取消。'
            arguments='当前实例带有其他启动参数。为保留原操作，请在任务完成后从托盘退出，再用 scripts/launchers/Start-DesktopPlugin.cmd。'
            'in-client'='不能从 Codex 任务中重启自身。请等任务结束并保存草稿，再从文件资源管理器双击 scripts/launchers/Repair-DesktopConnection.cmd。'
            changed='检查期间客户端或连接已变化，已取消。'
            unready='启动前检查未通过，保留原窗口。请核对 ChatGPT 商店启动别名、Node.js 24 和本地发布版本。'
            cancelled='已取消，原窗口已保留。'
            'not-closed'='无法确认原进程完全退出，未强行关闭或重复启动。请检查托盘，完全退出后可用 scripts/launchers/Start-DesktopPlugin.cmd。'
            'launch-failed'='未确认重新连接。请用 scripts/launchers/Get-DesktopPluginStatus.cmd 查看，不会循环重启。若窗口已关闭，可用原图标重新打开。'
            repaired='已通过私有管道连接。打开一条已有的本地 Codex 对话即可核对指标。'
        }
        Write-Host $message[$reason]
        if ($reason -in 'connected','repaired','cancelled') { return 0 }
        return 2
    } finally {
        if ($own) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}
