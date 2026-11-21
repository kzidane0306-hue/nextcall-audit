' Silent startup: self-healing NextCall app + self-healing Cloudflare tunnel.
' Both run hidden at every login and restart themselves if they ever die,
' so no manual step is ever needed.
Set shell = CreateObject("WScript.Shell")
shell.Run "cmd /c C:\projects\nextcall_marketing_app\run-app.bat", 0, False
shell.Run "cmd /c C:\projects\nextcall_marketing_app\run-tunnel.bat", 0, False
