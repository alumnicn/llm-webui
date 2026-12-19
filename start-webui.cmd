@echo off
rem Strata Chat web UI launcher (double-click me).
cd /d "%~dp0"
netstat -ano | findstr /r ":18000 .*LISTENING" >nul 2>&1
if %errorlevel%==0 (
  echo [Strata Chat] already running on port 18000.
) else (
  start "Strata Chat" /min "F:\Strata\node\node.exe" server.mjs
  echo [Strata Chat] starting... give it a couple of seconds.
)
echo.
echo   Desktop:  http://127.0.0.1:18000/
echo   Phone:    http://192.168.31.135:18000/   (same Wi-Fi; IP may change)
echo.
timeout /t 5 >nul