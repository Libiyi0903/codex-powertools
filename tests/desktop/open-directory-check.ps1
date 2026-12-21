#requires -Version 7.4
# Opt-in Windows desktop check. A successful spawn can still create a hidden Explorer window.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FolderWindow {
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hwnd, int state);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    public static bool Above(IntPtr window, IntPtr reference) {
        if (reference == IntPtr.Zero) return false;
        for (int i = 0; i < 512 && reference != IntPtr.Zero; i++) {
            if (window == reference) return true;
            reference = GetWindow(reference, 3); // GW_HWNDPREV
        }
        return false;
    }
}
'@
$shell = New-Object -ComObject Shell.Application
$existing = @($shell.Windows() | ForEach-Object { $_.HWND })
$folder = Join-Path ([IO.Path]::GetTempPath()) ('Powertools 目录 & (test) ' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $folder
function Get-TestFolderWindow {
    foreach ($window in $shell.Windows()) {
        try {
            if ($window.HWND -notin $existing -and $window.Document.Folder.Self.Path -eq $folder) {
                $window
            }
        } catch { continue } # An unrelated window can close during enumeration.
    }
}
function Test-FolderPresentation([string]$scenario, [IntPtr]$expected = [IntPtr]::Zero) {
    node.exe --input-type=module -e "import { openDirectory } from './src/adapters/git/git-command.ts'; await openDirectory(process.argv[1]);" $folder
    if ($LASTEXITCODE) { throw 'Directory opener failed' }
    Start-Sleep -Milliseconds 400
    $matchesFound = @(Get-TestFolderWindow)
    if ($matchesFound.Count -ne 1) { throw "Expected one window, got $($matchesFound.Count)" }
    $handle = [IntPtr]$matchesFound[0].HWND
    if ($expected -ne [IntPtr]::Zero -and $expected -ne $handle) { throw 'Window was not reused' }
    if (![FolderWindow]::IsWindowVisible($handle) -or [FolderWindow]::IsIconic($handle)) { throw 'Hidden or minimized' }
    if ([FolderWindow]::GetWindowLong($handle, -20) -band 8) { throw 'Window was left pinned' }
    $focused = [FolderWindow]::GetForegroundWindow()
    if (![FolderWindow]::Above($handle, $focused)) { throw "Folder is behind the focused window ($scenario)" }
    Write-Host "PASS $scenario visible=true inFront=true keyboardFocus=$($focused -eq $handle) pinned=false"
    return $handle
}
Push-Location -LiteralPath (Join-Path $PSScriptRoot '..\..')
try {
    $created = Test-FolderPresentation 'new'
    [void][FolderWindow]::ShowWindowAsync($created, 6)
    Start-Sleep -Milliseconds 400
    if (![FolderWindow]::IsIconic($created)) { throw 'Could not minimize test window' }
    $null = Test-FolderPresentation 'restore' $created
    $null = Test-FolderPresentation 'reuse' $created
} finally {
    Pop-Location
    foreach ($testWindow in @(Get-TestFolderWindow)) {
        if (@($shell.Windows() | Where-Object HWND -EQ $testWindow.HWND).Count -eq 1 -and
            $testWindow.Document.Folder.Self.Path -eq $folder) {
            $testWindow.Quit()
        }
    }
    [IO.Directory]::Delete($folder, $false)
}
