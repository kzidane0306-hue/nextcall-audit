@echo off
rem Self-healing app loop: if the Next.js server exits for any reason
rem (crash, out of memory, killed), it restarts itself in 20 seconds.
cd /d C:\projects\nextcall_marketing_app
:loop
echo [%date% %time%] npm start starting... >> app-boot.log
call npm start >> app-boot.log 2>&1
echo [%date% %time%] npm start exited (code %ERRORLEVEL%), restarting in 20s >> app-boot.log
timeout /t 20 /nobreak >nul
goto loop
