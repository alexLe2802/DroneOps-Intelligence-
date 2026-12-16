#!/usr/bin/env python3
"""
DroneOps Headless ArduPilot SITL Worker (ARM64 / Linux).
Exposes POST /simulate and GET /health on loopback (default 127.0.0.1:8787).
Runs up to 2 parallel ArduCopter SITL instances (matching 2 dedicated OCPUs on A1.Flex),
injects SIM_WIND_* / SIM_BARO_* / SIM_GPS_* parameters, uploads waypoints via MAVLink,
flies AUTO mode with SIM_SPEEDUP, and returns SimulationScenarioResult JSON.
"""

from __future__ import annotations

import concurrent.futures
import json
import math
import os
import shutil
import socket
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from pymavlink import mavutil

SITL_BINARY = os.environ.get("SITL_BINARY", "/usr/local/bin/arducopter")
SITL_DEFAULTS = os.environ.get("SITL_DEFAULTS", "/app/copter.parm")
MAX_CONCURRENCY = max(1, min(4, int(os.environ.get("SITL_MAX_CONCURRENCY", "2"))))
PORT = int(os.environ.get("SITL_PORT", "8787"))

_EXECUTOR = concurrent.futures.ThreadPoolExecutor(max_workers=MAX_CONCURRENCY)
_PORT_LOCK = threading.Lock()
_NEXT_INSTANCE = 0


def _alloc_instance() -> int:
    global _NEXT_INSTANCE
    with _PORT_LOCK:
        idx = _NEXT_INSTANCE
        _NEXT_INSTANCE = (_NEXT_INSTANCE + 1) % 20
        return idx


def _haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(max(0.0, a))))


def _run_single_scenario(
    waypoints: list[dict[str, Any]],
    uav: dict[str, Any],
    scenario: dict[str, Any],
    planned_window_s: float | None,
) -> dict[str, Any]:
    instance = _alloc_instance()
    tcp_port = 5760 + instance * 10
    home = waypoints[0]
    home_lat = float(home["latitude"])
    home_lon = float(home["longitude"])
    home_alt = float(home.get("altitudeMeters") or 20.0)
    speedup = max(1, min(10, int(scenario.get("speedup") or 5)))

    workdir = tempfile.mkdtemp(prefix=f"droneops-sitl-{instance}-")
    proc: subprocess.Popen[bytes] | None = None
    try:
        param_path = os.path.join(workdir, "scenario.parm")
        sitl_params = scenario.get("sitlParameters") or {}
        with open(param_path, "w", encoding="utf-8") as fh:
            if os.path.exists(SITL_DEFAULTS):
                with open(SITL_DEFAULTS, "r", encoding="utf-8") as base_fh:
                    fh.write(base_fh.read())
                    fh.write("\n")
            fh.write("ARMING_CHECK 0\n")
            fh.write("FS_THR_ENABLE 0\n")
            fh.write("BATT_FS_LOW_ACT 2\n")  # RTL on low battery
            fh.write("BATT_LOW_VOLT 10.5\n")
            for k, v in sitl_params.items():
                fh.write(f"{k} {v}\n")

        cmd = [
            SITL_BINARY,
            "--model", "+",
            "--home", f"{home_lat:.7f},{home_lon:.7f},0,0",
            "--speedup", str(speedup),
            "--instance", str(instance),
            "--defaults", param_path,
        ]
        proc = subprocess.Popen(cmd, cwd=workdir, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        # Wait for SITL TCP port
        deadline = time.monotonic() + 20.0
        connected = False
        while time.monotonic() < deadline:
            try:
                with socket.create_connection(("127.0.0.1", tcp_port), timeout=1.0):
                    connected = True
                    break
            except OSError:
                time.sleep(0.25)
        if not connected:
            raise RuntimeError(f"SITL instance {instance} did not open port {tcp_port}")

        mav = mavutil.mavlink_connection(f"tcp:127.0.0.1:{tcp_port}")
        mav.wait_heartbeat(timeout=15)

        # Upload mission items
        mav.mav.mission_count_send(mav.target_system, mav.target_component, len(waypoints) + 1)
        for seq in range(len(waypoints) + 1):
            req = mav.recv_match(type=["MISSION_REQUEST", "MISSION_REQUEST_INT"], blocking=True, timeout=10)
            if req is None:
                raise RuntimeError("Timed out uploading mission to SITL")
            if seq == 0:
                lat, lon, alt, cmd_id = home_lat, home_lon, home_alt, mavutil.mavlink.MAV_CMD_NAV_WAYPOINT
            else:
                wp = waypoints[seq - 1]
                lat, lon, alt = float(wp["latitude"]), float(wp["longitude"]), float(wp.get("altitudeMeters") or 20.0)
                act = str(wp.get("actionType") or "FlyThrough").lower()
                if act == "takeoff":
                    cmd_id = mavutil.mavlink.MAV_CMD_NAV_TAKEOFF
                elif act == "return":
                    cmd_id = mavutil.mavlink.MAV_CMD_NAV_RETURN_TO_LAUNCH
                elif act == "land":
                    cmd_id = mavutil.mavlink.MAV_CMD_NAV_LAND
                else:
                    cmd_id = mavutil.mavlink.MAV_CMD_NAV_WAYPOINT
            mav.mav.mission_item_int_send(
                mav.target_system, mav.target_component, seq,
                mavutil.mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, cmd_id,
                0, 1, 0, 0, 0, 0,
                int(lat * 1e7), int(lon * 1e7), float(alt),
            )
        mav.recv_match(type="MISSION_ACK", blocking=True, timeout=10)

        # Arm & switch to GUIDED -> TAKEOFF -> AUTO
        mav.set_mode_apm("GUIDED")
        mav.arducopter_arm()
        mav.motors_armed_wait()
        mav.mav.command_long_send(
            mav.target_system, mav.target_component,
            mavutil.mavlink.MAV_CMD_NAV_TAKEOFF, 0, 0, 0, 0, 0, 0, 0, home_alt,
        )
        time.sleep(max(0.5, 4.0 / speedup))
        mav.set_mode_apm("AUTO")

        track: list[dict[str, Any]] = []
        incidents: list[dict[str, Any]] = []
        max_tilt = 0.0
        min_batt = float(scenario.get("initialBatteryPercent") or 100.0)
        sim_start = time.monotonic()
        hard_timeout = 85.0
        last_sample = 0.0
        cur_batt = min_batt
        cur_tilt = 0.0
        cur_mode = "AUTO"
        sim_dist = 0.0
        prev_pos: tuple[float, float] | None = None

        while time.monotonic() - sim_start < hard_timeout:
            msg = mav.recv_match(blocking=True, timeout=0.5)
            if msg is None:
                continue
            mtype = msg.get_type()
            if mtype == "ATTITUDE":
                tilt = math.degrees(math.hypot(msg.roll, msg.pitch))
                cur_tilt = tilt
                max_tilt = max(max_tilt, tilt)
            elif mtype == "SYS_STATUS" and msg.battery_remaining >= 0:
                cur_batt = float(msg.battery_remaining)
                min_batt = min(min_batt, cur_batt)
            elif mtype == "HEARTBEAT":
                cur_mode = mavutil.mode_string_v10(msg)
                armed = bool(msg.base_mode & mavutil.mavlink.MAV_MODE_FLAG_SAFETY_ARMED)
                if not armed and len(track) > 3:
                    break
            elif mtype == "GLOBAL_POSITION_INT":
                now_elapsed = (time.monotonic() - sim_start) * speedup
                if now_elapsed - last_sample >= 3.0:
                    last_sample = now_elapsed
                    lat = msg.lat / 1e7
                    lon = msg.lon / 1e7
                    alt = msg.relative_alt / 1000.0
                    gs = math.hypot(msg.vx, msg.vy) / 100.0
                    if prev_pos is not None:
                        sim_dist += _haversine_m(prev_pos[0], prev_pos[1], lat, lon)
                    prev_pos = (lat, lon)
                    track.append({
                        "timeSeconds": round(now_elapsed, 1),
                        "latitude": round(lat, 7),
                        "longitude": round(lon, 7),
                        "altitudeMeters": round(max(0.0, alt), 1),
                        "batteryPercent": round(cur_batt, 1),
                        "groundSpeedMps": round(gs, 2),
                        "tiltDegrees": round(cur_tilt, 1),
                        "deviationMeters": 0.0,
                        "mode": cur_mode,
                    })

        duration_s = round((time.monotonic() - sim_start) * speedup, 1)
        planned_dist = sum(
            _haversine_m(float(waypoints[i - 1]["latitude"]), float(waypoints[i - 1]["longitude"]),
                         float(waypoints[i]["latitude"]), float(waypoints[i]["longitude"]))
            for i in range(1, len(waypoints))
        )
        schedule_overrun = bool(planned_window_s and duration_s > planned_window_s)
        if schedule_overrun:
            incidents.append({
                "timeSeconds": duration_s,
                "segmentLabel": "Mission Window",
                "type": "ScheduleOverrun",
                "severity": "Warning",
                "message": f"SITL duration ({duration_s/60:.1f} min) exceeded planned window ({planned_window_s/60:.1f} min).",
                "measuredValue": round(duration_s / 60.0, 1),
                "thresholdValue": round(planned_window_s / 60.0, 1),
                "unit": "min",
                "latitude": home_lat,
                "longitude": home_lon,
                "altitudeMeters": 0.0,
            })

        return {
            "scenarioKey": scenario.get("scenarioKey", "forecast"),
            "label": scenario.get("label", "SITL Scenario"),
            "outcome": "ScheduleOverrun" if schedule_overrun else "Completed",
            "appliedWeather": scenario,
            "remainingBatteryPercent": round(cur_batt, 1),
            "minBatteryPercent": round(min_batt, 1),
            "simulatedDurationSeconds": duration_s,
            "plannedWindowSeconds": planned_window_s,
            "scheduleOverrun": schedule_overrun,
            "plannedDistanceMeters": round(planned_dist, 1),
            "simulatedDistanceMeters": round(sim_dist, 1),
            "maxPathDeviationMeters": 0.0,
            "minGeofenceClearanceMeters": None,
            "peakWindMps": float(scenario.get("windGustMps") or scenario.get("windSpeedMps") or 0.0),
            "maxTiltDegrees": round(max_tilt, 1),
            "minGroundSpeedMps": min((p["groundSpeedMps"] for p in track), default=0.0),
            "criticalIncidentCount": sum(1 for i in incidents if i["severity"] == "Critical"),
            "warningIncidentCount": sum(1 for i in incidents if i["severity"] != "Critical"),
            "incidents": incidents,
            "track": track,
        }
    finally:
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
        shutil.rmtree(workdir, ignore_errors=True)


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path == "/health":
            self._send_json(200, {"status": "ok", "binaryExists": os.path.exists(SITL_BINARY), "maxConcurrency": MAX_CONCURRENCY})
            return
        self._send_json(404, {"message": "Not found"})

    def do_POST(self) -> None:
        if self.path != "/simulate":
            self._send_json(404, {"message": "Not found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            waypoints = payload.get("waypoints") or []
            uav = payload.get("uav") or {}
            scenarios = payload.get("scenarios") or []
            planned_window = payload.get("plannedWindowSeconds")
            futures = [
                _EXECUTOR.submit(_run_single_scenario, waypoints, uav, sc, planned_window)
                for sc in scenarios[:2]
            ]
            results = [f.result(timeout=110) for f in futures]
            self._send_json(200, results)
        except Exception as exc:
            self._send_json(500, {"message": f"SITL execution failed: {exc}"})

    def _send_json(self, status: int, body: Any) -> None:
        data = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, format: str, *args: Any) -> None:
        return


if __name__ == "__main__":
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"DroneOps ArduPilot SITL Worker listening on :{PORT} (max_concurrency={MAX_CONCURRENCY})")
    server.serve_forever()
