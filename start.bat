@echo off
echo Starting rw2 Report Viewer...
start http://localhost:3000
node "%~dp0server.js"
pause
