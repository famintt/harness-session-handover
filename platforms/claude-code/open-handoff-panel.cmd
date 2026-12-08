@echo off
setlocal
node "%~dp0bin\claude-recover.mjs" panel --open
if errorlevel 1 pause
