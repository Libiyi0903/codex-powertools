# Read-only Windows inventory. Run in the interactive user's PowerShell session.
# Nothing here starts the app, resolves a URL, saves shortcuts or prints arguments.
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$package = Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1
if (-not $package) { throw 'OpenAI.Codex is not registered for this Windows user.' }
$manifest = [xml](Get-Content -LiteralPath (Join-Path $package.InstallLocation 'AppxManifest.xml') -Raw -Encoding UTF8)
$app = $manifest.SelectSingleNode("//*[local-name()='Application' and @Id='App']")
if (-not $app) { throw 'The installed manifest has no App entry. Verify the new app identity.' }
$appId = $package.PackageFamilyName + '!' + $app.Id
$exe = [IO.Path]::GetFullPath((Join-Path $package.InstallLocation $app.Executable))
$warnings = [Collections.Generic.List[string]]::new()
$shortcuts = [Collections.Generic.List[object]]::new()

# Read only existing local shell links in standard entry locations. Check targets
# as well as app IDs. A renamed link or another app named ChatGPT must not confuse us.
$roots = [ordered]@{
    Desktop       = [Environment]::GetFolderPath('DesktopDirectory')
    CommonDesktop = [Environment]::GetFolderPath('CommonDesktopDirectory')
    Taskbar       = Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'
    StartMenu     = [Environment]::GetFolderPath('Programs')
    CommonStart   = [Environment]::GetFolderPath('CommonPrograms')
}
$shell = New-Object -ComObject WScript.Shell
$scanned = @()
foreach ($area in $roots.Keys) {
    $folder = $roots[$area]
    if (-not $folder -or -not (Test-Path -LiteralPath $folder)) { continue }
    try {
        $links = Get-ChildItem -LiteralPath $folder -Filter '*.lnk' -File -Force -Recurse:($area -in 'StartMenu','CommonStart')
        foreach ($file in $links) {
            if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
            try {
                # Filter by strings inside the file before asking the shell about
                # a link. Never invoke its destination, even for a package alias.
                $bytes = [IO.File]::ReadAllBytes($file.FullName)
                $targets = @([Text.Encoding]::ASCII.GetString($bytes))
                foreach ($offset in 0,1) {
                    if ($bytes.Length -gt $offset) {
                        $targets += [Text.Encoding]::Unicode.GetString($bytes,$offset,$bytes.Length - $offset)
                    }
                }
                if (-not ($targets -match 'OpenAI\.Codex_') -and $file.BaseName -notmatch 'Codex|ChatGPT') { continue }
                $link = $shell.CreateShortcut($file.FullName)
                $direct = $link.TargetPath -eq $exe
                $referencesId = [bool]($targets -like "*$appId*") -or $link.Arguments -like "*$appId*" -or $link.TargetPath -like "*$appId*"
                if (-not $direct -and -not $referencesId) { continue }
                $shortcuts.Add([pscustomobject]@{
                    Area = $area
                    Path = $file.FullName
                    DirectCurrentExecutable = $direct
                    HasArguments = [bool]$link.Arguments
                    DebugPortArgument = $link.Arguments -match '(?:^|\s)--remote-debugging-port(?:\s|=|$)'
                    # Candidate only. Write access and option support are not tested.
                    ArgumentCandidate = $direct -and -not $file.IsReadOnly -and -not $link.Arguments
                })
            } catch { $warnings.Add("Link in $area could not be inspected") }
        }
        $scanned += $area
    } catch { $warnings.Add("Could not enumerate $area") }
}

$startListed = $null
try {
    $startListed = [bool](Get-StartApps | Where-Object AppID -EQ $appId)
} catch { $warnings.Add('Start registrations unavailable') }

# Explorer's binary cache is only supporting evidence, not a launch test.
$taskbandMatch = $null
try {
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Taskband'
    $bytes = Get-ItemPropertyValue -LiteralPath $key -Name Favorites
    $taskbandMatch = $false
    foreach ($offset in 0,1) {
        if ($bytes.Length -le $offset) { continue }
        $names = [Text.Encoding]::Unicode.GetString($bytes,$offset,$bytes.Length - $offset)
        if ($names.Contains($appId)) { $taskbandMatch = $true; break }
    }
} catch { $warnings.Add('Taskbar cache unavailable') }

$trayRecord = $null
try {
    $suffix = $exe.Substring($exe.IndexOf($package.PackageFullName))
    $trayRecord = [bool](Get-ChildItem -LiteralPath 'HKCU:\Control Panel\NotifyIconSettings' |
        Where-Object { $_.GetValue('ExecutablePath') -like "*\$suffix" } | Select-Object -First 1)
} catch { $warnings.Add('Tray history unavailable') }

$task = $app.SelectSingleNode(".//*[local-name()='StartupTask']")
$taskState = $null
if ($task) {
    $path = 'HKCU:\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\SystemAppData'
    try {
        $taskState = Get-ItemPropertyValue -LiteralPath "$path\$($package.PackageFamilyName)\$($task.TaskId)" -Name State
    } catch { $warnings.Add('User login task state unknown') }
}

[pscustomobject]@{
    ApplicationId = $appId
    DisplayName = $app.SelectSingleNode(".//*[local-name()='VisualElements']").DisplayName
    Executable = $exe
    ListedInStart = $startListed
    TaskbarCacheHasAppId = $taskbandMatch
    HasTrayHistoryForThisVersion = $trayRecord
    StartupTask = $task.TaskId
    StartupTaskManifestDefault = $task.Enabled
    StartupTaskState = $taskState
    Protocols = @($app.SelectNodes(".//*[local-name()='Protocol']") | ForEach-Object { $_.Name })
    ExecutionAliases = @($app.SelectNodes(".//*[local-name()='ExecutionAlias']") | ForEach-Object { $_.Alias })
    Scanned = $scanned
    Shortcuts = $shortcuts.ToArray()
    Warnings = $warnings.ToArray()
} | ConvertTo-Json -Depth 4
