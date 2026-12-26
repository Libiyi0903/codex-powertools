# Automatic follow only considers fresh icon launches and native toast clicks.
[CmdletBinding()]
param(
    [ValidateSet('Status','Start','Repair','Launch','Pause','Resume','Stop','Check','AutoOn','AutoOff','Follow','FollowNext')][string]$Action='Status',
    [ValidatePattern('\A[0-9]{0,20}\z')][string]$NotificationTag
)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$root=Split-Path -Parent $PSScriptRoot
if ($Action -eq 'AutoOff') {
    # Removal must still work when the Store app or Node has been removed.
    . (Join-Path $PSScriptRoot 'manage-desktop-auto-follow.ps1')
    Disable-PowertoolsFollow
    return
}
# 新宿主只写正式目录。已连接的旧宿主继续持有原互斥体，退出后不再读旧命令。
$legacyDesktop=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'legacy-desktop.json') -Encoding UTF8 -Raw | ConvertFrom-Json
$desktopStateDir=Join-Path $root '.runtime\desktop-host'
$legacyStateDir=Join-Path (Join-Path $root '.runtime') $legacyDesktop.stateDirectory
$session=[Diagnostics.Process]::GetCurrentProcess().SessionId
$package=@(Get-AppxPackage -Name OpenAI.Codex)
if ($package.Count -ne 1 -or $package[0].PackageFamilyName -ne 'OpenAI.Codex_2p2nqsd0c76g0') { throw '未找到唯一的当前用户 Codex 安装包。' }
$package=$package[0]
$exe=Join-Path $package.InstallLocation 'app\ChatGPT.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {throw '未找到已安装的 ChatGPT。'}
$hostEntry=Join-Path $PSScriptRoot 'desktop-plugin-host.ts'
$node=(Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
$version=if ($node) { & $node --version }
$nodeReady=$version -match '^v(\d+)\.' -and [int]$Matches[1] -ge 24
$lockName='Local\CodexPowertoolsDesktopHost'

# Status, launch and repair must use the same inventory during concurrent tests.
. (Join-Path $PSScriptRoot 'repair-desktop-connection.ps1')

function Read-PowertoolsState {
    $statePath=Join-Path (Get-PowertoolsHostDirectory) 'state.json'
    try { return [IO.File]::ReadAllText($statePath) | ConvertFrom-Json } catch { return $null }
}

function Get-PowertoolsHostDirectory {
    if (Test-PowertoolsHost $legacyDesktop.hostMutex) { return $legacyStateDir }
    return $desktopStateDir
}

function Test-PowertoolsHost([string]$Name) {
    $mutex=$null
    if (![Threading.Mutex]::TryOpenExisting($Name,[ref]$mutex)) { return $false }
    $own=$false
    try {
        try { $own=$mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $own=$true }
        return !$own
    } finally {
        if ($own) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

function Test-PowertoolsLiveState($data) {
    return $data -and $data.run -match '^[a-f0-9-]{36}$' -and
        $data.phase -in 'starting','connected','paused' -and
        [Math]::Abs([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()-[long]$data.heartbeat) -lt 45000
}

function Get-PowertoolsMountReason($counts) {
    # Only expose a known status, never a title, path or conversation ID.
    foreach ($key in 'bound','quota-only','bound-covered','bound-hidden','quota-hidden','switching','ambiguous-composer','ambiguous-thread',
        'unsupported-id','not-found','ambiguous-file','invalid-meta','unavailable','no-thread','dot-composer','no-composer','reconnecting') {
        if ($counts.$key -gt 0) { return $key }
    }
    return 'waiting-page'
}

function Get-PowertoolsStatus([switch]$Report) {
    $clients=@(Get-PowertoolsClients)
    $active=(Test-PowertoolsHost $lockName) -or (Test-PowertoolsHost $legacyDesktop.hostMutex)
    $data=Read-PowertoolsState
    $recent=$active -and (Test-PowertoolsLiveState $data)
    $piped=@($clients | Where-Object {
        $_.CommandLine -match '(?:^|\s)--remote-debugging-pipe(?:\s|$)' -and
        $_.CommandLine -notmatch '--user-data-dir|--remote-debugging-port'
    })
    $private=$clients.Count -eq 1 -and $piped.Count -eq 1
    $legacy=$false
    if ($clients.Count -eq 1 -and $clients[0].CommandLine -match '(?:^|\s)--remote-debugging-port=0(?:\s|$)' -and
        $clients[0].CommandLine -match '(?:^|\s)--remote-debugging-address=127\.0\.0\.1(?:\s|$)' -and
        $clients[0].CommandLine -notmatch '--user-data-dir') {
        $listeners=@(Get-NetTCPConnection -OwningProcess $clients[0].ProcessId -State Listen -ErrorAction SilentlyContinue)
        $legacy=$listeners.Count -eq 1 -and $listeners[0].LocalAddress -eq '127.0.0.1'
    }
    $phase=if ($private -and $recent) { $data.phase }
        # Report the connected host's counters without enabling control of multiple instances.
        elseif ($Report -and $recent -and $data.phase -eq 'connected' -and $piped.Count -eq 1) {'partial'}
        elseif ($legacy -and $active) {'legacy'}
        elseif ($active -and $data.phase -cin 'protected','stopped' -and
            [Math]::Abs([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()-[long]$data.heartbeat) -lt 45000) { $data.phase }
        elseif ($active) {'starting'}
        elseif ($private) {'detached'}
        elseif ($clients.Count) {'ordinary'}
        elseif ($data.phase -in 'failed','publish-required') { $data.phase }
        else {'inactive'}
    $taskKey='HKCU:\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\SystemAppData\' + $package.PackageFamilyName + '\App'
    $native=Get-ItemPropertyValue -LiteralPath $taskKey -Name State -ErrorAction SilentlyContinue
    $login=Join-Path ([Environment]::GetFolderPath('Startup')) 'Codex Powertools.lnk'
    [pscustomobject]@{
        version=[string]$package.Version; node=$version; nodeReady=$nodeReady
        instances=$clients.Count; phase=$phase; assistantRunning=$active
        privatePipe=[bool]($private -and $recent); localDebugReady=$legacy
        recovery=$(if ($recent -and $data.recovery.result -is [string] -and
            $data.recovery.result -cin 'retrying','restored') { $data.recovery.result } else { $null })
        nativeStartupState=$native; loginShortcutPresent=(Test-Path -LiteralPath $login -PathType Leaf)
        release=$(if ($recent -and $data.release -match '^[0-9a-f]{10}$') { $data.release } else { $null })
        update=$(if ($recent -and $data.update -in 'updated','kept','rolled-back','incomplete','suspended') { $data.update } else { $null })
        # Report only the comparison. Do not expose paths or activation arguments.
        nativeLaunchName=$(if ($phase -in 'connected','partial' -and $piped.Count -eq 1) {
            [regex]::Match($piped[0].CommandLine,'^(?:"[^"]+"|\S+)').Value.Trim('"') -eq $exe
        } else { $null })
        bound=$(if ($phase -in 'connected','partial') { [int]$data.summary.counts.bound } else { $null })
        contextVisible=$(if ($phase -in 'connected','partial' -and $data.summary.readings) { [int]$data.summary.readings.context } else { $null })
        speedVisible=$(if ($phase -in 'connected','partial' -and $data.summary.readings) { [int]$data.summary.readings.speed } else { $null })
        quotaOnly=$(if ($phase -in 'connected','partial') { [int]$data.summary.counts.'quota-only' } else { $null })
        mount=$(if ($phase -in 'connected','partial') {
            if ($data.summary.settingsOnly -gt 0 -and $data.summary.settingsOnly -eq $data.summary.windows) { 'settings-only' }
            else { Get-PowertoolsMountReason $data.summary.counts }
        } else { $null })
    }
}

if ($Action -in 'AutoOn','Follow','FollowNext','Status','Check') {
    . (Join-Path $PSScriptRoot 'manage-desktop-auto-follow.ps1')
}

if ($Action -in 'AutoOn','Follow','FollowNext') {
    . (Join-Path $PSScriptRoot 'watch-desktop-launch.ps1')
    if ($Action -eq 'AutoOn') { Enable-PowertoolsFollow; return }
    Start-PowertoolsFollow ($Action -eq 'FollowNext')
    return
}

if ($Action -eq 'Repair') {
    $result=Invoke-PowertoolsRepairCommand
    exit $result
}

if ($Action -in 'Status','Check') {
    $status=Get-PowertoolsStatus -Report
    $follow=Get-PowertoolsFollowStatus
    $status | Add-Member -NotePropertyMembers @{
        followConfigured=$follow.configured; followRunning=$follow.running; followResult=$follow.last
        followMigrationRequired=$follow.legacy
    }
    if ($Action -eq 'Status') { $status | ConvertTo-Json -Compress; return }
    $labels=@{
        connected='已连接，私有管道运行中'; paused='已暂停，保留连接，可恢复'
        partial='已连接其中一个客户端，仅统计已连接的窗口'
        protected='插件服务不可用，保留客户端窗口，等待下次完整启动'
        stopped='插件已停止，保留客户端窗口'
        starting='助手正在启动或暂未返回状态'; legacy='旧版调试端口模式'
        ordinary='当前 ChatGPT 已普通启动，没有挂载插件'
        detached='助手已断开，需在下次完整启动时重新连接'
        inactive='未运行'; failed='助手启动失败'; 'publish-required'='请先使用 scripts/launchers/Publish-LocalUpdate.cmd 发布兼容版本'
    }
    Write-Host ('Codex Powertools  ·  '+$labels[$status.phase])
    if ($status.release) { Write-Host ("插件版本 "+$status.release) }
    if ($status.phase -eq 'paused' -and $status.update -eq 'suspended') {
        Write-Host '插件连续出错，已暂停。排查后可使用 Resume 恢复，当前客户端保持打开。'
    }
    elseif ($status.phase -eq 'starting' -and $status.recovery -eq 'retrying') { Write-Host '插件正在原连接上重试，客户端窗口保持打开。' }
    if ($status.phase -in 'connected','partial' -and $status.recovery -eq 'restored') { Write-Host '插件已在原连接上恢复。' }
    if ($status.phase -in 'connected','partial') {
        if ($status.nativeLaunchName -eq $true) {
            Write-Host '已挂载客户端的启动名称与 Windows 通知一致。'
        } elseif ($status.nativeLaunchName -eq $false) {
            Write-Host '已挂载客户端仍使用旧启动名称。保存草稿并等任务结束后，从托盘退出所有 ChatGPT 实例再打开，启用通知窗口复用。'
        }
        Write-Host ("已绑定且指标栏可见的窗口 "+$status.bound)
        if ($null -ne $status.contextVisible) {
            Write-Host ("显示上下文的窗口 "+$status.contextVisible+"，显示生成速度的窗口 "+$status.speedVisible)
        }
        if ($status.quotaOnly) { Write-Host ("等待会话匹配、仅显示额度的窗口 "+$status.quotaOnly) }
        if (!$status.bound -and !$status.quotaOnly) {
            $explain=switch ($status.mount) {
                'settings-only' { '桌面增强已暂停。打开侧栏 Powertools 可重新启用。' }
                'bound-covered' { '已绑定会话。重置追踪页已打开，返回会话后即可使用指标栏。' }
                'bound-hidden' { '已绑定会话。请加宽窗口或收起遮挡输入框的菜单。' }
                'dot-composer' { '当前是 Dot 输入框，不绑定本地 Codex 会话。切回本地对话后会自动恢复指标栏。' }
                'quota-hidden' { '尚未确认本地会话，额度控件当前不可见或不可点击。请检查输入区空间和遮挡。' }
                'switching' { '正在切换会话。' }
                'reconnecting' { '页面正在重新连接。' }
                'waiting-page' { '正在等待客户端页面。' }
                'no-thread' { '等待会话标识。' }
                'not-found' { '正在等待本地会话记录，期间可查看账号额度。' }
                'no-composer' { '没有识别到输入框，请切回有输入区的 Codex 对话。' }
                'ambiguous-composer' { '当前页面有多个输入框，请保留一个活动输入区。' }
                'ambiguous-thread' { '当前页面有多个候选会话，暂不显示指标。' }
                default { '无法唯一匹配本地会话记录，暂不显示指标。' }
            }
            Write-Host ($explain+'  ['+$status.mount+']')
        }
    }
    if ($status.phase -eq 'ordinary' -and !$follow.running) { Write-Host '需要插件时，可在任务完成并保存草稿后双击 scripts/launchers/Repair-DesktopConnection.cmd。' }
    if ($status.update) { Write-Host ('最近更新结果 '+$status.update) }
    if ($follow.legacy) { Write-Host '检测到旧版登录项。请双击 scripts/launchers/Enable-DesktopAutoFollow.cmd 更新启动路径。' }
    if ($follow.configured) { Write-Host '自动挂载登录项已安装。' }
    if ($follow.running) {
        Write-Host '自动挂载已开启。点原图标或 Windows 通知即可，首次连接时可能自动重开一次。'
        $reason=@{
            multiple='检测到多个客户端主进程，正在等待可以唯一确认的实例。将保留已打开的窗口。'
            existing='已保留原窗口。保存草稿并等任务结束后，从托盘完全退出，再点原图标即可。'
            checking='正在等待窗口响应并复查启动状态。'
            repaired='上次自动重开已连接。'
            arguments='启动包含不支持的参数，已保留原操作。'
            unready='启动检查未通过，保留原窗口。请检查 ChatGPT 商店启动别名和本地发布。'
            'window-timeout'='等待窗口响应超时，已保留原客户端。'
            'input-active'='启动检查期间检测到对当前客户端窗口的操作，已保留该窗口。'
            'input-unavailable'='无法确认当前客户端窗口的输入状态，已保留该窗口。'
            'not-closed'='未能确认正常退出，已停止自动重开。'
            'launch-failed'='未能确认重开后的连接。'
            cooldown='上次启动未完成，已阻止连续重启。'
            failed='上次自动检查失败，当前实例不会重复重启。'
        }
        if ($follow.last -and $reason[$follow.last]) { Write-Host $reason[$follow.last] }
    } elseif ($follow.configured) { Write-Host '启动检测未运行，双击 scripts/launchers/Enable-DesktopAutoFollow.cmd 可恢复。' }
    if ($status.nativeStartupState -eq 2) { Write-Host 'ChatGPT 原厂自启已开启。' }
    return
}

if ($Action -in 'Pause','Resume','Stop') {
    $status=Get-PowertoolsStatus
    $data=Read-PowertoolsState
    if (!$status.privatePipe -or !(Test-PowertoolsLiveState $data)) {
        Write-Host '未连接私有管道助手，没有更改当前窗口。'; exit 2
    }
    $command=@{ run=$data.run; action=$Action.ToLowerInvariant() } | ConvertTo-Json -Compress
    $commandPath=Join-Path (Get-PowertoolsHostDirectory) 'command.json'
    [IO.File]::WriteAllText($commandPath,$command,[Text.UTF8Encoding]::new($false))
    $goal=@{Pause='paused';Resume='connected';Stop='stopped'}[$Action]
    for ($i=0;$i -lt 60;$i++) {
        Start-Sleep -Milliseconds 200
        $after=Read-PowertoolsState
        if ($after.run -eq $data.run -and $after.phase -eq $goal -and !(Test-Path -LiteralPath $commandPath)) {
            Write-Host (@{Pause='已暂停，客户端保持打开。';Resume='已恢复插件。';Stop='已停止助手。重新接入需要在下次完整启动时建立管道。'}[$Action])
            return
        }
    }
    Write-Host '未能确认状态，请运行 scripts/launchers/Get-DesktopPluginStatus.cmd。'; exit 1
}

if ($Action -eq 'Start') {
    $status=Get-PowertoolsStatus
    if ($status.phase -eq 'paused') { & $PSCommandPath -Action Resume; exit $LASTEXITCODE }
    if ($status.assistantRunning) { Write-Host '助手已经运行。可用 scripts/launchers/Get-DesktopPluginStatus.cmd 查看状态。'; return }
    if ($status.instances) {
        Write-Host '原窗口已保留。请在任务完成并保存草稿后使用 scripts/launchers/Repair-DesktopConnection.cmd，或从托盘完全退出 ChatGPT 后双击 scripts/launchers/Start-DesktopPlugin.cmd。'
        exit 2
    }
    if (!$nodeReady) { Write-Host '需要 Node.js 24 或更高版本。'; exit 2 }
    if (!(Test-PowertoolsLaunchReady)) {
        Write-Host '无法核对 ChatGPT 的商店启动别名或本地发布。请从原图标打开，未直接运行包内文件。'
        exit 2
    }
    $old=(Read-PowertoolsState).run
    $params='-NoProfile -NonInteractive -WindowStyle Hidden -File "'+$PSCommandPath+'" -Action Launch'
    # Only digits cross the PowerShell boundary. The desktop argument is
    # constructed once by Node with shell=false and never stored in status.
    if ($NotificationTag) { $params+=' -NotificationTag '+$NotificationTag }
    $worker=Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $params -WindowStyle Hidden -PassThru
    for ($i=0;$i -lt 100;$i++) {
        Start-Sleep -Milliseconds 400
        $now=Read-PowertoolsState
        if ($now.run -ne $old -and $now.phase -eq 'connected') { Write-Host '已连接，插件在后台运行。'; return }
        if ($worker.HasExited) { break }
    }
    Write-Host '未能确认连接。请用 scripts/launchers/Get-DesktopPluginStatus.cmd 查看状态，必要时使用 scripts/launchers/Publish-LocalUpdate.cmd 重新发布。'; exit 1
}

$mutex=[Threading.Mutex]::new($false,$lockName)
$own=$false
try {
    try { $own=$mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $own=$true }
    if (!$own -or (Test-PowertoolsHost $legacyDesktop.hostMutex) -or @(Get-PowertoolsClients).Count) { exit 2 }
    $code=2
    if ($nodeReady -and (Test-Path -LiteralPath $hostEntry -PathType Leaf)) {
        $env:POWERTOOLS_CODEX_CLI=Join-Path $package.InstallLocation 'app\resources\codex.exe'
        if ($NotificationTag) { & $node $hostEntry $exe $NotificationTag }
        else { & $node $hostEntry $exe }
        $code=$LASTEXITCODE
    }
    exit $code
} finally {
    if ($own) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
