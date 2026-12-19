# Strata WebUI watchdog
# - Starts llm-webui (server.mjs, ports 18000/18443) once the Strata engine
#   (port 18500) reports /health with loaded=true (model loaded).
# - Relaunches the webui if it crashes while the engine is up.
# - Stops the webui when the engine has been offline for > $offlineGraceSec
#   (e.g. the user quit the Strata app), so phones don't see a dead page.
# Launched silently at logon by "Startup\StrataWebUI-Watchdog.vbs".

$ErrorActionPreference = 'SilentlyContinue'

# Single instance: the logon vbs and the scheduled-task safety net may both
# launch this script; the second caller exits immediately.
$mutex = New-Object System.Threading.Mutex($false, 'Global\StrataWebUI-Watchdog')
if (-not $mutex.WaitOne(0)) { exit 0 }

$dir            = 'C:\Users\alumn\Documents\Strata\Workspace\llm-webui'
$node           = 'F:\Strata\node\node.exe'
$enginePort     = 18500   # Strata engine (model server)
$webPort        = 18000   # llm-webui HTTP port
$checkSec       = 8       # poll interval (seconds)
$offlineGraceSec = 120    # engine offline this long -> stop the webui

function Test-EngineReady {
  try {
    $r = Invoke-WebRequest "http://127.0.0.1:$enginePort/health" -UseBasicParsing -TimeoutSec 3
    if ($r.StatusCode -ne 200) { return $false }
    $j = $r.Content | ConvertFrom-Json
    return [bool]$j.loaded   # require the model to be loaded, not just the process up
  } catch { return $false }
}

function Test-WebUp {
  return [bool](Get-NetTCPConnection -State Listen -LocalPort $webPort -ErrorAction SilentlyContinue)
}

function Stop-Web {
  # Only kill node processes whose command line ends with "server.mjs"
  # (avoids matching unrelated node processes that merely mention the name).
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match 'server\.mjs\s*$' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

$offlineSince = $null

while ($true) {
  # try/catch: an uncaught exception (e.g. a cmdlet throwing after sleep/resume)
  # used to kill the loop silently, leaving the process alive but doing nothing.
  try {
  if (Test-EngineReady) {
    $offlineSince = $null
    if (-not (Test-WebUp)) {
      Start-Process -FilePath $node -ArgumentList 'server.mjs' -WorkingDirectory $dir -WindowStyle Hidden -RedirectStandardOutput "$dir\server-out.log" -RedirectStandardError "$dir\server-err.log"
      Start-Sleep 6   # let it bind its ports before the next check
    }
  } elseif (Test-WebUp) {
    # engine down but webui still up: count how long, stop it after the grace period
    if (-not $offlineSince) {
      $offlineSince = Get-Date
    } elseif ((New-TimeSpan -Start $offlineSince).TotalSeconds -ge $offlineGraceSec) {
      Stop-Web
      $offlineSince = $null
    }
  } else {
    $offlineSince = $null
  }
  } catch { }
  Start-Sleep $checkSec
}