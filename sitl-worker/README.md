# DroneOps Headless ArduPilot SITL Worker (Oracle A1.Flex ARM64)

Dockerized headless ArduCopter SITL worker for running dual-weather mission simulations on Oracle Cloud `VM.Standard.A1.Flex` (4 OCPU / 24 GB RAM) without impacting production backend performance.

## Resource Isolation
- **CPU:** Pinned to `cpuset: "2-3"` (2 dedicated OCPUs for up to 2 parallel weather scenarios), keeping cores `0-1` 100% reserved for `DroneOps.API` and live telemetry WebSockets.
- **RAM:** Capped at `3 GB` (`mem_limit: 3g`).
- **Network:** Bound strictly to `127.0.0.1:8787` (never exposed publicly).

## Deploy on A1.Flex
```bash
cd sitl-worker
docker compose -f docker-compose.sitl.yml up -d --build
```

Then configure `DroneOps.API` environment variables:
```env
MissionSimulation__Mode=Auto
MissionSimulation__SitlWorkerUrl=http://127.0.0.1:8787/simulate
MissionSimulation__DefaultSpeedup=5
MissionSimulation__MaxConcurrency=2
```

When `MissionSimulation__Mode=Auto`, if the SITL container is stopped or restarting, `DroneOps.API` falls back gracefully to its built-in deterministic multi-rotor kinematic physics engine and explicitly reports `"Kinematic Physics Model"` in the UI.
