@echo off
setlocal
if /i "%~1"=="--preflight" goto preflight
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -File "%~dp0one-time.ps1"
set "result=%errorlevel%"
pause
exit /b %result%
:preflight
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -File "%~dp0one-time.ps1" -PreflightOnly
exit /b %errorlevel%
