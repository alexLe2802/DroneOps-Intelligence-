import {
  buildTelemetryTrackSegments,
  hasValidTelemetryCoordinates,
} from "@/app/portal/flight-history/[missionId]/debrief-telemetry";
import {
  getFlightTelemetry,
  getMissionRouteSnapshot,
  getPostFlightReport,
  getPostFlightReportTelemetry,
} from "./client";
import {
  asEvidenceRecord,
  evidenceNumber,
  evidenceText,
  hasValidCoordinates,
} from "./incident-display";
import type { FlightTelemetryPoint, MissionDetail, PostFlightReport } from "./types";
import { apiInstant } from "./vietnam-time";

export type IncidentRoutePoint = {
  latitude: number;
  longitude: number;
  sequenceOrder?: number;
};

export type RouteDeviationEvidenceDetails = {
  isRouteDeviation: boolean;
  thresholdMeters: number | null;
  recordedDeviationMeters: number | null;
  nearestSegmentFrom: number | null;
  nearestSegmentTo: number | null;
};

export type RouteDeviationProjection = {
  nearestPoint: { latitude: number; longitude: number };
  distanceMeters: number;
  segmentFrom: number | null;
  segmentTo: number | null;
};

export type IncidentDeviationOverlay = {
  isRouteDeviation: boolean;
  corridorRadiusMeters: number | null;
  deviationOffset: {
    nearestLatitude: number;
    nearestLongitude: number;
    distanceMeters: number;
    segmentLabel: string | null;
  } | null;
};

export type IncidentFlightSpatialContext = {
  plannedRoute: IncidentRoutePoint[];
  plannedRouteSource: "execution" | "preflight-evidence" | "saved-mission" | null;
  plannedRouteLabel: string | null;
  flightTrackSegments: FlightTelemetryPoint[][];
  telemetryPointCount: number;
  telemetrySource: "report-exact" | "report-reconstructed" | "mission-playback" | null;
};

export const EMPTY_INCIDENT_FLIGHT_CONTEXT: IncidentFlightSpatialContext = {
  plannedRoute: [],
  plannedRouteSource: null,
  plannedRouteLabel: null,
  flightTrackSegments: [],
  telemetryPointCount: 0,
  telemetrySource: null,
};

/**
 * Reconstruct the historical planned route from preflight `evidence.weather.waypoints`
 * without fetching current mutable mission data.
 */
export function extractPreflightPlannedRoute(evidence: unknown): IncidentRoutePoint[] {
  const rec = asEvidenceRecord(evidence);
  const weather = asEvidenceRecord(rec.weather);
  if (!Array.isArray(weather.waypoints)) return [];

  const outbound: Array<IncidentRoutePoint & { sequenceOrder: number }> = [];
  let returnEndpoint: IncidentRoutePoint | null = null;

  for (const item of weather.waypoints) {
    const wp = asEvidenceRecord(item);
    const latitude = evidenceNumber(wp, "latitude");
    const longitude = evidenceNumber(wp, "longitude");
    const sequenceOrder = evidenceNumber(wp, "sequenceOrder");
    if (latitude === null || longitude === null || !hasValidCoordinates(latitude, longitude) || sequenceOrder === null) continue;

    const isRouteSample = wp.isRouteSample === true;
    const isReturnLeg = wp.isReturnLeg === true;
    if (isRouteSample) continue;

    if (isReturnLeg) {
      returnEndpoint ??= { latitude, longitude };
      continue;
    }

    outbound.push({ latitude, longitude, sequenceOrder });
  }

  outbound.sort((left, right) => left.sequenceOrder - right.sequenceOrder);
  if (outbound.length < 2) return [];

  const points: IncidentRoutePoint[] = outbound.map(({ latitude, longitude, sequenceOrder }) => ({
    latitude,
    longitude,
    sequenceOrder,
  }));
  if (returnEndpoint) {
    const last = points[points.length - 1];
    if (last.latitude !== returnEndpoint.latitude || last.longitude !== returnEndpoint.longitude) {
      points.push(returnEndpoint);
    }
  }
  return points;
}

export function extractExecutionRoutePoints(report: PostFlightReport | null | undefined): IncidentRoutePoint[] {
  const waypoints = report?.executionRoute?.waypoints;
  if (!Array.isArray(waypoints) || waypoints.length === 0) return [];
  const sorted = [...waypoints]
    .filter(point => hasValidCoordinates(point.latitude, point.longitude))
    .sort((left, right) => left.sequenceOrder - right.sequenceOrder);
  const points: IncidentRoutePoint[] = sorted.map(point => ({
    latitude: point.latitude,
    longitude: point.longitude,
    sequenceOrder: point.sequenceOrder,
  }));
  if (points.length > 1 && sorted.at(-1)?.actionType === "Return") {
    points.push({ latitude: points[0].latitude, longitude: points[0].longitude });
  }
  return points;
}

export function extractMissionRoutePoints(mission: MissionDetail | null | undefined): IncidentRoutePoint[] {
  const waypoints = mission?.waypoints;
  if (!Array.isArray(waypoints) || waypoints.length === 0) return [];
  const sorted = [...waypoints]
    .filter(point => hasValidCoordinates(point.latitude, point.longitude))
    .sort((left, right) => left.sequenceOrder - right.sequenceOrder);
  if (sorted.length < 2) return [];

  const points: IncidentRoutePoint[] = sorted.map(point => ({
    latitude: point.latitude,
    longitude: point.longitude,
    sequenceOrder: point.sequenceOrder,
  }));
  if (sorted[sorted.length - 1]?.actionType === "Return") {
    points.push({ latitude: sorted[0].latitude, longitude: sorted[0].longitude });
  }
  return points;
}

/**
 * Split telemetry samples into continuous track segments. Uses backend `trackSegmentIndex`
 * when present, and falls back to splitting at missing coordinates or time gaps beyond
 * `gapThresholdSeconds` for raw playback telemetry so disconnected segments are never bridged.
 */
export function splitTelemetryPlaybackSegments(
  samples: readonly FlightTelemetryPoint[],
  gapThresholdSeconds = 25,
): FlightTelemetryPoint[][] {
  if (!samples.length) return [];

  const hasSegmentIndices = samples.some(
    point => typeof point.trackSegmentIndex === "number" && Number.isFinite(point.trackSegmentIndex),
  );
  if (hasSegmentIndices) {
    return buildTelemetryTrackSegments(samples);
  }

  const safeGapMs = Math.max(1, gapThresholdSeconds) * 1000;
  const segments: FlightTelemetryPoint[][] = [];
  let current: FlightTelemetryPoint[] = [];
  let previousTimeMs: number | null = null;

  for (const point of samples) {
    if (!hasValidTelemetryCoordinates(point)) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      previousTimeMs = null;
      continue;
    }

    const currentTimeMs = point.recordedAt ? apiInstant(point.recordedAt).getTime() : Number.NaN;
    const hasCurrentTime = Number.isFinite(currentTimeMs);
    const hasGap =
      previousTimeMs !== null &&
      hasCurrentTime &&
      (currentTimeMs - previousTimeMs > safeGapMs || currentTimeMs < previousTimeMs);

    if (hasGap && current.length > 0) {
      segments.push(current);
      current = [point];
    } else {
      current.push(point);
    }

    previousTimeMs = hasCurrentTime ? currentTimeMs : null;
  }

  if (current.length > 0) segments.push(current);
  return segments;
}

function countSegmentPoints(segments: readonly (readonly FlightTelemetryPoint[])[]): number {
  return segments.reduce((total, group) => total + group.length, 0);
}

/**
 * Fetch the mission's planned/execution route and recorded flight track for an incident
 * so Spatial Incident Context shows the full route & flight path alongside the incident pin.
 */
export async function fetchIncidentFlightContext(
  missionId: string,
  options: {
    isPreflight: boolean;
    evidence: unknown;
    signal?: AbortSignal;
  },
): Promise<IncidentFlightSpatialContext> {
  if (options.isPreflight) {
    const preflightRoute = extractPreflightPlannedRoute(options.evidence);
    return {
      plannedRoute: preflightRoute,
      plannedRouteSource: preflightRoute.length >= 2 ? "preflight-evidence" : null,
      plannedRouteLabel: preflightRoute.length >= 2 ? "Preflight planned route" : null,
      flightTrackSegments: [],
      telemetryPointCount: 0,
      telemetrySource: null,
    };
  }

  const { signal } = options;
  let report: PostFlightReport | null = null;
  try {
    report = await getPostFlightReport(missionId, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    report = null;
  }

  let plannedRoute = extractExecutionRoutePoints(report);
  let plannedRouteSource: IncidentFlightSpatialContext["plannedRouteSource"] =
    plannedRoute.length >= 2 ? "execution" : null;
  let plannedRouteLabel: string | null =
    plannedRoute.length >= 2 ? "Approved execution route" : null;

  let flightTrackSegments: FlightTelemetryPoint[][] = [];
  let telemetrySource: IncidentFlightSpatialContext["telemetrySource"] = null;
  const gapThreshold = report?.telemetryGapThresholdSeconds ?? 25;

  if (report?.reportId && (report.generationStatus === "Available" || report.generationStatus === "Outdated")) {
    try {
      const evidence = await getPostFlightReportTelemetry(missionId, report.reportId, signal);
      const statusLower = (evidence.evidenceStatus ?? "").trim().toLowerCase();
      if ((statusLower === "exact" || statusLower === "reconstructed") && Array.isArray(evidence.samples) && evidence.samples.length > 0) {
        flightTrackSegments = splitTelemetryPlaybackSegments(
          evidence.samples,
          evidence.telemetryGapThresholdSeconds ?? gapThreshold,
        );
        if (flightTrackSegments.length > 0) {
          telemetrySource = statusLower === "exact" ? "report-exact" : "report-reconstructed";
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }

  // The incident map can use mission playback when report samples are unavailable.
  const needsPlaybackFallback = telemetrySource === null;
  const needsRouteFallback = plannedRoute.length < 2;

  if (needsPlaybackFallback || needsRouteFallback) {
    const [playbackResult, missionResult] = await Promise.all([
      needsPlaybackFallback
        ? getFlightTelemetry(missionId, signal).catch(error => {
            if (signal?.aborted) throw error;
            return [] as FlightTelemetryPoint[];
          })
        : Promise.resolve(null),
      needsRouteFallback
        ? getMissionRouteSnapshot(missionId, signal)
        : Promise.resolve(null),
    ]);

    if (playbackResult && playbackResult.length > 0) {
      const playbackSegments = splitTelemetryPlaybackSegments(playbackResult, gapThreshold);
      if (playbackSegments.length > 0) {
        flightTrackSegments = playbackSegments;
        telemetrySource = "mission-playback";
      }
    }

    if (missionResult) {
      const missionPoints = extractMissionRoutePoints(missionResult);
      if (missionPoints.length >= 2) {
        plannedRoute = missionPoints;
        plannedRouteSource = "saved-mission";
        plannedRouteLabel = "Planned mission route";
      }
    }
  }

  return {
    plannedRoute,
    plannedRouteSource,
    plannedRouteLabel,
    flightTrackSegments,
    telemetryPointCount: countSegmentPoints(flightTrackSegments),
    telemetrySource,
  };
}

const EARTH_RADIUS_METERS = 6_371_000;
const METERS_PER_DEGREE_LAT = 111_320;

function haversineDistanceMeters(latA: number, lonA: number, latB: number, lonB: number): number {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const sinLat = Math.sin(rad(latB - latA) / 2);
  const sinLon = Math.sin(rad(lonB - lonA) / 2);
  const a = sinLat * sinLat + Math.cos(rad(latA)) * Math.cos(rad(latB)) * sinLon * sinLon;
  return EARTH_RADIUS_METERS * 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, a))));
}

/**
 * Extract route-deviation rule evidence without inventing fallback thresholds when absent.
 */
export function extractRouteDeviationEvidence(
  type: string | null | undefined,
  evidence: unknown,
  incidentThreshold?: number | null,
): RouteDeviationEvidenceDetails {
  const normalizedType = (type ?? "").replace(/\s+/g, "").toLowerCase();
  const rec = asEvidenceRecord(evidence);
  const appliedRule = (evidenceText(rec, "appliedRule") ?? "").replace(/\s+/g, "").toLowerCase();
  const isRouteDeviation = normalizedType === "routedeviation" || appliedRule === "missionroutedeviation";
  if (!isRouteDeviation) {
    return {
      isRouteDeviation: false,
      thresholdMeters: null,
      recordedDeviationMeters: null,
      nearestSegmentFrom: null,
      nearestSegmentTo: null,
    };
  }

  const rawThreshold =
    typeof incidentThreshold === "number" && Number.isFinite(incidentThreshold)
      ? incidentThreshold
      : evidenceNumber(rec, "threshold");
  const ruleDetails = asEvidenceRecord(rec.ruleDetails);
  return {
    isRouteDeviation: true,
    thresholdMeters: rawThreshold !== null && rawThreshold > 0 ? rawThreshold : null,
    recordedDeviationMeters: evidenceNumber(ruleDetails, "deviationMeters"),
    nearestSegmentFrom: evidenceNumber(ruleDetails, "nearestSegmentFrom"),
    nearestSegmentTo: evidenceNumber(ruleDetails, "nearestSegmentTo"),
  };
}

/**
 * Project a UAV coordinate onto the nearest point of a planned route, matching the backend
 * `MissionRouteGeometry.DistanceToRouteMeters` segment projection geometry.
 */
export function computeRouteDeviationProjection(
  latitude: number,
  longitude: number,
  plannedRoute: readonly IncidentRoutePoint[],
  preferredSegment?: { from?: number | null; to?: number | null },
): RouteDeviationProjection | null {
  if (!hasValidCoordinates(latitude, longitude)) return null;
  const points = plannedRoute.filter(point => hasValidCoordinates(point.latitude, point.longitude));
  if (points.length < 2) return null;

  const metersPerDegLon = METERS_PER_DEGREE_LAT * Math.max(0.01, Math.abs(Math.cos((latitude * Math.PI) / 180)));
  let best: RouteDeviationProjection | null = null;
  let preferredCandidate: RouteDeviationProjection | null = null;
  const preferredFrom = preferredSegment?.from ?? null;
  const preferredTo = preferredSegment?.to ?? null;

  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1];
    const b = points[index];
    const ax = (a.longitude - longitude) * metersPerDegLon;
    const ay = (a.latitude - latitude) * METERS_PER_DEGREE_LAT;
    const bx = (b.longitude - longitude) * metersPerDegLon;
    const by = (b.latitude - latitude) * METERS_PER_DEGREE_LAT;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 1e-12 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / lenSq)) : 0;
    const projLat = a.latitude + t * (b.latitude - a.latitude);
    const projLon = a.longitude + t * (b.longitude - a.longitude);
    const distanceMeters = haversineDistanceMeters(latitude, longitude, projLat, projLon);
    const segmentFrom = a.sequenceOrder ?? index;
    const segmentTo = b.sequenceOrder ?? index + 1;
    const candidate: RouteDeviationProjection = {
      nearestPoint: { latitude: projLat, longitude: projLon },
      distanceMeters,
      segmentFrom,
      segmentTo,
    };

    if (!best || distanceMeters < best.distanceMeters) {
      best = candidate;
    }
    if (
      preferredFrom !== null &&
      preferredTo !== null &&
      segmentFrom === preferredFrom &&
      segmentTo === preferredTo
    ) {
      preferredCandidate = candidate;
    }
  }

  if (
    best &&
    preferredCandidate &&
    preferredCandidate.distanceMeters <= best.distanceMeters + Math.max(1.5, best.distanceMeters * 0.15)
  ) {
    return preferredCandidate;
  }
  return best;
}

/**
 * Build convex metric stadium polygons around each segment of `plannedRoute` so Leaflet can composite
 * a uniform-opacity corridor without corner double-darkening or self-intersections.
 */
export function buildRouteCorridorSegmentPolygons(
  plannedRoute: readonly IncidentRoutePoint[],
  radiusMeters: number,
  arcSteps = 8,
): Array<Array<[number, number]>> {
  if (!Number.isFinite(radiusMeters) || radiusMeters <= 0 || radiusMeters > 2000) return [];
  const points = plannedRoute.filter(point => hasValidCoordinates(point.latitude, point.longitude));
  if (points.length < 2) return [];

  const steps = Math.max(4, Math.min(16, Math.round(arcSteps)));
  const polygons: Array<Array<[number, number]>> = [];

  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1];
    const b = points[index];
    const midLat = (a.latitude + b.latitude) / 2;
    const metersPerDegLon = METERS_PER_DEGREE_LAT * Math.max(0.01, Math.abs(Math.cos((midLat * Math.PI) / 180)));
    const dx = (b.longitude - a.longitude) * metersPerDegLon;
    const dy = (b.latitude - a.latitude) * METERS_PER_DEGREE_LAT;
    const len = Math.hypot(dx, dy);

    const toLatLng = (anchor: IncidentRoutePoint, oxMeters: number, oyMeters: number): [number, number] => [
      anchor.latitude + oyMeters / METERS_PER_DEGREE_LAT,
      anchor.longitude + oxMeters / metersPerDegLon,
    ];

    if (len < 0.05) {
      const circle: Array<[number, number]> = [];
      const total = steps * 2;
      for (let i = 0; i < total; i += 1) {
        const theta = (i / total) * Math.PI * 2;
        circle.push(toLatLng(a, Math.cos(theta) * radiusMeters, Math.sin(theta) * radiusMeters));
      }
      polygons.push(circle);
      continue;
    }

    const baseAngle = Math.atan2(dy, dx);
    const ring: Array<[number, number]> = [];
    // Semicircle cap at segment end B from +90 deg through 0 deg to -90 deg relative to AB.
    for (let i = 0; i <= steps; i += 1) {
      const theta = baseAngle + Math.PI / 2 - (i / steps) * Math.PI;
      ring.push(toLatLng(b, Math.cos(theta) * radiusMeters, Math.sin(theta) * radiusMeters));
    }
    // Semicircle cap at segment start A from -90 deg through -180 deg to -270 deg.
    for (let i = 0; i <= steps; i += 1) {
      const theta = baseAngle - Math.PI / 2 - (i / steps) * Math.PI;
      ring.push(toLatLng(a, Math.cos(theta) * radiusMeters, Math.sin(theta) * radiusMeters));
    }
    polygons.push(ring);
  }

  return polygons;
}

/**
 * Resolve corridor radius and trigger deviation offset connector uniformly for both Incident Detail
 * and Quick Inspector without guessing metrics against modified plans.
 */
export function buildIncidentDeviationOverlay(input: {
  type: string | null | undefined;
  evidence: unknown;
  threshold?: number | null;
  latitude: number | null | undefined;
  longitude: number | null | undefined;
  plannedRoute: readonly IncidentRoutePoint[];
  plannedRouteSource: IncidentFlightSpatialContext["plannedRouteSource"];
}): IncidentDeviationOverlay {
  const details = extractRouteDeviationEvidence(input.type, input.evidence, input.threshold);
  if (!details.isRouteDeviation) {
    return {
      isRouteDeviation: false,
      corridorRadiusMeters: null,
      deviationOffset: null,
    };
  }

  // Draw the corridor using the saved threshold. The offset also needs valid GPS and a route.
  const corridorRadiusMeters = input.plannedRoute.length >= 2 ? details.thresholdMeters : null;
  const lat = input.latitude ?? null;
  const lon = input.longitude ?? null;
  if (lat === null || lon === null || !hasValidCoordinates(lat, lon) || input.plannedRoute.length < 2) {
    return {
      isRouteDeviation: true,
      corridorRadiusMeters,
      deviationOffset: null,
    };
  }

  const projection = computeRouteDeviationProjection(lat, lon, input.plannedRoute, {
    from: details.nearestSegmentFrom,
    to: details.nearestSegmentTo,
  });
  if (!projection) {
    return {
      isRouteDeviation: true,
      corridorRadiusMeters,
      deviationOffset: null,
    };
  }

  const recorded = details.recordedDeviationMeters;
  if (
    input.plannedRouteSource === "saved-mission" &&
    recorded !== null &&
    Math.abs(projection.distanceMeters - recorded) > Math.max(10, recorded)
  ) {
    return {
      isRouteDeviation: true,
      corridorRadiusMeters,
      deviationOffset: null,
    };
  }

  const segFrom = details.nearestSegmentFrom ?? projection.segmentFrom;
  const segTo = details.nearestSegmentTo ?? projection.segmentTo;
  const segmentLabel = segFrom !== null && segTo !== null ? `WP${segFrom}–WP${segTo}` : null;

  return {
    isRouteDeviation: true,
    corridorRadiusMeters,
    deviationOffset: {
      nearestLatitude: projection.nearestPoint.latitude,
      nearestLongitude: projection.nearestPoint.longitude,
      distanceMeters: recorded ?? projection.distanceMeters,
      segmentLabel,
    },
  };
}
