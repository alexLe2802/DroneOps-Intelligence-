"""One isolated simulation. No hardware, credentials, mission or production gateway."""
import subprocess
from pathlib import Path

from pymavlink import mavutil

marker = Path("/tmp/heartbeat")
marker.unlink(missing_ok=True)
link = mavutil.mavlink_connection("udpin:127.0.0.1:14550")
with subprocess.Popen([
    "arducopter", "--model", "+", "--speedup", "1",
    "--serial0=tcp:5760:nowait", "--serial1=udpclient:127.0.0.1:14550",
]) as simulator:
    try:
        while simulator.poll() is None:
            if not link.wait_heartbeat(timeout=20):
                raise RuntimeError("No SITL heartbeat")
            marker.touch()
        raise SystemExit(simulator.returncode or 1)
    finally:
        marker.unlink(missing_ok=True)
        if simulator.poll() is None:
            simulator.terminate()
