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
    $savedDescription=$link.Description
    if ($savedDescription -cne $spec.description -and $savedDescription -cne $spec.portableDescription) {
        throw 'Unexpected shortcut description'
    }
    $root=Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
    if ($link.Arguments -notlike '*\control-desktop-plugin.ps1" -Action Follow' -or $link.TargetPath -ne $spec.target -or
        $link.WorkingDirectory -ne $root) { throw 'Unexpected link target' }
    $legacy=$link.Arguments.Replace('\control-desktop-plugin.ps1"', '\p5.ps1"')
    $link.Arguments=$legacy
    $link.Save()
    if ((Get-PowertoolsLoginKind $spec) -ne 'legacy' -or (Add-PowertoolsLoginLink $spec) -ne 'migrated' -or
        (Add-PowertoolsLoginLink $spec) -ne 'unchanged') { throw 'Legacy migration failed' }
    $link=$shell.CreateShortcut($spec.file)
    if ($link.Arguments -cne $spec.arguments -or $link.WindowStyle -ne 7) { throw 'Migration readback failed' }
    if ((Remove-PowertoolsLoginLink $spec) -ne 'removed' -or (Add-PowertoolsLoginLink $spec) -ne 'installed') {
        throw 'Remove and reinstall failed'
    }
    $link=$shell.CreateShortcut($spec.file)
    $link.Arguments=$legacy
    $link.Description='Separate program'
    $link.Save()
    $guarded=0
    try { Add-PowertoolsLoginLink $spec } catch { $guarded++ }
    try { Remove-PowertoolsLoginLink $spec } catch { $guarded++ }
    if ($guarded -ne 2 -or (Get-PowertoolsLoginKind $spec) -ne 'conflict') { throw 'Collision protection failed' }
    $link.Description=$savedDescription
    $link.Save()
    if ((Remove-PowertoolsLoginLink $spec) -ne 'removed' -or
        (Remove-PowertoolsLoginLink $spec) -ne 'unchanged' -or @(Get-ChildItem $temp -Force).Count) { throw 'Remove failed' }
    # WSH can lose characters outside the system code page. A Unicode-capable
    # installation may preserve the input, otherwise require our exact fallback.
    $probe=$spec.Clone()
    $probe.description='Codex Powertools '+[char]::ConvertFromUtf32(128640)
    if ((Add-PowertoolsLoginLink $probe) -ne 'installed') { throw 'Unicode install failed' }
    $actual=$shell.CreateShortcut($probe.file).Description
    if ($actual -cne $probe.description -and $actual -cne $probe.portableDescription) { throw 'Lossy description accepted' }
    if ((Get-PowertoolsLoginKind $probe) -ne 'ours' -or (Remove-PowertoolsLoginLink $probe) -ne 'removed') {
        throw 'Unicode readback failed'
    }
    Write-Output 'passed=install,readback,duplicate,migrate,repeat-migrate,remove,reinstall,protect-write,protect-remove,legacy-remove,repeat-remove,unicode'
} finally {
    $target=(Resolve-Path -LiteralPath $temp).ProviderPath
    if ($target -eq $temp -and (Split-Path -Parent $target) -eq $parent.TrimEnd('\') -and
        (Split-Path -Leaf $target) -eq $name -and !(Get-Item -LiteralPath $target).LinkType) {
        Remove-Item -LiteralPath $target -Recurse -Force
    }
}
