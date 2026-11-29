#!/usr/bin/env bash
set -euo pipefail

# Quick telemetry-only gateway launcher for Mission Planner / ArduCopter SITL.
# Usage:
#   bash gateway/connect-sitl.sh [server_url] [device] [--new-pairing]
# Defaults:
#   server_url = https://api.droneops.click (or pass http://localhost:5159)
#   device     = tcp:127.0.0.1:5762         (or pass udpin:127.0.0.1:14551 — tránh cổng 14550 của drone thật)

SERVER="${1:-https://api.droneops.click}"
DEVICE="${2:-tcp:127.0.0.1:5762}"
shift $(( $# >= 2 ? 2 : $# )) || true

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SESSION_FILE="${SCRIPT_DIR}/.sessions/sitl.private.json"
PYTHON_BIN="${DRONEOPS_GATEWAY_PYTHON:-}"

if [[ -z "${PYTHON_BIN}" ]]; then
  if [[ -x "${SCRIPT_DIR}/.venv/bin/python" ]]; then
    PYTHON_BIN="${SCRIPT_DIR}/.venv/bin/python"
  else
    PYTHON_BIN="python3"
  fi
fi

echo "DroneOps SITL Gateway (flight-control enabled)"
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
  "$@"
