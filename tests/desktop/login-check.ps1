# Check the exact link format in a disposable directory, never in Startup.
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '..\..\scripts\manage-desktop-auto-follow.ps1')
$spec=Get-PowertoolsLoginSpec
$parent=(Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath
$name='codex-powertools-link-'+[guid]::NewGuid().ToString('N')
$temp=Join-Path $parent $name
$null=New-Item -ItemType Directory -Path $temp
$spec.file=Join-Path $temp 'Codex Powertools.lnk'
try {
    if ((Get-PowertoolsLoginKind $spec) -ne 'absent') { throw 'Expected empty folder' }
    if ((Add-PowertoolsLoginLink $spec) -ne 'installed') { throw 'Install failed' }
    $before=[Convert]::ToBase64String([IO.File]::ReadAllBytes($spec.file))
    if ((Add-PowertoolsLoginLink $spec) -ne 'unchanged' -or
        [Convert]::ToBase64String([IO.File]::ReadAllBytes($spec.file)) -cne $before) {
        throw 'Repeat install overwrote file'
    }
    $shell=New-Object -ComObject WScript.Shell
    $link=$shell.CreateShortcut($spec.file)
    $root=Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
    if ($link.Arguments -notmatch ' -Action Follow$' -or $link.TargetPath -ne $spec.target -or
        $link.WorkingDirectory -ne $root) { throw 'Unexpected link target' }
    $link.Description='Separate program'
    $link.Save()
    $guarded=0
    try { Add-PowertoolsLoginLink $spec } catch { $guarded++ }
    try { Remove-PowertoolsLoginLink $spec } catch { $guarded++ }
    if ($guarded -ne 2 -or (Get-PowertoolsLoginKind $spec) -ne 'conflict') { throw 'Collision protection failed' }
    $link.Description=$spec.description
    $link.Save()
    if ((Remove-PowertoolsLoginLink $spec) -ne 'removed' -or
        (Remove-PowertoolsLoginLink $spec) -ne 'unchanged' -or @(Get-ChildItem $temp -Force).Count) { throw 'Remove failed' }
    Write-Output 'passed=install,readback,duplicate,protect-write,protect-remove,remove,repeat-remove'
} finally {
    $target=(Resolve-Path -LiteralPath $temp).ProviderPath
    if ($target -eq $temp -and (Split-Path -Parent $target) -eq $parent.TrimEnd('\') -and
        (Split-Path -Leaf $target) -eq $name -and !(Get-Item -LiteralPath $target).LinkType) {
        Remove-Item -LiteralPath $target -Recurse -Force
    }
}
