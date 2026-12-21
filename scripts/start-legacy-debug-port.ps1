# UTF-8 BOM. The CMD wrapper is intentionally ASCII only.
[CmdletBinding(DefaultParameterSetName='Status')]
param(
    [Parameter(ParameterSetName='Status')][switch] $Status,
    [Parameter(ParameterSetName='Start', Mandatory)][switch] $Start
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$package = Get-AppxPackage -Name OpenAI.Codex
if (@($package).Count -ne 1) { throw '没有找到唯一的 Codex 安装包。' }
$exe = Join-Path $package.InstallLocation 'app\ChatGPT.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw '找不到已安装的桌面程序。' }
$entry = Join-Path $PSScriptRoot 'legacy-debug-port-cli.ts'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$nodeVersion = & $node --version
if ($nodeVersion -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 24) { throw '需要 Node.js 24 或更高版本。' }

function Get-CodexMain {
    Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" | Where-Object {
        $_.ExecutablePath -eq $exe -and $_.CommandLine -notmatch '--type='
    }
}

function Test-LocalOptions($instance) {
    return $instance.CommandLine -match '(?:^|\s)--remote-debugging-address=127\.0\.0\.1(?:\s|$)' -and
        $instance.CommandLine -match '(?:^|\s)--remote-debugging-port=0(?:\s|$)' -and
        $instance.CommandLine -notmatch '--user-data-dir'
}

function Get-VerifiedPort($instance) {
    if (-not (Test-LocalOptions $instance)) { return $null }
    $items = @(Get-NetTCPConnection -OwningProcess $instance.ProcessId -State Listen -ErrorAction SilentlyContinue)
    if ($items.Count -ne 1 -or $items[0].LocalAddress -ne '127.0.0.1') { return $null }
    $same = @(Get-CodexMain | Where-Object {
        $_.ProcessId -eq $instance.ProcessId -and $_.CreationDate -eq $instance.CreationDate
    })
    if ($same.Count -ne 1) { return $null }
    return $items[0].LocalPort
}

$mutex = [Threading.Mutex]::new($false, 'Local\CodexPowertoolsP1')
$acquired = $false
try {
    try { $acquired = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $acquired = $true }
    $main = @(Get-CodexMain)
    if (-not $Start) {
        $ready = $main.Count -eq 1 -and [bool](Get-VerifiedPort $main[0])
        [pscustomobject]@{
            version = [string]$package.Version
            node = $nodeVersion
            instances = $main.Count
            localDebugReady = $ready
            assistantRunning = -not $acquired
        } | ConvertTo-Json -Compress
        return
    }
    if (-not $acquired) { Write-Host '已有助手正在运行。更新请用 npm run update。'; exit 2 }
    if ($main.Count -gt 1) { Write-Host '检测到多个主进程，无法确定应连接的窗口。'; exit 2 }
    if ($main.Count -and -not (Test-LocalOptions $main[0])) {
        Write-Host '当前 Codex 没有启用本机调试，未做更改。'
        Write-Host '请在任务完成后从托盘完全退出客户端，再双击 scripts/launchers/Start-LegacyDebugPort.cmd。日常插件更新不需要再次退出。'
        exit 2
    }
    Write-Host 'Codex Powertools'
    Write-Host '测试期间本机其他程序可以访问调试接口。完全退出 Codex 才会关闭该接口。'
    if (-not $main.Count) {
        if (Get-Process -Name ChatGPT -ErrorAction SilentlyContinue) {
            Write-Host '仍有桌面进程在运行，请等待退出后再试。'; exit 2
        }
        $process = Start-Process -FilePath $exe -WindowStyle Normal -PassThru -ArgumentList @(
            '--remote-debugging-address=127.0.0.1','--remote-debugging-port=0')
        $main = @(Get-CodexMain | Where-Object { $_.ProcessId -eq $process.Id })
        if ($main.Count -ne 1) { throw '无法确认新启动的客户端，已停止连接。' }
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    do {
        $port = Get-VerifiedPort $main[0]
        if ($port) { break }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $port) { throw '没有找到此进程独占的本机调试接口。请从托盘退出测试客户端。' }
    $env:POWERTOOLS_VERIFIED_PORT = [string]$port
    $env:POWERTOOLS_CODEX_CLI = Join-Path $package.InstallLocation 'app\resources\codex.exe'
    try {
        & $node $entry run
        $code = $LASTEXITCODE
    } finally {
        Remove-Item Env:POWERTOOLS_VERIFIED_PORT,Env:POWERTOOLS_CODEX_CLI -ErrorAction SilentlyContinue
    }
    exit $code
} finally {
    if ($acquired) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
