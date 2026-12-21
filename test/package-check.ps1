# Check the actual Windows application identity, not just the executable's path.
[CmdletBinding()]
param([int]$ClientId, [string]$TestProfile, [ValidatePattern('\A[0-9]+\z')][string]$NotificationTag)
$ErrorActionPreference='Stop'
$package=Get-AppxPackage -Name OpenAI.Codex
if ($package.PackageFamilyName -ne 'OpenAI.Codex_2p2nqsd0c76g0') { throw 'Unexpected package' }
$exe=Join-Path $package.InstallLocation 'app\ChatGPT.exe'
if ($ClientId) {
    $process=Get-Process -Id $ClientId
    $info=Get-CimInstance Win32_Process -Filter "ProcessId=$ClientId"
    # Each fixture argument is either unquoted or quoted as a whole by Node.
    # Check exact tokens and cardinality so duplicates and prefixes fail.
    $tokens=@([regex]::Matches($info.CommandLine,'(?:"[^"]+"|\S+)') | ForEach-Object { $_.Value.Trim('"') })
    if (!$TestProfile -or $tokens -cnotcontains ('--user-data-dir='+$TestProfile) -or
        $tokens -cnotcontains '--remote-debugging-pipe') { throw 'Not the newly launched isolated profile' }
    if ($NotificationTag) {
        if ($tokens.Count -ne 4 -or $tokens -cnotcontains ('type=click&tag='+$NotificationTag)) {
            throw 'Expected one matching notification activation'
        }
    } elseif ($tokens.Count -ne 3) { throw 'Unexpected desktop arguments' }
    # An app execution alias can preserve the MSIX identity but still name
    # a different Owl web profile. Compare the first argument with the
    # registered executable used by Windows notification activation.
    if ($tokens[0] -ne $exe) { throw 'Desktop launch name differs from notification activation' }
} else {
    $set=@(Get-Process -Name ChatGPT | Where-Object { $_.Path -eq $exe -and $_.MainWindowHandle -ne 0 })
    if ($set.Count -ne 1) { throw 'Expected a single visible desktop' }
    $process=$set[0]
}
if ($process.Path -ne $exe -or $process.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) {
    throw 'Unexpected desktop'
}
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class DesktopIdentityProbe {
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode)]
    public static extern int GetApplicationUserModelId(IntPtr h,ref uint size,StringBuilder value);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode)]
    public static extern int GetPackageFullName(IntPtr h,ref uint size,StringBuilder value);
}
'@
[uint32]$size=512
$id=[Text.StringBuilder]::new(512)
$appResult=[DesktopIdentityProbe]::GetApplicationUserModelId($process.Handle,[ref]$size,$id)
$size=512
$full=[Text.StringBuilder]::new(512)
$pkgResult=[DesktopIdentityProbe]::GetPackageFullName($process.Handle,[ref]$size,$full)
$native=$appResult -eq 0 -and $id.ToString() -eq $package.PackageFamilyName+'!App'
$packaged=$pkgResult -eq 0 -and $full.ToString() -eq $package.PackageFullName
[pscustomobject]@{sameExecutable=$true; packageMatch=$packaged; appIdMatch=$native; applicationStatus=$appResult; packageStatus=$pkgResult} |
    ConvertTo-Json -Compress
if (!$native -or !$packaged) { exit 1 }
