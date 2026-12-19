@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -File "%~dp0scripts\p5.ps1" -Action AutoOff
set "result=%errorlevel%"
pause
exit /b %result%
