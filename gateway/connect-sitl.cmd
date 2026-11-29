@echo off
setlocal
REM Quick telemetry-only gateway launcher for Mission Planner SITL (Windows)
REM Usage:
REM   connect-sitl.cmd [server_url] [device] [--new-pairing]
REM Defaults:
REM   server_url = https://api.droneops.click  (or pass http://localhost:5159 for local backend)
REM   device     = tcp:127.0.0.1:5762          (or pass udpin:127.0.0.1:14551 — tránh cổng 14550 của drone thật)

set "SERVER=%~1"
if "%SERVER%"=="" set "SERVER=https://api.droneops.click"

set "DEVICE=%~2"
if "%DEVICE%"=="" set "DEVICE=tcp:127.0.0.1:5762"

set "EXTRA=%~3 %~4 %~5"
set "SCRIPT_DIR=%~dp0"
set "SESSION_FILE=%SCRIPT_DIR%.sessions\sitl.private.json"

echo DroneOps SITL Gateway (flight-control enabled)
echo   Server : %SERVER%
echo   Device : %DEVICE%
echo   Session: %SESSION_FILE%
echo.

where py >nul 2>nul
if %errorlevel%==0 (
  py -3 "%SCRIPT_DIR%gateway.py" --server "%SERVER%" --device "%DEVICE%" --system-id 1 --session-file "%SESSION_FILE%" --remember-device --enable-flight-control %EXTRA%
) else (
  python "%SCRIPT_DIR%gateway.py" --server "%SERVER%" --device "%DEVICE%" --system-id 1 --session-file "%SESSION_FILE%" --remember-device --enable-flight-control %EXTRA%
)
pause
