# strata-restart.ps1 -- clean restart of the Strata desktop stack.
# Kills desktop + host + engine processes (webui server.mjs and ollama untouched),
# then relaunches the desktop. Use when the UI is stuck on "connecting to engine".
$procs = Get-CimInstance Win32_Process | Where-Object {
  $_.CommandLine -and ($_.CommandLine -match 'strata-desktop\.exe' -or
    $_.CommandLine -match 'host\\server\\index\.mjs' -or
    $_.CommandLine -match 'serve\.server --engine strata' -or
    $_.CommandLine -match 'components\\shapes\\[^\s]*engine\\')
}
$procs | ForEach-Object { Write-Host ("killing {0} (pid {1})" -f $_.Name, $_.ProcessId); Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 3
Start-Process 'F:\Strata\strata-desktop.exe'
Write-Host 'desktop relaunched; engine model load may take 1-2 minutes.'
