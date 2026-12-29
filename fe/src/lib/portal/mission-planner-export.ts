import type { MissionWaypoint, PlannedHome } from "./types";

export type ResolvedMissionHome = {
  latitude: number;
  longitude: number;
  altitudeMslMeters: number | null;
  source: "plannedHome" | "firstWaypoint";
};

export type MissionPlannerExportInput = {
  name?: string | null;
  id?: string | null;
  altitudeReference?: string | null;
  averageSpeedMetersPerSecond?: number | null;
  waypoints: MissionWaypoint[];
};

const MAV_FRAME_GLOBAL = 0;
const MAV_FRAME_MISSION = 2;
const MAV_FRAME_GLOBAL_RELATIVE_ALT = 3;

const MAV_CMD_NAV_WAYPOINT = 16;
const MAV_CMD_NAV_RETURN_TO_LAUNCH = 20;
const MAV_CMD_NAV_LAND = 21;
const MAV_CMD_NAV_TAKEOFF = 22;
const MAV_CMD_DO_CHANGE_SPEED = 178;

function isFiniteCoordinate(lat: unknown, lon: unknown): boolean {
  return (
    typeof lat === "number" &&
    typeof lon === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

function samePoint(a: { latitude: number; longitude: number } | null, b: { latitude: number; longitude: number }): boolean {
  if (!a) return false;
  return Math.abs(a.latitude - b.latitude) < 1e-6 && Math.abs(a.longitude - b.longitude) < 1e-6;
}

function sortedWaypoints(waypoints: MissionWaypoint[]): MissionWaypoint[] {
  return [...waypoints]
    .filter(point => isFiniteCoordinate(point.latitude, point.longitude))
    .sort((a, b) => a.sequenceOrder - b.sequenceOrder);
}

function extractPlannedHome(waypoints: MissionWaypoint[]): PlannedHome | null {
  for (const point of waypoints) {
    const candidate = point.navigation?.plannedHome;
    if (candidate && isFiniteCoordinate(candidate.latitude, candidate.longitude)) {
      return candidate;
    }
  }
  return null;
}

export function resolveMissionHome(waypoints: MissionWaypoint[]): ResolvedMissionHome | null {
  const ordered = sortedWaypoints(waypoints);
  const first = ordered[0];
  if (!first) return null;
  const planned = extractPlannedHome(ordered);
  const altitudeMslMeters =
    planned &&
    samePoint(planned, first) &&
    typeof planned.altitudeMslMeters === "number" &&
    Number.isFinite(planned.altitudeMslMeters)
      ? planned.altitudeMslMeters
      : null;
  return {
    latitude: first.latitude,
    longitude: first.longitude,
    altitudeMslMeters,
    source: "firstWaypoint",
  };
}

export function formatMissionPlannerHome(home: ResolvedMissionHome | null): string {
  if (!home) return "";
  return `${home.latitude.toFixed(7)},${home.longitude.toFixed(7)}`;
}

export function formatMissionPlannerHomeCommand(home: ResolvedMissionHome | null): string {
  if (!home) return "";
  return `--home=${home.latitude.toFixed(7)},${home.longitude.toFixed(7)},0,0`;
}

function formatNumber(value: number, decimals: number): string {
  return Number.isFinite(value) ? value.toFixed(decimals) : (0).toFixed(decimals);
}

function formatRow(
  index: number,
  currentWp: 0 | 1,
  frame: number,
  command: number,
  p1: number,
  p2: number,
  p3: number,
  p4: number,
  lat: number,
  lon: number,
  alt: number,
  autocontinue: 0 | 1 = 1,
): string {
  return [
    String(index),
    String(currentWp),
    String(frame),
    String(command),
    formatNumber(p1, 6),
    formatNumber(p2, 6),
    formatNumber(p3, 6),
    formatNumber(p4, 6),
    formatNumber(lat, 7),
    formatNumber(lon, 7),
    formatNumber(alt, 2),
    String(autocontinue),
  ].join("\t");
}

/**
 * Generates an ArduPilot / Mission Planner QGC WPL 110 `.waypoints` file.
 * Uses MAV_FRAME_GLOBAL for MSL missions and MAV_FRAME_GLOBAL_RELATIVE_ALT for Relative/AGL
 * so Mission Planner SITL can run immediately without requiring a local terrain database.
 */
export function buildQgcWaypoints(input: MissionPlannerExportInput): string {
  const ordered = sortedWaypoints(input.waypoints);
  const home = resolveMissionHome(ordered);
  if (!home || ordered.length === 0) {
    throw new Error("Mission has no valid waypoints to export.");
  }

  const navFrame =
    input.altitudeReference?.toUpperCase() === "MSL"
      ? MAV_FRAME_GLOBAL
      : MAV_FRAME_GLOBAL_RELATIVE_ALT;

  const lines: string[] = ["QGC WPL 110"];
  let seq = 0;

  // Seq 0: Home location (current = 1)
  lines.push(
    formatRow(
      seq++,
      1,
      MAV_FRAME_GLOBAL,
      MAV_CMD_NAV_WAYPOINT,
      0,
      0,
      0,
      0,
      home.latitude,
      home.longitude,
      home.altitudeMslMeters ?? 0,
      1,
    ),
  );

  const defaultSpeed =
    typeof input.averageSpeedMetersPerSecond === "number" &&
    Number.isFinite(input.averageSpeedMetersPerSecond) &&
    input.averageSpeedMetersPerSecond > 0
      ? input.averageSpeedMetersPerSecond
      : null;

  let activeSpeed: number | null = null;
  let speedEmitted = false;
  let previousPoint: { latitude: number; longitude: number } | null = null;

  const emitSpeed = (speed: number) => {
    lines.push(
      formatRow(seq++, 0, MAV_FRAME_MISSION, MAV_CMD_DO_CHANGE_SPEED, 1, speed, -1, 0, 0, 0, 0, 1),
    );
    activeSpeed = speed;
    speedEmitted = true;
  };

  for (let i = 0; i < ordered.length; i += 1) {
    const wp = ordered[i];
    const alt = typeof wp.altitude === "number" && Number.isFinite(wp.altitude) ? wp.altitude : 0;
    const hold =
      typeof wp.navigation?.holdTimeSeconds === "number" &&
      Number.isFinite(wp.navigation.holdTimeSeconds) &&
      wp.navigation.holdTimeSeconds > 0
        ? wp.navigation.holdTimeSeconds
        : 0;
    const acceptRadius =
      typeof wp.navigation?.acceptanceRadiusMeters === "number" &&
      Number.isFinite(wp.navigation.acceptanceRadiusMeters) &&
      wp.navigation.acceptanceRadiusMeters > 0
        ? wp.navigation.acceptanceRadiusMeters
        : 0;
    const passRadius =
      typeof wp.navigation?.passRadiusMeters === "number" &&
      Number.isFinite(wp.navigation.passRadiusMeters)
        ? wp.navigation.passRadiusMeters
        : 0;
    const yaw =
      typeof wp.navigation?.yawDegrees === "number" && Number.isFinite(wp.navigation.yawDegrees)
        ? wp.navigation.yawDegrees
        : 0;
    const wpSpeed =
      typeof wp.navigation?.speedMetersPerSecond === "number" &&
      Number.isFinite(wp.navigation.speedMetersPerSecond) &&
      wp.navigation.speedMetersPerSecond > 0
        ? wp.navigation.speedMetersPerSecond
        : null;

    if (wp.actionType === "TakeOff") {
      lines.push(
        formatRow(
          seq++,
          0,
          navFrame,
          MAV_CMD_NAV_TAKEOFF,
          0,
          0,
          0,
          yaw,
          wp.latitude,
          wp.longitude,
          alt,
          1,
        ),
      );
      previousPoint = { latitude: wp.latitude, longitude: wp.longitude };
      if (!speedEmitted && (wpSpeed ?? defaultSpeed) !== null) {
        emitSpeed((wpSpeed ?? defaultSpeed)!);
      }
      continue;
    }

    if (!speedEmitted && (wpSpeed ?? defaultSpeed) !== null) {
      emitSpeed((wpSpeed ?? defaultSpeed)!);
    } else if (wpSpeed !== null && wpSpeed !== activeSpeed) {
      emitSpeed(wpSpeed);
    }

    if (wp.actionType === "Land") {
      lines.push(
        formatRow(
          seq++,
          0,
          navFrame,
          MAV_CMD_NAV_LAND,
          0,
          0,
          0,
          yaw,
          wp.latitude,
          wp.longitude,
          0,
          1,
        ),
      );
      previousPoint = { latitude: wp.latitude, longitude: wp.longitude };
      continue;
    }

    if (wp.actionType === "Return") {
      // Fly to the Return waypoint coordinate first if it differs from the previous waypoint,
      // then execute MAV_CMD_NAV_RETURN_TO_LAUNCH so the simulated path matches the planned route.
      if (!samePoint(previousPoint, wp)) {
        lines.push(
          formatRow(
            seq++,
            0,
            navFrame,
            MAV_CMD_NAV_WAYPOINT,
            hold,
            acceptRadius,
            passRadius,
            yaw,
            wp.latitude,
            wp.longitude,
            alt,
            1,
          ),
        );
      }
      lines.push(
        formatRow(seq++, 0, navFrame, MAV_CMD_NAV_RETURN_TO_LAUNCH, 0, 0, 0, 0, 0, 0, 0, 1),
      );
      previousPoint = { latitude: home.latitude, longitude: home.longitude };
      continue;
    }

    const effectiveHold = wp.actionType === "Hover" ? (hold > 0 ? hold : 5) : hold;
    lines.push(
      formatRow(
        seq++,
        0,
        navFrame,
        MAV_CMD_NAV_WAYPOINT,
        effectiveHold,
        acceptRadius,
        passRadius,
        yaw,
        wp.latitude,
        wp.longitude,
        alt,
        1,
      ),
    );
    previousPoint = { latitude: wp.latitude, longitude: wp.longitude };
  }

  return lines.join("\n") + "\n";
}

const MAV_AUTOPILOT_ARDUPILOTMEGA = 3;
const MAV_TYPE_QUADROTOR = 2;

const QGC_ALTITUDE_MODE_RELATIVE = 1;
const QGC_ALTITUDE_MODE_ABSOLUTE = 2;

export type QgcPlanSimpleItem = {
  AMSLAltAboveTerrain?: null;
  Altitude?: number;
  AltitudeMode?: number;
  autoContinue: boolean;
  command: number;
  doJumpId: number;
  frame: number;
  params: [
    number | null,
    number | null,
    number | null,
    number | null,
    number | null,
    number | null,
    number | null,
  ];
  type: "SimpleItem";
};

export type QgcPlanDocument = {
  fileType: "Plan";
  geoFence: {
    circles: unknown[];
    polygons: unknown[];
    version: 2;
  };
  groundStation: "QGroundControl";
  mission: {
    cruiseSpeed: number;
    firmwareType: number;
    globalPlanAltitudeMode: number;
    hoverSpeed: number;
    items: QgcPlanSimpleItem[];
    plannedHomePosition: [number, number, number];
    vehicleType: number;
    version: 2;
  };
  rallyPoints: {
    points: unknown[];
    version: 2;
  };
  version: 1;
};

/**
 * Generates a QGroundControl JSON `.plan` document (fileType: "Plan", version: 1).
 * Uses MAV_FRAME_GLOBAL (AltitudeMode 2) for MSL missions and MAV_FRAME_GLOBAL_RELATIVE_ALT
 * (AltitudeMode 1) for Relative/AGL missions.
 */
export function buildQgcPlan(input: MissionPlannerExportInput): QgcPlanDocument {
  const ordered = sortedWaypoints(input.waypoints);
  const home = resolveMissionHome(ordered);
  if (!home || ordered.length === 0) {
    throw new Error("Mission has no valid waypoints to export.");
  }

  const isMsl = input.altitudeReference?.toUpperCase() === "MSL";
  const navFrame = isMsl ? MAV_FRAME_GLOBAL : MAV_FRAME_GLOBAL_RELATIVE_ALT;
  const altitudeMode = isMsl ? QGC_ALTITUDE_MODE_ABSOLUTE : QGC_ALTITUDE_MODE_RELATIVE;

  const defaultSpeed =
    typeof input.averageSpeedMetersPerSecond === "number" &&
    Number.isFinite(input.averageSpeedMetersPerSecond) &&
    input.averageSpeedMetersPerSecond > 0
      ? input.averageSpeedMetersPerSecond
      : null;

  const items: QgcPlanSimpleItem[] = [];
  let doJumpId = 1;
  let activeSpeed: number | null = null;
  let speedEmitted = false;
  let previousPoint: { latitude: number; longitude: number } | null = null;

  const emitSpeed = (speed: number) => {
    items.push({
      autoContinue: true,
      command: MAV_CMD_DO_CHANGE_SPEED,
      doJumpId: doJumpId++,
      frame: MAV_FRAME_MISSION,
      params: [1, speed, -1, 0, 0, 0, 0],
      type: "SimpleItem",
    });
    activeSpeed = speed;
    speedEmitted = true;
  };

  for (let i = 0; i < ordered.length; i += 1) {
    const wp = ordered[i];
    const alt = typeof wp.altitude === "number" && Number.isFinite(wp.altitude) ? wp.altitude : 0;
    const hold =
      typeof wp.navigation?.holdTimeSeconds === "number" &&
      Number.isFinite(wp.navigation.holdTimeSeconds) &&
      wp.navigation.holdTimeSeconds > 0
        ? wp.navigation.holdTimeSeconds
        : 0;
    const acceptRadius =
      typeof wp.navigation?.acceptanceRadiusMeters === "number" &&
      Number.isFinite(wp.navigation.acceptanceRadiusMeters) &&
      wp.navigation.acceptanceRadiusMeters > 0
        ? wp.navigation.acceptanceRadiusMeters
        : 0;
    const passRadius =
      typeof wp.navigation?.passRadiusMeters === "number" &&
      Number.isFinite(wp.navigation.passRadiusMeters)
        ? wp.navigation.passRadiusMeters
        : 0;
    const yaw =
      typeof wp.navigation?.yawDegrees === "number" && Number.isFinite(wp.navigation.yawDegrees)
        ? wp.navigation.yawDegrees
        : null;
    const wpSpeed =
      typeof wp.navigation?.speedMetersPerSecond === "number" &&
      Number.isFinite(wp.navigation.speedMetersPerSecond) &&
      wp.navigation.speedMetersPerSecond > 0
        ? wp.navigation.speedMetersPerSecond
        : null;

    if (wp.actionType === "TakeOff") {
      items.push({
        AMSLAltAboveTerrain: null,
        Altitude: alt,
        AltitudeMode: altitudeMode,
        autoContinue: true,
        command: MAV_CMD_NAV_TAKEOFF,
        doJumpId: doJumpId++,
        frame: navFrame,
        params: [0, 0, 0, yaw, wp.latitude, wp.longitude, alt],
        type: "SimpleItem",
      });
      previousPoint = { latitude: wp.latitude, longitude: wp.longitude };
      if (!speedEmitted && (wpSpeed ?? defaultSpeed) !== null) {
        emitSpeed((wpSpeed ?? defaultSpeed)!);
      }
      continue;
    }

    if (!speedEmitted && (wpSpeed ?? defaultSpeed) !== null) {
      emitSpeed((wpSpeed ?? defaultSpeed)!);
    } else if (wpSpeed !== null && wpSpeed !== activeSpeed) {
      emitSpeed(wpSpeed);
    }

    if (wp.actionType === "Land") {
      items.push({
        AMSLAltAboveTerrain: null,
        Altitude: 0,
        AltitudeMode: altitudeMode,
        autoContinue: true,
        command: MAV_CMD_NAV_LAND,
        doJumpId: doJumpId++,
        frame: navFrame,
        params: [0, 0, 0, yaw, wp.latitude, wp.longitude, 0],
        type: "SimpleItem",
      });
      previousPoint = { latitude: wp.latitude, longitude: wp.longitude };
      continue;
    }

    if (wp.actionType === "Return") {
      if (!samePoint(previousPoint, wp)) {
        items.push({
          AMSLAltAboveTerrain: null,
          Altitude: alt,
          AltitudeMode: altitudeMode,
          autoContinue: true,
          command: MAV_CMD_NAV_WAYPOINT,
          doJumpId: doJumpId++,
          frame: navFrame,
          params: [hold, acceptRadius, passRadius, yaw, wp.latitude, wp.longitude, alt],
          type: "SimpleItem",
        });
      }
      items.push({
        autoContinue: true,
        command: MAV_CMD_NAV_RETURN_TO_LAUNCH,
        doJumpId: doJumpId++,
        frame: MAV_FRAME_MISSION,
        params: [0, 0, 0, 0, 0, 0, 0],
        type: "SimpleItem",
      });
      previousPoint = { latitude: home.latitude, longitude: home.longitude };
      continue;
    }

    const effectiveHold = wp.actionType === "Hover" ? (hold > 0 ? hold : 5) : hold;
    items.push({
      AMSLAltAboveTerrain: null,
      Altitude: alt,
      AltitudeMode: altitudeMode,
      autoContinue: true,
      command: MAV_CMD_NAV_WAYPOINT,
      doJumpId: doJumpId++,
      frame: navFrame,
      params: [effectiveHold, acceptRadius, passRadius, yaw, wp.latitude, wp.longitude, alt],
      type: "SimpleItem",
    });
    previousPoint = { latitude: wp.latitude, longitude: wp.longitude };
  }

  return {
    fileType: "Plan",
    geoFence: {
      circles: [],
      polygons: [],
      version: 2,
    },
    groundStation: "QGroundControl",
    mission: {
      cruiseSpeed: defaultSpeed ?? 15,
      firmwareType: MAV_AUTOPILOT_ARDUPILOTMEGA,
      globalPlanAltitudeMode: altitudeMode,
      hoverSpeed: defaultSpeed ?? 5,
      items,
      plannedHomePosition: [home.latitude, home.longitude, home.altitudeMslMeters ?? 0],
      vehicleType: MAV_TYPE_QUADROTOR,
      version: 2,
    },
    rallyPoints: {
      points: [],
      version: 2,
    },
    version: 1,
  };
}

export function serializeQgcPlan(input: MissionPlannerExportInput): string {
  return JSON.stringify(buildQgcPlan(input), null, 2) + "\n";
}

function buildExportBaseName(name?: string | null, id?: string | null): string {
  const slug = (name ?? "")
    .replace(/[đĐ]/g, "d")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const shortId = (id ?? "").replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase();
  return [slug || "mission", shortId].filter(Boolean).join("-");
}

export function buildWaypointsFilename(name?: string | null, id?: string | null): string {
  return `${buildExportBaseName(name, id)}.waypoints`;
}

export function buildPlanFilename(name?: string | null, id?: string | null): string {
  return `${buildExportBaseName(name, id)}.plan`;
}

export async function downloadPlannedMission(input: MissionPlannerExportInput): Promise<void> {
  const { strToU8, zipSync } = await import("fflate");
  const baseName = buildExportBaseName(input.name, input.id);
  const archive = zipSync({
    [buildWaypointsFilename(input.name, input.id)]: strToU8(buildQgcWaypoints(input)),
    [buildPlanFilename(input.name, input.id)]: strToU8(serializeQgcPlan(input)),
  });
  const blob = new Blob([new Uint8Array(archive)], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${baseName}.zip`;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadSimulationPack(
  input: MissionPlannerExportInput,
  scenarioKey: string,
  scenarioLabel: string,
  sitlParamText: string,
): Promise<void> {
  const { strToU8, zipSync } = await import("fflate");
  const baseName = buildExportBaseName(input.name, input.id);
  const wpFile = buildWaypointsFilename(input.name, input.id);
  const planFile = buildPlanFilename(input.name, input.id);
  const paramFile = `weather-${scenarioKey}.param`;
  const home = resolveMissionHome(input.waypoints);
  const homeText = formatMissionPlannerHome(home) || "N/A";
  const homeCommand = formatMissionPlannerHomeCommand(home) || "N/A";

  const launchCmd = [
    "@echo off",
    "setlocal",
    `echo =======================================================`,
    `echo DroneOps Mission Planner SITL Pack - ${scenarioLabel}`,
    `echo Home GPS (WP1): ${homeText}`,
    `echo SITL Extra command line: ${homeCommand}`,
    `echo Waypoints file: ${wpFile}`,
    `echo Weather params: ${paramFile}`,
    `echo =======================================================`,
    `set "MP_EXE=%ProgramFiles(x86)%\\Mission Planner\\MissionPlanner.exe"`,
    `if not exist "%MP_EXE%" set "MP_EXE=%ProgramFiles%\\Mission Planner\\MissionPlanner.exe"`,
    `if exist "%MP_EXE%" (`,
    `  echo Launching Mission Planner...`,
    `  start "" "%MP_EXE%"`,
    `) else (`,
    `  echo MissionPlanner.exe not found in Program Files. Open Mission Planner manually.`,
    `)`,
    `echo.`,
    `echo Next steps in Mission Planner:`,
    `echo  1. Simulation tab -> Extra command line -> paste ${homeCommand}`,
    `echo  2. Simulation tab -> Multirotor (ArduCopter SITL)`,
    `echo  3. Config -> Full Parameter List -> Load from file -> ${paramFile} -> Write Params`,
    `echo  4. Plan tab -> Load File -> ${wpFile} -> Write`,
    `pause`,
  ].join("\r\n");

  const readme = [
    `DroneOps Simulation Bundle`,
    `Mission: ${input.name ?? "Mission"}`,
    `Scenario: ${scenarioLabel}`,
    `Home GPS (WP1): ${homeText}`,
    `SITL Extra command line: ${homeCommand}`,
    ``,
    `Files included:`,
    `- ${wpFile} : QGC WPL 110 waypoints for Mission Planner (Plan -> Load File -> Write)`,
    `- ${planFile} : QGroundControl v1 JSON mission plan`,
    `- ${paramFile} : ArduPilot SITL weather parameters (Config -> Full Parameter List -> Load from file -> Write Params)`,
    `- launch-mission-planner.cmd : Windows 1-click helper to launch Mission Planner`,
  ].join("\n");

  const archive = zipSync({
    [wpFile]: strToU8(buildQgcWaypoints(input)),
    [planFile]: strToU8(serializeQgcPlan(input)),
    [paramFile]: strToU8(sitlParamText),
    "launch-mission-planner.cmd": strToU8(launchCmd),
    "README-SIMULATION.txt": strToU8(readme),
  });
  const blob = new Blob([new Uint8Array(archive)], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${baseName}-sim-${scenarioKey}.zip`;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
