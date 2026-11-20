@echo off
title NextCall local launcher
cd /d C:\projects\nextcall_marketing_app
echo Starting the NextCall app and the Cloudflare tunnel...
start "NextCall app" cmd /k "npm start"
timeout /t 5 /nobreak >nul
start "NextCall tunnel" cmd /k "cloudflared tunnel run nextcall"
echo.
echo App:    http://localhost:3000
echo Public: https://app.getnextcall.com
pause
