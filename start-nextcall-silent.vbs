' Silent startup: NextCall app + self-healing Cloudflare tunnel loop.
' Both run hidden, automatically at every login. The tunnel loop restarts
' itself every 15s if cloudflared dies, so no manual step is ever needed.
Set shell = CreateObject("WScript.Shell")
shell.Run "cmd /c cd /d C:\projects\nextcall_marketing_app && npm start > app-boot.log 2>&1", 0, False
shell.Run "cmd /c C:\projects\nextcall_marketing_app\run-tunnel.bat", 0, False
