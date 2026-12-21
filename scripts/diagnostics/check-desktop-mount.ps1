# The user invokes this manually after exiting Codex. No scheduled task,
# shortcut changes, credential reads, forced exits, or profile migration.
# Save as UTF-8 with BOM for Windows PowerShell 5.1.
[CmdletBinding()]
param([switch] $PreflightOnly)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if (-not $PreflightOnly) {
    Write-Host 'Codex Powertools - 桌面挂载检查'
    Write-Host '请先在托盘中完全退出 Codex。测试时只打开原来的一条 Codex 对话。'
    Write-Host '此次启动会开启本机调试。测试后请完全退出，再用原入口打开。'
}
$package = Get-AppxPackage -Name 'OpenAI.Codex'
if (@($package).Count -ne 1) { throw 'Expected exactly one installed Codex package.' }
$exe = Join-Path $package.InstallLocation 'app\ChatGPT.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Desktop application not found.' }
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$probe = Join-Path $PSScriptRoot 'probe-desktop-composer.mjs'
if (-not (Test-Path -LiteralPath $probe -PathType Leaf)) { throw 'Missing mount probe.' }
$nodeVersion = & $node --version
if ($nodeVersion -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 24) { throw 'Requires Node 24 or newer.' }
$active = @(Get-Process -Name ChatGPT -ErrorAction SilentlyContinue)
if ($active.Count) {
    Write-Host 'ALREADY_RUNNING  Codex 正在运行，未作更改。'
    if ($PreflightOnly) { return }
    exit 2
}
if ($PreflightOnly) { Write-Host 'READY - No changes.'; return }

$report = [ordered]@{ version = [string]$package.Version; status = 'port-unavailable' }
try {
    Write-Host '启动后，请在 60 秒内打开现有的 Codex 本地项目对话。'
    $process = Start-Process -FilePath $exe -PassThru -WindowStyle Normal -ArgumentList @(
        '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0')
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    do {
        Start-Sleep -Milliseconds 700
        if ($process.HasExited) { $report.status = 'launch-redirected'; break }
        $identity = Get-CimInstance Win32_Process -Filter "ProcessId=$($process.Id)"
        if ($identity.ExecutablePath -ne $exe -or $identity.CommandLine -notmatch '--remote-debugging-port=0(\s|$)') {
            $report.status = 'unexpected-process'
            break
        }
        $listeners = @(Get-NetTCPConnection -OwningProcess $process.Id -State Listen -ErrorAction SilentlyContinue)
        if (-not $listeners.Count) { continue }
        if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1') {
            $report.status = 'unexpected-listener'
            break
        }
        if ($process.HasExited) { $report.status = 'exited'; break }
        $result = & $node $probe --one-time ([string]$listeners[0].LocalPort)
        if ($LASTEXITCODE -ne 0) { $report.status = 'probe-failed'; break }
        $report.mount = $result | ConvertFrom-Json
        $report.status = $report.mount.status
        break
    } while ([DateTime]::UtcNow -lt $deadline)
} finally {
    $output = Join-Path $PSScriptRoot ('desktop-mount-result-' + [DateTime]::Now.ToString('yyyyMMdd-HHmmss-fff') + '.json')
    $summary = $report | ConvertTo-Json -Depth 4
    $summary | Out-File -FilePath $output -Encoding utf8 -NoClobber
    Write-Host $summary
    Write-Host "报告已保存到 $output"
    Write-Host '测试结束后请从托盘完全退出 Codex，关闭调试端口，再用原入口打开。'
}
if ($report.status -ne 'verified') {
    Write-Host '测试未通过，请保留上方的状态，方便排查。'
    exit 1
}
