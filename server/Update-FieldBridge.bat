@echo off
rem Double-click to update FieldBridge from GitHub. Your settings live in Chrome and are not touched.
title FieldBridge update
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Update-FieldBridge.ps1"
pause
