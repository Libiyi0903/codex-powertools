# Read-only. Run with the packaged ChatGPT pinned and one visible window.
[CmdletBinding()]
param([switch]$Snapshot,[int]$ExpectedNative=-1,[int]$ExpectedLegacy=-1)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
if (!('PowertoolsTaskbarProbe' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PowertoolsTaskbarProbe {
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    public static extern IntPtr FindWindow(string name,string title);
}
'@
}
$package=Get-AppxPackage -Name OpenAI.Codex
if ($package.PackageFamilyName -ne 'OpenAI.Codex_2p2nqsd0c76g0') {throw 'Unexpected package'}
$native=$package.PackageFamilyName+'!App'
$path=Join-Path $package.InstallLocation 'app\ChatGPT.exe'
$windows=@(Get-Process -Name ChatGPT -ErrorAction SilentlyContinue | Where-Object {
    $_.SessionId -eq [Diagnostics.Process]::GetCurrentProcess().SessionId -and
    $_.Path -eq $path -and $_.MainWindowHandle -ne 0
})
$bar=[Windows.Automation.AutomationElement]::FromHandle([PowertoolsTaskbarProbe]::FindWindow('Shell_TrayWnd',$null))
$condition=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ClassNameProperty,'Taskbar.TaskListButtonAutomationPeer')
for ($i=0;$i -lt 24;$i++) {
    $buttons=$bar.FindAll([Windows.Automation.TreeScope]::Descendants,$condition)
    $counts=@{native=0;legacy=0}
    $matched=@(foreach ($button in $buttons) {
        $id=$button.Current.AutomationId -replace '^Appid:\s*',''
        if ($id -notin $native,'com.openai.codex') { continue }
        $group=if ($id -eq $native) {'native'} else {'legacy'}
        if ($button.Current.Name -match '(\d+)\s*(?:个(?:正在)?运行窗口|running windows?|open windows?)') {
            $counts[$group]+=[int]$Matches[1]
        }
        $id
    })
    $ok=$windows.Count -eq 1 -and $matched.Count -eq 1 -and $matched[0] -eq $native -and $counts.native -eq 1
    if ($Snapshot) { $ok=$true; break }
    if ($ExpectedNative -lt 0) { break }
    $ok=$counts.native -eq $ExpectedNative -and $counts.legacy -eq $ExpectedLegacy
    if ($ok) { break }
    Start-Sleep -Milliseconds 200
}
[pscustomobject]@{visibleClients=$windows.Count;taskbarIds=$matched;native=$counts.native;legacy=$counts.legacy;passed=$ok} | ConvertTo-Json -Compress
if (!$ok) {exit 1}
