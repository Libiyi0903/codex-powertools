#requires -Version 7.4
# pwsh.exe -NoProfile -NonInteractive -File tests/desktop/recovery-check.ps1 -Run
[CmdletBinding()]
param([switch]$Run)
$ErrorActionPreference='Stop'
if (!$Run -or !$IsWindows) { throw 'Requires Windows and an explicit -Run' }
$null=& (Join-Path $PSScriptRoot 'private-check.ps1') -Mode recovery -PreflightOnly
$package=@(Get-AppxPackage -Name OpenAI.Codex)
if ($package.Count -ne 1 -or $package[0].PackageFamilyName -ne 'OpenAI.Codex_2p2nqsd0c76g0') {
    throw 'No unique Codex package'
}
$exe=Join-Path $package[0].InstallLocation 'app\ChatGPT.exe'
if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Missing package executable' }
$node=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
Add-Type -Path (Join-Path $PSScriptRoot 'recovery-desktop.cs')
$parent=(Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath.TrimEnd('\')
$id=[guid]::NewGuid().ToString('N')
$root=Join-Path $parent "codex-powertools-recovery-$id"
$null=New-Item -ItemType Directory -Path $root
$marker=Join-Path $root 'owner.txt'
[IO.File]::WriteAllText($marker,$id)
# Reserve a loopback endpoint without listening so no proxy receives requests.
$sink=[Net.Sockets.Socket]::new('InterNetwork','Stream','Tcp')
try {
    $sink.ExclusiveAddressUse=$true
    $sink.Bind([Net.IPEndPoint]::new([Net.IPAddress]::Loopback,0))
    $offline="http://127.0.0.1:$($sink.LocalEndPoint.Port)"
    foreach ($sub in 'user','user\.codex','profile','roaming','local','temp') {
        $null=New-Item -ItemType Directory -Path (Join-Path $root $sub)
    }
    $envMap=@{
        SystemRoot=$env:SystemRoot; WINDIR=$env:SystemRoot; ComSpec=$env:ComSpec; ProgramFiles=$env:ProgramFiles
        PATH="$env:SystemRoot\System32;$env:SystemRoot"; TMP="$root\temp"; TEMP="$root\temp"
        USERPROFILE="$root\user"; HOME="$root\user"; HOMEDRIVE=$root.Substring(0,2); HOMEPATH=$root.Substring(2)+'\user'
        APPDATA="$root\roaming"; LOCALAPPDATA="$root\local"; CODEX_HOME="$root\user\.codex"
        CODEX_ELECTRON_USER_DATA_PATH="$root\profile"; CODEX_ELECTRON_START_IN_BACKGROUND='1'
        CODEX_CLI_PATH=(Join-Path $package[0].InstallLocation 'app\resources\codex.exe'); CODEX_APP_SERVER_FORCE_CLI='1'
        HTTP_PROXY=$offline; HTTPS_PROXY=$offline; ALL_PROXY=$offline; NO_PROXY='127.0.0.1,localhost'
        GIT_CONFIG_NOSYSTEM='1'; GIT_CONFIG_GLOBAL='NUL'; GIT_CEILING_DIRECTORIES=$root
        PT_RECOVERY_ID=$id; PT_RECOVERY_EXE=$exe
    }
    $block=(($envMap.Keys | Sort-Object | ForEach-Object { $_+'='+$envMap[$_] }) -join [char]0)+[char]0
    [RecoveryDesktop]::Run($node,(Join-Path $PSScriptRoot 'recovery-check.mjs'),$root,$block)
    $report=Get-Content -Raw -LiteralPath (Join-Path $root 'result.json') | ConvertFrom-Json
    $report | ConvertTo-Json -Compress
    if (!$report.passed -or (Test-Path -LiteralPath "$root\user\.codex\auth.json")) { throw 'Recovery check failed' }
} finally {
    $sink.Dispose()
    $owned=(Resolve-Path -LiteralPath $root).ProviderPath
    if ($owned -cne $root -or (Split-Path -Parent $owned) -cne $parent -or
        (Split-Path -Leaf $owned) -cne "codex-powertools-recovery-$id" -or (Get-Item -LiteralPath $owned).LinkType -or
        (Get-Content -LiteralPath $marker -Raw) -cne $id -or
        (Get-ChildItem -LiteralPath $owned -Force -Recurse -Attributes ReparsePoint | Select-Object -First 1)) {
        throw 'Unsafe fixture cleanup refused'
    }
    Remove-Item -LiteralPath $owned -Recurse -Force
}
