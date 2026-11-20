' Silent launcher: starts the NextCall app and the Cloudflare tunnel with no windows.
' Placed in the Windows Startup folder, so both run automatically at login.
Set shell = CreateObject("WScript.Shell")
shell.Run "cmd /c cd /d C:\projects\nextcall_marketing_app && npm start > app-boot.log 2>&1", 0, False
WScript.Sleep 5000
shell.Run "cmd /c cloudflared tunnel run nextcall", 0, False
