@echo off
setlocal
powershell.exe -NoProfile -File "%~dp0..\ui\pi-workspace.ps1" %*
exit /b %ERRORLEVEL%
