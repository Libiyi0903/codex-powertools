#requires -Version 7.4
# Test a separate, empty profile. Do not change shortcuts, target an existing
# user's session, or print debugging URLs, page titles, or command lines.
[CmdletBinding()]
param([switch] $Run, [switch] $CheckMount, [switch] $WarmStart, [switch] $CheckAssistant)
$ErrorActionPreference = 'Stop'
if (-not $Run) { throw 'Use -Run to launch one temporary Codex instance.' }
$package = Get-AppxPackage -Name OpenAI.Codex
if (@($package).Count -ne 1) { throw 'Expected one OpenAI.Codex installation.' }
$exe = Join-Path $package.InstallLocation 'app\ChatGPT.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Desktop executable not found.' }
$before = @(Get-Process -Name ChatGPT -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe })
$original = @($before | Select-Object -ExpandProperty Id)
$windows = @($before | Where-Object MainWindowHandle -NE 0 | Select-Object -ExpandProperty Id)
$parent = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath
$name = 'codex-powertools-mount-test-' + [guid]::NewGuid().ToString('N')
$dir = Join-Path $parent $name
$profilePath = Join-Path $dir 'profile'
$homePath = Join-Path $dir 'codex-home'
$flag = "--user-data-dir=$profilePath"
$arguments = @("`"$flag`"", '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0')
$summary = [ordered]@{
    packageVersion = [string]$package.Version
    warmStart = [bool]$WarmStart
    existingTestProcessSurvived = $null
    secondLaunchExited = $null
    isolatedProcess = $false
    portFile = $false
    loopbackOnly = $false
    protocolResponded = $false
    pageCount = 0
    mount = $null
    assistant = $null
    initialProcessExited = $false
    originalMainWindowsPresent = $null
    originalProcessIdsStillPresent = $null
    cleanupComplete = $false
}
function Get-ProbeProcess {
    Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" |
        Where-Object { $_.ExecutablePath -eq $exe -and $_.ProcessId -notin $original -and
            $_.CommandLine.Contains($flag, [StringComparison]::OrdinalIgnoreCase) }
}
$null = New-Item -ItemType Directory -Path $dir
try {
    $null = New-Item -ItemType Directory -Path $profilePath, $homePath
    $marker = Join-Path $profilePath 'DevToolsActivePort'
    $probe = $null
    $second = $null
    $firstArgs = if ($WarmStart) { $arguments[0] } else { $arguments }
    $launch = @{FilePath=$exe; WindowStyle='Hidden'; PassThru=$true; WorkingDirectory=$dir; Environment=@{CODEX_HOME=$homePath}}
    $probe = Start-Process @launch -ArgumentList $firstArgs
    if ($WarmStart) {
        Start-Sleep -Seconds 4
        if ($probe.HasExited -or $probe.Id -notin @(Get-ProbeProcess).ProcessId -or (Test-Path -LiteralPath $marker)) {
            throw 'Cannot verify a running isolated baseline'
        }
        $second = Start-Process @launch -ArgumentList $arguments
    }
    $limit = [DateTime]::UtcNow.AddSeconds(10)
    do {
        Start-Sleep -Milliseconds 450
        $summary.initialProcessExited = $probe.HasExited
        $instances = @(Get-ProbeProcess)
        if ($instances.Count) { $summary.isolatedProcess = $true }
        if ($probe.HasExited -and -not $instances.Count) { break }
        if (-not (Test-Path -LiteralPath $marker -PathType Leaf)) { continue }
        $summary.portFile = $true
        $line = Get-Content -LiteralPath $marker -TotalCount 1
        if ($line -notmatch '^[0-9]{1,5}$' -or [int]$line -lt 1024 -or [int]$line -gt 65535) { continue }
        $listeners = @(Get-NetTCPConnection -LocalPort ([int]$line) -State Listen -ErrorAction SilentlyContinue)
        if (-not $listeners.Count -or @($listeners | Where-Object {
            $_.OwningProcess -notin $instances.ProcessId -or $_.LocalAddress -notin @('127.0.0.1','::1')
        }).Count) { continue }
        $summary.loopbackOnly = $true
        try {
            $info = Invoke-RestMethod -Uri "http://127.0.0.1:$line/json/version" -NoProxy -TimeoutSec 2 -MaximumRedirection 0
            $summary.protocolResponded = [bool]$info.'Protocol-Version'
            $pages = Invoke-RestMethod -Uri "http://127.0.0.1:$line/json/list" -NoProxy -TimeoutSec 2 -MaximumRedirection 0
            $summary.pageCount = @($pages | Where-Object type -EQ 'page').Count
            if ($summary.protocolResponded -and $summary.pageCount) {
                if ($CheckAssistant) {
                    $check = & node (Join-Path $PSScriptRoot 'desktop-check.ts') $profilePath
                    if ($LASTEXITCODE -eq 0) { $summary.assistant = $check | ConvertFrom-Json }
                    else { $summary.assistant = 'test-failed' }
                    break
                } elseif ($CheckMount) {
                    $check = & node (Join-Path $PSScriptRoot '..\..\scripts\diagnostics\probe-desktop-composer.mjs') $profilePath
                    if ($LASTEXITCODE -eq 0) { $summary.mount = $check | ConvertFrom-Json }
                    else { $summary.mount = 'test-failed' }
                }
                break
            }
        } catch { continue }
    } while ([DateTime]::UtcNow -lt $limit)
} finally {
    # Only the process created here, with the unique empty profile in its
    # command line, can be stopped. Never close other Codex windows by name.
    $matched = @(Get-ProbeProcess)
    if ($second) {
        $summary.existingTestProcessSurvived = -not $probe.HasExited
        $summary.secondLaunchExited = $second.HasExited
    }
    foreach ($instance in @($second, $probe)) {
        if ($instance -and -not $instance.HasExited -and $instance.Id -in $matched.ProcessId -and $instance.Id -notin $original) {
            $instance.Kill()
            $null = $instance.WaitForExit(5000)
        }
    }
    for ($i = 0; $i -lt 12 -and @(Get-ProbeProcess).Count; $i++) { Start-Sleep -Milliseconds 400 }
    $target = (Resolve-Path -LiteralPath $dir).ProviderPath
    if ($target -eq $dir -and (Split-Path -Parent $target) -eq $parent.TrimEnd('\') -and
        (Split-Path -Leaf $target) -eq $name -and -not (Get-Item -LiteralPath $target).LinkType -and
        -not @(Get-ProbeProcess).Count) {
        Remove-Item -LiteralPath $target -Recurse -Force
        $summary.cleanupComplete = -not (Test-Path -LiteralPath $target)
    }
    # Renderers can exit on their own. Check the actual user window separately.
    $after = @(Get-Process -Name ChatGPT -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe })
    $currentWindows = @($after | Where-Object MainWindowHandle -NE 0 | Select-Object -ExpandProperty Id)
    if ($windows.Count) {
        $summary.originalMainWindowsPresent = -not @($windows | Where-Object { $_ -notin $currentWindows }).Count
    }
    $summary.originalProcessIdsStillPresent = -not @($original | Where-Object { $_ -notin $after.Id }).Count
    [pscustomobject]$summary | ConvertTo-Json -Depth 5
}
if ($CheckAssistant -and ($summary.assistant.passed -ne $true -or -not $summary.cleanupComplete -or
    $summary.originalMainWindowsPresent -eq $false)) { exit 1 }
