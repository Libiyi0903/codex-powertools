@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -File "%~dp0scripts\powertools.ps1" -Start
set "result=%errorlevel%"
if not "%result%"=="0" pause
exit /b %result%
