@echo off
rem Double-click to start the FieldBridge server. Extra arguments are passed through, e.g.  Start-Server.bat -Port 9000
title FieldBridge server
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0FieldBridgeServer.ps1" %*
pause
