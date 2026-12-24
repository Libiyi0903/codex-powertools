@echo off
setlocal
node.exe "%~dp0scripts\codex-pt.ts" %*
exit /b %errorlevel%
