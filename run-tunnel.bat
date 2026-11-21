@echo off
rem Self-healing tunnel loop: if cloudflared exits for any reason
rem (network not ready after login, crash, sleep), it restarts in 15s.
cd /d C:\projects\nextcall_marketing_app
:loop
echo [%date% %time%] cloudflared starting... >> tunnel-boot.log
cloudflared tunnel run nextcall >> tunnel-boot.log 2>&1
echo [%date% %time%] cloudflared exited (code %ERRORLEVEL%), retrying in 15s >> tunnel-boot.log
timeout /t 15 /nobreak >nul
goto loop
