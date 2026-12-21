@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -File "%~dp0..\control-desktop-plugin.ps1" -Action Resume
set "result=%errorlevel%"
if not "%result%"=="0" pause
exit /b %result%
