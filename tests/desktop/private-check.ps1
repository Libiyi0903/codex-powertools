#requires -Version 7.4
[CmdletBinding()]
param([ValidateSet('managed','ordinary','repair','background','auto','auto-visible','taskbar','notification','lifecycle','activity')][string]$Mode='managed')
$ErrorActionPreference='Stop'
$package=Get-AppxPackage OpenAI.Codex
if (@($package).Count -ne 1) {throw 'No unique desktop installation'}
$exe=Join-Path $package.InstallLocation 'app\ChatGPT.exe'
function Get-OriginalWindows {
    Get-Process ChatGPT -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe -and $_.MainWindowHandle -ne 0 } |
        Select-Object -ExpandProperty Id
}
$original=@(Get-OriginalWindows)
$parent=(Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath
$name='codex-powertools-pipe-test-'+[guid]::NewGuid().ToString('N')
$dir=Join-Path $parent $name
$null=New-Item -ItemType Directory -Path $dir
$exit=1
try {
    if ($Mode -eq 'lifecycle') {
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
        $running=@(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" |
            Where-Object { $_.ExecutablePath -eq $exe -and $_.CommandLine.Contains($dir) })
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
