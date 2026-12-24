# Windows PowerShell 5.1 / PowerShell 7. Read-only until -Apply is supplied.
[CmdletBinding()]
param(
    [switch]$Plan, [switch]$Apply, [switch]$Cli, [switch]$Desktop,
    [switch]$Uninstall, [switch]$NoStatusline, [switch]$ReplaceStatusline,
    [switch]$NoAutoFollow, [switch]$AddToPath,
    [string]$Archive, [string]$Manifest, [string]$Target,
    [ValidateSet('main','dev')][string]$Release
)
$ErrorActionPreference='Stop'
if ($Plan -and $Apply) { throw 'Choose -Plan or -Apply.' }
$node=Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$node -or (& $node.Source --version) -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 24) {
    throw 'Install Node.js 24 LTS or newer manually, then retry. https://nodejs.org/'
}
$command=if ($Uninstall) {'uninstall'} else {'install'}
$flags=@($command)
foreach($k in 'Apply','Cli','Desktop','NoStatusline','ReplaceStatusline','NoAutoFollow','AddToPath'){
    if ($PSBoundParameters[$k]) {
        $flags+='--'+(($k -creplace '([a-z])([A-Z])','$1-$2').ToLowerInvariant())
    }
}
foreach($k in 'Archive','Manifest','Target','Release'){
    if ($PSBoundParameters[$k]) { $flags+='--'+$k.ToLowerInvariant(); $flags+=$PSBoundParameters[$k] }
}
& $node.Source (Join-Path $PSScriptRoot 'scripts\codex-pt.ts') @flags
exit $LASTEXITCODE
