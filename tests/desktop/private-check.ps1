#requires -Version 7.4
[CmdletBinding()]
param([ValidateSet('managed','ordinary','repair','background','auto','auto-visible','taskbar','notification','lifecycle','activity','coexist','coexist-lite','recovery')][string]$Mode='managed',
    [switch]$PreflightOnly)
$ErrorActionPreference='Stop'
$package=Get-AppxPackage OpenAI.Codex
if (@($package).Count -ne 1) {throw 'No unique desktop installation'}
$exe=Join-Path $package.InstallLocation 'app\ChatGPT.exe'
if ($Mode -in 'coexist','coexist-lite','recovery') {
    # Profile separation protects data, not memory. Don't add load on top
    # of an unrelated isolated run, even if it has no visible windows.
    $count=if ($Mode -eq 'coexist') { 3 } else { 1 }
    $other=@(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" | Where-Object {
        $_.ExecutablePath -eq $exe -and $_.CommandLine -notmatch '(?:^|\s)--type=' -and
        $_.CommandLine -match '--user-data-dir'
    })
    if ($other.Count) { throw 'Another test profile is running. No desktop launched.' }
    $memory=Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory
    if ($memory.AvailableMBytes -lt (3+$count)*1024 -or
        ($memory.CommitLimit-$memory.CommittedBytes) -lt (3+2*$count)*1GB) {
        throw 'Insufficient headroom for the entire desktop scenario. No desktop launched.'
    }
}
if ($PreflightOnly) { Write-Output 'Preflight passed. No desktop launched.'; return }
function Get-OriginalWindows {
    Get-Process ChatGPT -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe -and $_.MainWindowHandle -ne 0 } |
        ForEach-Object { '{0}:{1}:{2}' -f $_.Id,$_.StartTime.ToFileTimeUtc(),$_.MainWindowHandle }
}
$original=@(Get-OriginalWindows)
$parent=(Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath
$name='codex-powertools-pipe-test-'+[guid]::NewGuid().ToString('N')
$dir=Join-Path $parent $name
$null=New-Item -ItemType Directory -Path $dir
$exit=1
try {
    if ($Mode -in 'coexist','coexist-lite') {
        & node.exe (Join-Path $PSScriptRoot 'coexist.ts') $exe $dir $Mode
        $exit=$LASTEXITCODE
    } elseif ($Mode -eq 'lifecycle') {
        & (Join-Path $PSScriptRoot 'lifecycle.ps1') -FixtureRoot $dir -Executable $exe
        $exit=0
    } elseif ($Mode -eq 'activity') {
        & node.exe (Join-Path $PSScriptRoot 'activity-check.mjs') $exe $dir
        $exit=$LASTEXITCODE
    } else {
        & node.exe (Join-Path $PSScriptRoot 'private-check.ts') $exe $dir $Mode
        $exit=$LASTEXITCODE
    }
} finally {
    for ($i=0;$i -lt 20;$i++) {
        $running=@(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe' OR Name='node.exe'" |
            Where-Object { ($_.ExecutablePath -eq $exe -or $_.Name -eq 'node.exe') -and
                $_.CommandLine -and $_.CommandLine.Contains($dir) })
        if (!$running.Count) { break }
        Start-Sleep -Milliseconds 300
    }
    $target=(Resolve-Path -LiteralPath $dir).ProviderPath
    if (!$running.Count -and $target -eq $dir -and (Split-Path -Parent $target) -eq $parent.TrimEnd('\') -and
        (Split-Path -Leaf $target) -eq $name -and !(Get-Item -LiteralPath $target).LinkType) {
        Remove-Item -LiteralPath $target -Recurse -Force
    }
    $current=@(Get-OriginalWindows)
    $retained=@($original|Where-Object {$_ -notin $current}).Count -eq 0
    $clean=!(Test-Path -LiteralPath $dir)
    [pscustomobject]@{originalWindowsRetained=$retained;temporaryCleaned=$clean} | ConvertTo-Json -Compress
}
if (!$retained -or !$clean) {exit 1}
exit $exit
