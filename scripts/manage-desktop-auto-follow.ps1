# One current-user Startup shortcut. No changes to the packaged startup task,
# the taskbar, the app shortcut, the registry or file/protocol associations.
function Get-PowertoolsLoginSpec {
    $folder=[Environment]::GetFolderPath('Startup')
    if (!$folder -or !(Test-Path -LiteralPath $folder -PathType Container)) { throw '无法定位本用户的启动文件夹。' }
    # 使用兼容入口，使既有登录项和新实现共用同一配置。
    $scriptPath=Join-Path $PSScriptRoot 'p5.ps1'
    return @{
        file=(Join-Path $folder 'Codex Powertools.lnk')
        target=(Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe')
        arguments=('-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -File "'+$scriptPath+'" -Action Follow')
        directory=(Split-Path -Parent $PSScriptRoot)
        description='Codex Powertools · 跟随 ChatGPT 启动，缺少连接时自动重开一次'
    }
}

function Get-PowertoolsLoginKind($spec) {
    if (!(Test-Path -LiteralPath $spec.file)) { return 'absent' }
    $info=Get-Item -LiteralPath $spec.file -Force
    if ($info.PSIsContainer -or ($info.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return 'conflict' }
    $shell=New-Object -ComObject WScript.Shell
    $link=$shell.CreateShortcut($spec.file)
    if ($link.TargetPath -eq $spec.target -and $link.Arguments -ceq $spec.arguments -and
        $link.WorkingDirectory -eq $spec.directory -and $link.Description -ceq $spec.description) { return 'ours' }
    return 'conflict'
}

function Add-PowertoolsLoginLink($spec) {
    $kind=Get-PowertoolsLoginKind $spec
    if ($kind -eq 'ours') { return 'unchanged' }
    if ($kind -ne 'absent') { throw '存在同名的其他启动项，未覆盖。' }
    if (!(Test-Path -LiteralPath $spec.target -PathType Leaf)) { throw 'Windows PowerShell 不可用。' }
    $temp=$spec.Clone()
    $temp.file=Join-Path (Split-Path -Parent $spec.file) ('Codex-Powertools-'+[guid]::NewGuid().ToString('N')+'.lnk')
    try {
        $shell=New-Object -ComObject WScript.Shell
        $link=$shell.CreateShortcut($temp.file)
        $link.TargetPath=$spec.target
        $link.Arguments=$spec.arguments
        $link.WorkingDirectory=$spec.directory
        $link.Description=$spec.description
        $link.WindowStyle=7
        $link.Save()
        if ((Get-PowertoolsLoginKind $temp) -ne 'ours') { throw '新快捷方式校验失败。' }
        [IO.File]::Move($temp.file,$spec.file)
    } finally {
        if (Test-Path -LiteralPath $temp.file -PathType Leaf) { Remove-Item -LiteralPath $temp.file -Force }
    }
    if ((Get-PowertoolsLoginKind $spec) -ne 'ours') { throw '启动项写入后校验失败。' }
    return 'installed'
}

function Remove-PowertoolsLoginLink($spec) {
    $kind=Get-PowertoolsLoginKind $spec
    if ($kind -eq 'absent') { return 'unchanged' }
    if ($kind -ne 'ours') { throw '同名启动项不属于本项目，未删除。' }
    Remove-Item -LiteralPath $spec.file
    if (Test-Path -LiteralPath $spec.file) { throw '启动项移除失败。' }
    return 'removed'
}

function Get-PowertoolsFollowEvent {
    try { return [Threading.EventWaitHandle]::OpenExisting('Local\CodexPowertoolsFollowStop') }
    catch [Threading.WaitHandleCannotBeOpenedException] { return $null }
}

function Get-PowertoolsFollowStatus {
    $spec=Get-PowertoolsLoginSpec
    $kind=Get-PowertoolsLoginKind $spec
    $stop=Get-PowertoolsFollowEvent
    $running=$false
    if ($stop) {
        try { $running=!$stop.WaitOne(0) } finally { $stop.Dispose() }
    }
    $last=$null
    try {
        $record=[IO.File]::ReadAllText((Join-Path $root '.runtime\p5\follow.json')) | ConvertFrom-Json
        if ($record.result -in 'waiting','existing','managed','checking','repaired','arguments','unsafe','changed',
            'unready','not-closed','launch-failed','cooldown','busy','stopped','failed') { $last=$record.result }
    } catch {}
    return @{ configured=($kind -eq 'ours'); running=$running; last=$last }
}

function Enable-PowertoolsFollow {
    $spec=Get-PowertoolsLoginSpec
    if (!(Test-PowertoolsRepairReady)) { throw '启动检查未通过，未修改登录项。请核对 ChatGPT 商店启动别名、Node.js 24 和本地发布。' }
    $installed=Add-PowertoolsLoginLink $spec
    if (!(Get-PowertoolsFollowStatus).running) {
        # Installation never targets a process that was already open.
        $params=$spec.arguments -replace ' -Action Follow$',' -Action FollowNext'
        $child=Start-Process -FilePath $spec.target -ArgumentList $params -WorkingDirectory $spec.directory -WindowStyle Hidden -PassThru
        for ($i=0;$i -lt 60;$i++) {
            Start-Sleep -Milliseconds 250
            if ((Get-PowertoolsFollowStatus).running -or $child.HasExited) { break }
        }
    }
    $health=Get-PowertoolsFollowStatus
    if (!$health.configured -or !$health.running) { throw '未核实跟随程序运行，请用 scripts/launchers/Get-DesktopPluginStatus.cmd 查看状态。' }
    Write-Host ('自动挂载已启用，保留原厂自启。登录项 '+$installed)
    Write-Host $spec.file
}

function Disable-PowertoolsFollow {
    $spec=Get-PowertoolsLoginSpec
    $removed=Remove-PowertoolsLoginLink $spec
    $stop=Get-PowertoolsFollowEvent
    if ($stop) { try { $null=$stop.Set() } finally { $stop.Dispose() } }
    Write-Host ('已关闭自动挂载，现有客户端与插件连接保持不变。登录项 '+$removed)
}
