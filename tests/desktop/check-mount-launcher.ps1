# Run the same entry point as Explorer, with the actual PowerShell banner.
# Stop the test copy before app lookup so this can never launch the desktop app.
$ErrorActionPreference = 'Stop'
$temp = Join-Path ([IO.Path]::GetTempPath()) ('powertools launcher ' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $temp
$cmd = Join-Path $temp 'Check-DesktopMount.cmd'
$stub = Join-Path $temp 'check-desktop-mount.ps1'
$stdout = Join-Path $temp 'stdout.txt'
$stderr = Join-Path $temp 'stderr.txt'
try {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '..\..\scripts\diagnostics\Check-DesktopMount.cmd') -Destination $cmd
    $source = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\..\scripts\diagnostics\check-desktop-mount.ps1') -Raw -Encoding UTF8
    $cut = $source.IndexOf('$package = Get-AppxPackage')
    if ($cut -le 0) { throw 'Could not isolate startup banner' }
    foreach ($exit in 0, 2) {
        $test = $source.Substring(0, $cut) + "Write-Host 'ONE_TIME_STUB'`r`nexit $exit`r`n"
        [IO.File]::WriteAllText($stub, $test, [Text.UTF8Encoding]::new($true))
        $proc = Start-Process -FilePath $env:ComSpec -WindowStyle Hidden -Wait -PassThru `
            -ArgumentList '/d /c Check-DesktopMount.cmd <nul' -WorkingDirectory $temp `
            -RedirectStandardError $stderr -RedirectStandardOutput $stdout
        $err = [IO.File]::ReadAllText($stderr)
        $out = [IO.File]::ReadAllText($stdout)
        if ($err.Trim()) { throw $err }
        foreach ($line in @('请先在托盘中完全退出 Codex。', '此次启动会开启本机调试。测试后请完全退出，再用原入口打开。', 'ONE_TIME_STUB')) {
            if (-not $out.Contains($line)) { throw "Missing banner text: $line" }
        }
        if ($proc.ExitCode -ne $exit) { throw "Expected $exit, got $($proc.ExitCode)" }
        Write-Output "PASS: complete launcher banner, empty stderr, exit $exit"
    }
    if ([IO.File]::ReadAllBytes($cmd) -gt 127) { throw 'CMD must stay ASCII-only' }
} finally {
    Remove-Item -LiteralPath $cmd,$stub,$stdout,$stderr -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $temp
}
