@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -File "%~dp0..\start-legacy-debug-port.ps1" -Start
set "result=%errorlevel%"
if not "%result%"=="0" pause
exit /b %result%
