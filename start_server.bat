@echo off
chcp 65001 >nul
echo Starting Study Quest local server on http://localhost:8765/ ...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start_server.ps1"
pause
