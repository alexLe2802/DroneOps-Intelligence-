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
  const planned = extractPlannedHome(ordered);
  if (planned) {
    return {
      latitude: planned.latitude,
      longitude: planned.longitude,
      altitudeMslMeters:
        typeof planned.altitudeMslMeters === "number" && Number.isFinite(planned.altitudeMslMeters)
          ? planned.altitudeMslMeters
          : null,
      source: "plannedHome",
    };
  }
  const first = ordered[0];
  if (!first) return null;
  return {
    latitude: first.latitude,
    longitude: first.longitude,
    altitudeMslMeters: null,
    source: "firstWaypoint",
  };
}

export function formatMissionPlannerHome(home: ResolvedMissionHome | null): string {
  if (!home) return "";
  return `${home.latitude.toFixed(7)}, ${home.longitude.toFixed(7)}`;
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

export function buildWaypointsFilename(name?: string | null, id?: string | null): string {
  const slug = (name ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const shortId = (id ?? "").replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase();
  const base = [slug || "mission", shortId].filter(Boolean).join("-");
  return `${base}.waypoints`;
}

export function downloadMissionWaypoints(input: MissionPlannerExportInput): string {
  const content = buildQgcWaypoints(input);
  const filename = buildWaypointsFilename(input.name, input.id);
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return filename;
}
