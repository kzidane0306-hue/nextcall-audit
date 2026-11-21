# Nightly fresh restart: kill the Next.js server listening on port 3000;
# the run-app.bat loop detects the exit and restarts it with fresh memory
# about 20 seconds later. Scheduled daily at 04:00 by Task Scheduler.
$conn = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($conn) {
  taskkill /T /F /PID $conn.OwningProcess | Out-Null
  Write-Output ("Killed app process " + $conn.OwningProcess + " - run-app.bat will restart it fresh.")
} else {
  Write-Output "App not running - nothing to do."
}
