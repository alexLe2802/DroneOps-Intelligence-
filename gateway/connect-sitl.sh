#!/usr/bin/env bash
set -euo pipefail

# One-command DroneOps gateway launcher for Mission Planner / ArduCopter SITL.
# Defaults:
#   server_url = https://api.droneops.click
#   device     = udpin:127.0.0.1:14551  (UDP port 14551, avoids real-drone QGC port 14550)
#   flight-control = enabled (--enable-flight-control)
#
# Usage:
#   bash gateway/connect-sitl.sh
#   bash gateway/connect-sitl.sh --new-pairing
#   bash gateway/connect-sitl.sh [server_url] [device] [extra gateway.py flags...]

SERVER="https://api.droneops.click"
DEVICE="udpin:127.0.0.1:14551"

if [[ $# -gt 0 && "${1}" != -* ]]; then
  SERVER="${1}"
  shift
fi
if [[ $# -gt 0 && "${1}" != -* ]]; then
  DEVICE="${1}"
  shift
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SESSION_FILE="${SCRIPT_DIR}/.sessions/sitl.private.json"
PYTHON_BIN="${DRONEOPS_GATEWAY_PYTHON:-}"

if [[ -z "${PYTHON_BIN}" ]]; then
  if [[ ! -x "${SCRIPT_DIR}/.venv/bin/python" ]]; then
    python3 -m venv "${SCRIPT_DIR}/.venv"
    "${SCRIPT_DIR}/.venv/bin/python" -m pip install --disable-pip-version-check -r "${SCRIPT_DIR}/requirements.txt"
  fi
  PYTHON_BIN="${SCRIPT_DIR}/.venv/bin/python"
fi

echo "DroneOps SITL Gateway (Production · UDP · flight-control enabled)"
echo "  Server : ${SERVER}"
echo "  Device : ${DEVICE}"
echo "  Session: ${SESSION_FILE}"
echo

exec "${PYTHON_BIN}" "${SCRIPT_DIR}/gateway.py" \
  --server "${SERVER}" \
  --device "${DEVICE}" \
  --system-id 1 \
  --session-file "${SESSION_FILE}" \
  --remember-device \
  --enable-flight-control \
  --allow-sitl-firmware \
  "$@"
