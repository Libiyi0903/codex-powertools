@echo off
setlocal
pushd "%~dp0..\.." || exit /b 1
call npm.cmd run update
set "result=%errorlevel%"
popd
pause
exit /b %result%
