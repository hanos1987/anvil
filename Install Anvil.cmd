@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "gitOption="
if /i "%~1"=="-FetchGit" set "gitOption=-FetchGit"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install.ps1" %gitOption%
set "result=%errorlevel%"
if not defined CI pause
exit /b %result%
