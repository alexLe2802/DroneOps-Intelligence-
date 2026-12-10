@echo off
setlocal
REM One-command DroneOps gateway launcher for Mission Planner / ArduCopter SITL (Windows).
REM Defaults:
REM   server_url = https://api.droneops.click
REM   device     = udpin:127.0.0.1:14551  (UDP port 14551, avoids real-drone QGC port 14550)
REM   flight-control = enabled (--enable-flight-control)
REM
REM Usage:
REM   gateway\connect-sitl.cmd
REM   gateway\connect-sitl.cmd --new-pairing
REM   gateway\connect-sitl.cmd [server_url] [device] [extra gateway.py flags...]

set "SCRIPT_DIR=%~dp0"
set "SERVER=https://api.droneops.click"
set "DEVICE=udpin:127.0.0.1:14551"
set "EXTRA="

if "%~1"=="" goto :args_done
set "ARG=%~1"
if not "%ARG:~0,1%"=="-" (
  set "SERVER=%~1"
  shift /1
)

if "%~1"=="" goto :args_done
set "ARG=%~1"
if not "%ARG:~0,1%"=="-" (
  set "DEVICE=%~1"
  shift /1
)

:collect_extra
if "%~1"=="" goto :args_done
set "EXTRA=%EXTRA% %1"
shift /1
goto :collect_extra

:args_done
set "SESSION_FILE=%SCRIPT_DIR%.sessions\sitl.private.json"

if not exist "%SCRIPT_DIR%.venv\Scripts\python.exe" (
  py -3 -m venv "%SCRIPT_DIR%.venv" 2>nul
  if errorlevel 1 python -m venv "%SCRIPT_DIR%.venv"
  if not exist "%SCRIPT_DIR%.venv\Scripts\python.exe" (
    echo Install Python 3.9 or later, then run this command again.
    pause
    exit /b 1
  )
  "%SCRIPT_DIR%.venv\Scripts\python.exe" -m pip install --disable-pip-version-check -r "%SCRIPT_DIR%requirements.txt"
  if errorlevel 1 (
    pause
    exit /b 1
  )
)

echo DroneOps SITL Gateway (Production · UDP · flight-control enabled)
echo   Server : %SERVER%
echo   Device : %DEVICE%
echo   Session: %SESSION_FILE%
echo.

"%SCRIPT_DIR%.venv\Scripts\python.exe" "%SCRIPT_DIR%gateway.py" ^
  --server "%SERVER%" ^
  --device "%DEVICE%" ^
  --system-id 1 ^
  --session-file "%SESSION_FILE%" ^
  --remember-device ^
  --enable-flight-control ^
  --allow-sitl-firmware %EXTRA%
pause
