import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

// The helper runs outside the foreground app. Starting explorer.exe alone can
// leave the directory behind the client, even when the window is visible.
const showFolder = String.raw`
$ErrorActionPreference = 'Stop'
$folder = $env:POWERTOOLS_OPEN_FOLDER
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FolderWindow {
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int state);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int index);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, uint flags);

    public static void Raise(IntPtr h) {
        if (GetForegroundWindow() == h || SetForegroundWindow(h)) return;
        // If Windows keeps keyboard focus in the client, raise the folder
        // without moving, resizing, stealing focus or leaving it pinned.
        if ((GetWindowLong(h, -20) & 8) != 0) return; // already topmost
        const uint flags = 0x13; // NOSIZE | NOMOVE | NOACTIVATE
        try { SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, flags); }
        finally { SetWindowPos(h, new IntPtr(-2), 0, 0, 0, 0, flags); }
    }
}
'@
$shell = New-Object -ComObject Shell.Application
function Find-FolderWindow {
    foreach ($item in $shell.Windows()) {
        try {
            if ([FolderWindow]::IsWindowVisible([IntPtr]$item.HWND) -and
                $item.Document.Folder.Self.Path -eq $folder) { return $item }
        } catch { continue } # Window closed during enumeration.
    }
}
$window = Find-FolderWindow
if (!$window) {
    Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList ('"' + $folder + '"') -WindowStyle Normal
    for ($i = 0; $i -lt 30 -and !$window; $i++) {
        Start-Sleep -Milliseconds 75
        $window = Find-FolderWindow
    }
}
if (!$window) { exit 1 }
$handle = [IntPtr]$window.HWND
if ([FolderWindow]::IsIconic($handle)) {
    [void][FolderWindow]::ShowWindowAsync($handle, 9) # SW_RESTORE
}
if ($window.Document.Folder.Self.Path -eq $folder) { [FolderWindow]::Raise($handle) }
`;

export async function showExplorer(system: string, folder: string) {
  // Pass the already verified path as data, never as PowerShell source.
  const powershell = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await execute(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', showFolder], {
    shell: false, windowsHide: true, timeout: 8000,
    env: { ...process.env, POWERTOOLS_OPEN_FOLDER: folder },
  });
}
