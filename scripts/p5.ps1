# 兼容已安装的自动跟随入口，新的脚本和文档使用 control-desktop-plugin.ps1。
[CmdletBinding()]
param(
    [string]$Action='Status',
    [string]$NotificationTag
)
& (Join-Path $PSScriptRoot 'control-desktop-plugin.ps1') @PSBoundParameters
exit $LASTEXITCODE
