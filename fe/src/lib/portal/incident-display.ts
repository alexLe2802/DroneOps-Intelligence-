export function incidentDescription(value: string | null | undefined) {
  return incidentDescriptionFindings(value).join(" ");
}

/** Presentation only: retain the first waypoint for each identical weather finding. */
export function incidentDescriptionFindings(value: string | null | undefined): string[] {
  const text = value?.replace(/\s*Weather warnings are advisory\./gi, "").trim();
  if (!text) return [];
  const seen = new Set<string>();
  return text.split(/(?=\bWP\d+:\s*)/).map(part => part.trim()).filter(part => {
    const match = /^WP\d+:\s*([\s\S]+)$/.exec(part);
    // Do not merge non-weather operational checks or different measured values.
    if (!match || !/\b(forecast|weather|wind|gust|rain|cloud|visibility|precipitation|snow|temperature|humidity)\b/i.test(match[1])) return true;
    const key = match[1].replace(/\s+/g, " ").replace(/[.!]+$/, "").toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export type EvidenceRecord = Record<string, unknown>;

export type PreflightEvidenceSummary = {
  stage: string;
  checkedAt: string | null;
  status: string;
  outcome: string;
  isValid: boolean;
  stale: boolean;
  incomplete: boolean;
  error: boolean;
  message: string | null;
  issues: string[];
  warnings: string[];
  findings: string[];
  weather: {
    status: string;
    overallRisk: string;
    provider: string | null;
    maxWind: number | null;
    maxGust: number | null;
    maxRain: number | null;
    thunderstorm: boolean;
  } | null;
  battery: {
    status: string;
    riskLevel: string;
    requiredPercent: number | null;
    estimatedMinutes: number | null;
    routeDistanceMeters: number | null;
    safetyReservePercent: number | null;
    message: string | null;
    warnings: string[];
  } | null;
};

const TELEMETRY_SUMMARY_KEYS = new Set([
  "latitude",
  "longitude",
  "altitude",
  "speed",
  "batteryPercent",
  "batteryVoltageVolts",
  "headingDegrees",
  "boardTemperatureCelsius",
  "flightMode",
  "sourceId",
  "sourceTimestamp",
  "receivedAt",
  "appliedRule",
  "threshold",
]);

const RULE_UNITS: Record<string, string> = {
  lowbattery: "%",
  configuredmslrange: " m MSL",
  uavmaximumgroundspeed: " m/s",
  communicationloss: " s",
  missionroutedeviation: " m",
};

const incidentNumber = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2, useGrouping: false });

export function asEvidenceRecord(value: unknown): EvidenceRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as EvidenceRecord : {};
}

export function evidenceNumber(evidence: EvidenceRecord, key: string): number | null {
  const value = Object.prototype.hasOwnProperty.call(evidence, key) ? evidence[key] : null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

export function evidenceText(evidence: EvidenceRecord, key: string): string | null {
  const value = Object.prototype.hasOwnProperty.call(evidence, key) ? evidence[key] : null;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function evidenceBoolean(evidence: EvidenceRecord, key: string): boolean | null {
  const value = Object.prototype.hasOwnProperty.call(evidence, key) ? evidence[key] : null;
  return typeof value === "boolean" ? value : null;
}

function evidenceStringList(evidence: EvidenceRecord, key: string): string[] {
  const value = Object.prototype.hasOwnProperty.call(evidence, key) ? evidence[key] : null;
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map(item => item.trim());
}

/**
 * Deduplicate repeated waypoint weather findings while preserving distinct checks and values.
 */
export function dedupeFindings(items: string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const raw of items) {
    const cleaned = raw.replace(/\s*Weather warnings are advisory\./gi, "").trim();
    if (!cleaned) continue;
    const match = /^(?:Return(?:\s+to)?\s+WP\d+|Return\/RTL|WP\d+):\s*([\s\S]+)$/i.exec(cleaned);
    if (!match || !/\b(forecast|weather|wind|gust|rain|cloud|visibility|precipitation|snow|temperature|humidity|wmo)\b/i.test(match[1])) {
      if (!seen.has(cleaned.toLowerCase())) {
        seen.add(cleaned.toLowerCase());
        output.push(cleaned);
      }
      continue;
    }
    const key = match[1].replace(/\s+/g, " ").replace(/[.!]+$/, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(cleaned);
  }
  return output;
}

export function isPreflightIncidentType(type: string | null | undefined): boolean {
  return (type ?? "").replace(/\s+/g, "").toLowerCase() === "preflightvalidation";
}

export function parsePreflightEvidence(type: string | null | undefined, rawEvidence: unknown): PreflightEvidenceSummary | null {
  const evidence = asEvidenceRecord(rawEvidence);
  const hasValidationShape = typeof evidence.stage === "string"
    || typeof evidence.isValid === "boolean"
    || (evidence.weather !== null && typeof evidence.weather === "object")
    || (evidence.battery !== null && typeof evidence.battery === "object");

  if (!isPreflightIncidentType(type) && !hasValidationShape) return null;
  if (!hasValidationShape && Object.keys(evidence).length === 0) return null;

  const weatherRaw = asEvidenceRecord(evidence.weather);
  const batteryRaw = asEvidenceRecord(evidence.battery);
  const hasWeather = Object.keys(weatherRaw).length > 0;
  const hasBattery = Object.keys(batteryRaw).length > 0;

  const issues = dedupeFindings(evidenceStringList(evidence, "issues"));
  const warnings = dedupeFindings([
    ...evidenceStringList(evidence, "warnings"),
    ...(hasWeather ? evidenceStringList(weatherRaw, "warnings") : []),
    ...(hasBattery ? evidenceStringList(batteryRaw, "warnings") : []),
  ]);

  const rawFindings = Array.isArray(evidence.findings) ? evidence.findings : [];
  const findings = rawFindings
    .map(item => {
      const record = asEvidenceRecord(item);
      const reason = evidenceText(record, "reason");
      if (!reason) return null;
      const wp = evidenceNumber(record, "waypointSequence");
      const from = evidenceNumber(record, "segmentFrom");
      const to = evidenceNumber(record, "segmentTo");
      const prefix = wp !== null ? `WP${wp}` : from !== null && to !== null ? `Segment ${from}–${to}` : "Route";
      return `${prefix}: ${reason}`;
    })
    .filter((item): item is string => item !== null);

  const stale = evidenceBoolean(evidence, "stale") ?? false;
  const incomplete = evidenceBoolean(evidence, "incomplete") ?? false;
  const error = evidenceBoolean(evidence, "error") ?? false;
  const isValid = evidenceBoolean(evidence, "isValid") ?? (issues.length === 0 && !incomplete && !stale && !error);
  const status = evidenceText(evidence, "status") ?? (stale ? "Stale" : error ? "Error" : incomplete ? "Incomplete" : isValid ? "Pass" : "Fail");
  const outcome = evidenceText(evidence, "outcome") ?? status;

  return {
    stage: evidenceText(evidence, "stage") ?? "Preflight",
    checkedAt: evidenceText(evidence, "checkedAt"),
    status,
    outcome,
    isValid,
    stale,
    incomplete,
    error,
    message: evidenceText(evidence, "message"),
    issues,
    warnings,
    findings,
    weather: hasWeather ? {
      status: evidenceText(weatherRaw, "status") ?? "Unavailable",
      overallRisk: evidenceText(weatherRaw, "overallRisk") ?? "Unknown",
      provider: evidenceText(weatherRaw, "provider"),
      maxWind: evidenceNumber(weatherRaw, "maxWindMetersPerSecond"),
      maxGust: evidenceNumber(weatherRaw, "maxGustMetersPerSecond"),
      maxRain: evidenceNumber(weatherRaw, "maxRainMillimetersPerHour"),
      thunderstorm: evidenceBoolean(weatherRaw, "thunderstormForecast") ?? false,
    } : null,
    battery: hasBattery ? {
      status: evidenceText(batteryRaw, "status") ?? "Unavailable",
      riskLevel: evidenceText(batteryRaw, "riskLevel") ?? "Unknown",
      requiredPercent: evidenceNumber(batteryRaw, "requiredBatteryPercent"),
      estimatedMinutes: evidenceNumber(batteryRaw, "estimatedFlightMinutes"),
      routeDistanceMeters: evidenceNumber(batteryRaw, "routeDistanceMeters"),
      safetyReservePercent: evidenceNumber(batteryRaw, "safetyReservePercent"),
      message: evidenceText(batteryRaw, "message"),
      warnings: evidenceStringList(batteryRaw, "warnings"),
    } : null,
  };
}

export function formatIncidentTypeLabel(type: string | null | undefined): string {
  if (!type) return "Unknown";
  const normalized = type.replace(/\s+/g, "").toLowerCase();
  if (normalized === "preflightvalidation") return "Pre-flight Validation";
  if (normalized === "communicationloss") return "Communication Loss";
  if (normalized === "lowbattery") return "Low Battery";
  if (normalized === "altitudeexceeded") return "Altitude Exceeded";
  if (normalized === "speedexceeded") return "Speed Exceeded";
  if (normalized === "geofencebreach") return "Geofence Breach";
  return type.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ");
}

export function explainIncidentTrigger(
  type: string,
  evidence: EvidenceRecord,
  appliedRule?: string | null,
  threshold?: number | null,
): string | null {
  if (isPreflightIncidentType(type)) return null;
  const rule = (appliedRule?.trim() || evidenceText(evidence, "appliedRule") || "").replace(/\s+/g, "").toLowerCase();
  const value = threshold ?? evidenceNumber(evidence, "threshold");
  const limit = value !== null && Number.isFinite(value) && RULE_UNITS[rule]
    ? `${incidentNumber.format(value)}${RULE_UNITS[rule]}`
    : null;

  switch (rule) {
    case "uavmaximumgroundspeed":
      return limit && `Two consecutive ground-speed readings exceeded the UAV's configured limit of ${limit} at detection.`;
    case "lowbattery":
      return limit && `Two consecutive battery readings fell below the alert threshold of ${limit} at detection.`;
    case "configuredmslrange":
      return limit && `The detector checks the altitude range above mean sea level. The recorded upper bound was ${limit}.`;
    case "communicationloss":
      return limit && `The telemetry timeout in effect when the alert was raised was ${limit}.`;
    case "missiongeofencekeepin":
      return "The detector uses the permitted areas saved for this mission.";
    case "geofencekeepin":
      return "The detector uses the configured operating boundaries.";
    case "missionroutedeviation":
      return limit && `Two consecutive armed samples stayed at least ${limit} off the planned route (one open incident remains anchored until the UAV returns within ${limit} for two consecutive samples).`;
    default:
      return null;
  }
}

function formatGroundSpeedObservation(value: string): string {
  const match = /^Ground speed reached (-?\d+(?:\.\d+)?) m\/s\.$/.exec(value);
  return match ? `Ground speed reached ${incidentNumber.format(Number(match[1]))} m/s.` : value;
}

export function formatSupplementaryTelemetryEntries(
  evidence: EvidenceRecord,
  formatTimestamp: (value: string | null | undefined) => string,
): Array<readonly [string, string]> {
  const entries: Array<readonly [string, string]> = [];
  for (const [key, value] of Object.entries(evidence)) {
    if (value === null || value === undefined || TELEMETRY_SUMMARY_KEYS.has(key)) continue;
    if (key === "altitudeReference" && typeof value === "string" && value.trim()) {
      entries.push(["Altitude Reference", value === "Relative" ? "Relative to Home" : value]);
      continue;
    }
    if (key === "altitudeMslMeters" && typeof value === "number" && Number.isFinite(value)) {
      entries.push(["Altitude (MSL)", `${value.toFixed(1)} m MSL`]);
      continue;
    }
    if (key === "detectedAt" && typeof value === "string" && value.trim()) {
      entries.push(["Detected At", formatTimestamp(value)]);
      continue;
    }
    if (key === "ruleDetails" && value && typeof value === "object" && !Array.isArray(value)) {
      const details = value as Record<string, unknown>;
      if (Array.isArray(details.missionFences)) {
        entries.push(["Active Mission Fences", `${details.missionFences.length} configured boundary zone(s)`]);
      }
      continue;
    }
    if (typeof value === "object") continue;
    const text = String(value).trim();
    if (!text) continue;
    const label = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ");
    entries.push([label, text]);
  }
  return entries;
}

export function formatTransitionNotes(eventType: string | null | undefined, notes: string | null | undefined): string {
  const trimmed = notes?.trim();
  if (!trimmed) return "No notes recorded.";
  const normalizedEvent = (eventType ?? "").toLowerCase();
  if (normalizedEvent === "raised") return formatGroundSpeedObservation(trimmed);
  if (normalizedEvent === "recovered") {
    const recoveredMatch = /^([A-Za-z0-9_]+) condition recovered(.*)$/.exec(trimmed);
    if (recoveredMatch) {
      return `${formatIncidentTypeLabel(recoveredMatch[1])} condition cleared${recoveredMatch[2]}`;
    }
  }
  if (normalizedEvent === "escalated" && trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { previous?: string; severity?: string };
      if (parsed.previous || parsed.severity) {
        return `Severity escalated from ${parsed.previous ?? "previous level"} to ${parsed.severity ?? "higher level"}.`;
      }
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export type IncidentTimelineTone = "raised" | "recovered" | "escalated" | "acknowledged" | "resolved" | "info";

export type IncidentTransitionPresentation = {
  badgeLabel: string;
  title: string;
  summary: string;
  tone: IncidentTimelineTone;
};

export function describeIncidentTransition(transition: {
  eventType: string | null | undefined;
  fromStatus?: string | null;
  toStatus?: string | null;
  changedByName?: string | null;
  notes?: string | null;
}): IncidentTransitionPresentation {
  const eventType = (transition.eventType ?? "").trim();
  const normalizedEvent = eventType.toLowerCase();
  const fromStatus = (transition.fromStatus ?? "").trim();
  const toStatus = (transition.toStatus ?? "").trim();
  const toStatusLower = toStatus.toLowerCase();
  const actor = transition.changedByName?.trim() || null;
  const trimmedNotes = transition.notes?.trim() || "";

  switch (normalizedEvent) {
    case "raised":
      return {
        badgeLabel: "Alert Opened",
        title: actor ? `Alert opened by ${actor}` : "Alert opened automatically",
        summary: trimmedNotes ? formatTransitionNotes("Raised", trimmedNotes) : "Detected and flagged for operational review.",
        tone: "raised",
      };
    case "recovered":
      return {
        badgeLabel: "Recovered",
        title:
          toStatusLower === "resolved"
            ? "Condition returned to normal (already closed)"
            : toStatusLower === "acknowledged"
              ? "Telemetry returned to normal · Awaiting Manager closure"
              : "Telemetry returned to normal · Still needs review",
        summary: trimmedNotes
          ? formatTransitionNotes("Recovered", trimmedNotes)
          : "UAV telemetry returned within configured limits.",
        tone: "recovered",
      };
    case "escalated":
      return {
        badgeLabel: "Escalated",
        title: actor ? `Severity raised by ${actor}` : `Severity increased · Still ${toStatus || "Open"}`,
        summary: trimmedNotes ? formatTransitionNotes("Escalated", trimmedNotes) : "Alert severity increased while open.",
        tone: "escalated",
      };
    case "acknowledged":
      return {
        badgeLabel: "Acknowledged",
        title: actor ? `Acknowledged by ${actor}` : "Acknowledged by operator",
        summary: trimmedNotes || "Receipt confirmed; awaiting Operations Manager closure.",
        tone: "acknowledged",
      };
    case "resolved":
      return {
        badgeLabel: "Resolved",
        title: actor ? `Closed & resolved by ${actor}` : "Closed & resolved",
        summary: trimmedNotes || "Incident closed without additional notes.",
        tone: "resolved",
      };
    default: {
      const statusChanged = fromStatus && toStatus && fromStatus.toLowerCase() !== toStatusLower;
      const baseTitle = statusChanged
        ? `${formatIncidentTypeLabel(fromStatus)} to ${formatIncidentTypeLabel(toStatus)}`
        : formatIncidentTypeLabel(eventType || "Update");
      return {
        badgeLabel: formatIncidentTypeLabel(eventType || "Update"),
        title: actor ? `${baseTitle} · ${actor}` : baseTitle,
        summary: formatTransitionNotes(transition.eventType, transition.notes),
        tone: "info",
      };
    }
  }
}

export function describeInitialIncidentTimeline(
  status: string | null | undefined,
  acknowledgedByName?: string | null,
): IncidentTransitionPresentation {
  const normalizedStatus = (status ?? "").trim().toLowerCase();
  if (normalizedStatus === "acknowledged") {
    return {
      badgeLabel: "Acknowledged",
      title: acknowledgedByName?.trim() ? `Acknowledged by ${acknowledgedByName.trim()}` : "Acknowledged by operator",
      summary: "Receipt confirmed; awaiting Operations Manager closure.",
      tone: "acknowledged",
    };
  }
  if (normalizedStatus === "resolved") {
    return {
      badgeLabel: "Resolved",
      title: "Closed & resolved",
      summary: "Resolution recorded; incident history is read-only.",
      tone: "resolved",
    };
  }
  return {
    badgeLabel: "Alert Opened",
    title: "Alert opened automatically",
    summary: "Awaiting operator acknowledgement or Operations Manager closure.",
    tone: "raised",
  };
}

export type NoteTemplateOption = {
  label: string;
  text: string;
};

export type IncidentHighlight = {
  headline: string;
  secondaryItems: string[];
  footnote: string | null;
  focusMetricKey: "battery" | "speed" | "altitude" | "fix" | "timestamp" | null;
};

const ENDURANCE_BOILERPLATE_RE = /^this remains an uncalibrated endurance estimate/i;

export function hasValidCoordinates(
  latitude: number | null | undefined,
  longitude: number | null | undefined,
): latitude is number {
  return (
    typeof latitude === "number" &&
    typeof longitude === "number" &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180
  );
}

export function formatCoordinatePair(latitude: number, longitude: number): string {
  return `${Math.abs(latitude).toFixed(6)}° ${latitude >= 0 ? "N" : "S"}, ${Math.abs(longitude).toFixed(6)}° ${longitude >= 0 ? "E" : "W"}`;
}

type PlannedWeatherPoint = {
  sequenceOrder: number;
  isRouteSample: boolean;
  isReturnLeg: boolean;
  sampleOrder: number | null;
  segmentFrom: number | null;
  segmentTo: number | null;
  latitude: number;
  longitude: number;
  altitudeMeters: number | null;
  forecastTime: string | null;
  estimatedArrivalTime: string | null;
  warnings: string[];
};

export type SpatialIncidentContext =
  | {
      kind: "telemetry";
      label: "Recorded UAV position" | "Last known UAV position";
      isCommunicationLoss: boolean;
      latitude: number;
      longitude: number;
      sampleTimestamp: string | null;
      receivedAt: string | null;
      sourceId: string | null;
    }
  | {
      kind: "planned";
      label: string;
      pointLabel: string;
      markerBadge: string;
      latitude: number;
      longitude: number;
      altitudeMeters: number | null;
      forecastTime: string | null;
      estimatedArrivalTime: string | null;
    }
  | {
      kind: "unavailable";
      label: "Location unavailable";
      isPreflight: boolean;
      reason: string;
    };

function formatPlannedPointLabel(point: PlannedWeatherPoint): string {
  if (point.isReturnLeg) {
    if (point.isRouteSample && point.sampleOrder !== null && point.segmentFrom !== null) {
      return `Route sample ${point.sampleOrder} on return leg WP${point.segmentFrom}-WP${point.segmentTo ?? 1}`;
    }
    return `Return to WP${point.segmentTo ?? 1}`;
  }
  if (point.isRouteSample && point.sampleOrder !== null && point.segmentFrom !== null && point.segmentTo !== null) {
    return `Route sample ${point.sampleOrder} on segment ${point.segmentFrom}-${point.segmentTo}`;
  }
  if (point.isRouteSample && point.sampleOrder !== null) {
    return `Route sample ${point.sampleOrder}`;
  }
  return `WP${point.sequenceOrder}`;
}

function formatPlannedMarkerBadge(point: PlannedWeatherPoint): string {
  if (point.isReturnLeg) {
    return point.isRouteSample && point.sampleOrder !== null ? `R${point.sampleOrder}` : "RTL";
  }
  if (point.isRouteSample && point.sampleOrder !== null) {
    return `S${point.sampleOrder}`;
  }
  return `WP${point.sequenceOrder}`;
}

function parseEvidenceWeatherWaypoints(evidence: EvidenceRecord): PlannedWeatherPoint[] {
  const weatherRaw = asEvidenceRecord(evidence.weather);
  if (!Array.isArray(weatherRaw.waypoints)) return [];
  const points: PlannedWeatherPoint[] = [];
  for (const item of weatherRaw.waypoints) {
    const rec = asEvidenceRecord(item);
    const latitude = evidenceNumber(rec, "latitude");
    const longitude = evidenceNumber(rec, "longitude");
    const sequenceOrder = evidenceNumber(rec, "sequenceOrder");
    if (latitude === null || longitude === null || !hasValidCoordinates(latitude, longitude) || sequenceOrder === null) continue;
    points.push({
      sequenceOrder,
      isRouteSample: evidenceBoolean(rec, "isRouteSample") ?? false,
      isReturnLeg: evidenceBoolean(rec, "isReturnLeg") ?? false,
      sampleOrder: evidenceNumber(rec, "sampleOrder"),
      segmentFrom: evidenceNumber(rec, "segmentFrom"),
      segmentTo: evidenceNumber(rec, "segmentTo"),
      latitude,
      longitude,
      altitudeMeters: evidenceNumber(rec, "altitudeMeters"),
      forecastTime: evidenceText(rec, "forecastTime"),
      estimatedArrivalTime: evidenceText(rec, "estimatedArrivalTime"),
      warnings: evidenceStringList(rec, "warnings"),
    });
  }
  return points;
}

const RETURN_SAMPLE_RE = /\bRoute\s+sample\s+(\d+)\s+on\s+return\s+leg(?:\s+WP(\d+)\s*[-\u2013]\s*WP(\d+))?/i;
const RETURN_LEG_WP_RE = /\bReturn(?:\s+to)?\s+WP(\d+)\b/i;
const RETURN_RTL_RE = /\bReturn\/RTL\b/i;
const SEGMENT_SAMPLE_RE = /\bRoute\s+sample\s+(\d+)\s+on\s+segment\s+(?:WP)?(\d+)\s*[-\u2013]\s*(?:WP)?(\d+)\b/i;
const WAYPOINT_REF_RE = /\b(?:WP|Waypoint\s+)(\d+)\b/i;

function matchPlannedPointFromText(text: string, points: PlannedWeatherPoint[]): PlannedWeatherPoint | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const returnSampleMatch = RETURN_SAMPLE_RE.exec(trimmed);
  if (returnSampleMatch) {
    const sample = Number(returnSampleMatch[1]);
    const from = returnSampleMatch[2] ? Number(returnSampleMatch[2]) : null;
    const to = returnSampleMatch[3] ? Number(returnSampleMatch[3]) : null;
    return points.find(p => (
      p.isReturnLeg &&
      p.isRouteSample &&
      p.sampleOrder === sample &&
      (from === null || p.segmentFrom === from) &&
      (to === null || (p.segmentTo ?? 1) === to)
    )) ?? null;
  }

  const returnWpMatch = RETURN_LEG_WP_RE.exec(trimmed);
  if (returnWpMatch) {
    const targetWp = Number(returnWpMatch[1]);
    return points.find(p => p.isReturnLeg && !p.isRouteSample && (p.segmentTo ?? 1) === targetWp) ?? null;
  }

  const segmentSampleMatch = SEGMENT_SAMPLE_RE.exec(trimmed);
  if (segmentSampleMatch) {
    const sample = Number(segmentSampleMatch[1]);
    const from = Number(segmentSampleMatch[2]);
    const to = Number(segmentSampleMatch[3]);
    return points.find(p => (
      p.isRouteSample &&
      !p.isReturnLeg &&
      p.sampleOrder === sample &&
      p.segmentFrom === from &&
      p.segmentTo === to
    )) ?? null;
  }

  if (RETURN_RTL_RE.test(trimmed)) {
    const returnPoints = points.filter(p => p.isReturnLeg && !p.isRouteSample);
    if (returnPoints.length === 1) return returnPoints[0];
  }

  // Only check explicit WP/Waypoint references outside return-leg or route-sample clauses
  const sanitizedForWaypoint = trimmed
    .replace(/\bRoute\s+sample\s+\d+\s+on\s+(?:return\s+leg|segment)\b[^:.;]*/gi, " ")
    .replace(/\bReturn(?:\s+to)?\s+WP\d+\b/gi, " ");
  const waypointMatch = WAYPOINT_REF_RE.exec(sanitizedForWaypoint);
  if (waypointMatch) {
    const sequence = Number(waypointMatch[1]);
    return points.find(p => !p.isRouteSample && !p.isReturnLeg && p.sequenceOrder === sequence) ?? null;
  }

  return null;
}

function matchPlannedPointFromFindingRecord(record: EvidenceRecord, points: PlannedWeatherPoint[]): PlannedWeatherPoint | null {
  const seq = evidenceNumber(record, "waypointSequence");
  if (seq !== null) {
    return points.find(p => !p.isRouteSample && !p.isReturnLeg && p.sequenceOrder === seq) ?? null;
  }
  const from = evidenceNumber(record, "segmentFrom");
  const to = evidenceNumber(record, "segmentTo");
  if (from !== null && to !== null) {
    const segmentSamples = points.filter(p => p.isRouteSample && !p.isReturnLeg && p.segmentFrom === from && p.segmentTo === to);
    if (segmentSamples.length === 1) return segmentSamples[0];
  }
  const reason = evidenceText(record, "reason");
  return reason ? matchPlannedPointFromText(reason, points) : null;
}

function matchUniquePointByWarning(text: string, points: PlannedWeatherPoint[]): PlannedWeatherPoint | null {
  const normalized = text.replace(/\s+/g, " ").trim().toLowerCase();
  if (!normalized) return null;
  const matches = points.filter(p => p.warnings.some(w => w.replace(/\s+/g, " ").trim().toLowerCase() === normalized));
  return matches.length === 1 ? matches[0] : null;
}

function resolvePreflightPlannedPoint(
  type: string | null | undefined,
  description: string | null | undefined,
  evidence: EvidenceRecord,
  preflight: PreflightEvidenceSummary | null,
): PlannedWeatherPoint | null {
  const points = parseEvidenceWeatherWaypoints(evidence);
  if (points.length === 0) return null;

  const summary = preflight ?? parsePreflightEvidence(type, evidence);
  const highlight = summary ? extractIncidentHighlight(type, description, summary) : null;
  const rawFindings = Array.isArray(evidence.findings) ? evidence.findings.map(asEvidenceRecord) : [];

  const candidateTexts: string[] = [];
  const pushUnique = (value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (trimmed && !candidateTexts.includes(trimmed)) candidateTexts.push(trimmed);
  };

  if (highlight) {
    pushUnique(highlight.headline);
    highlight.secondaryItems.forEach(pushUnique);
  }
  if (summary) {
    summary.issues.forEach(pushUnique);
    summary.findings.forEach(pushUnique);
    summary.warnings.filter(item => !ENDURANCE_BOILERPLATE_RE.test(item)).forEach(pushUnique);
  }
  pushUnique(incidentDescription(description));

  // Prioritize the primary finding before scanning secondary warnings or raw findings
  if (candidateTexts.length > 0) {
    const primaryMatch = matchPlannedPointFromText(candidateTexts[0], points) ?? matchUniquePointByWarning(candidateTexts[0], points);
    if (primaryMatch) return primaryMatch;
  }

  for (const finding of rawFindings) {
    const matched = matchPlannedPointFromFindingRecord(finding, points);
    if (matched) return matched;
  }

  for (const candidate of candidateTexts.slice(1)) {
    const matched = matchPlannedPointFromText(candidate, points) ?? matchUniquePointByWarning(candidate, points);
    if (matched) return matched;
  }

  return null;
}

/**
 * Resolve Spatial Incident Context consistently across telemetry GPS records,
 * historical preflight planned points in `evidence.weather.waypoints`, and missing-location records.
 */
export function resolveSpatialIncidentContext(input: {
  type: string | null | undefined;
  description?: string | null;
  evidence: unknown;
  preflight?: PreflightEvidenceSummary | null;
  latitude?: number | null;
  longitude?: number | null;
  sourceTimestamp?: string | null;
  receivedAt?: string | null;
}): SpatialIncidentContext {
  const evidence = asEvidenceRecord(input.evidence);
  const preflight = input.preflight ?? parsePreflightEvidence(input.type, evidence);
  const isPreflight = isPreflightIncidentType(input.type) || preflight !== null;

  if (isPreflight) {
    const matchedPoint = resolvePreflightPlannedPoint(input.type, input.description, evidence, preflight);
    if (!matchedPoint) {
      return {
        kind: "unavailable",
        label: "Location unavailable",
        isPreflight: true,
        reason: "No planned location was recorded for this finding.",
      };
    }
    const pointLabel = formatPlannedPointLabel(matchedPoint);
    return {
      kind: "planned",
      label: `Planned location · ${pointLabel}`,
      pointLabel,
      markerBadge: formatPlannedMarkerBadge(matchedPoint),
      latitude: matchedPoint.latitude,
      longitude: matchedPoint.longitude,
      altitudeMeters: matchedPoint.altitudeMeters,
      forecastTime: matchedPoint.forecastTime,
      estimatedArrivalTime: matchedPoint.estimatedArrivalTime,
    };
  }

  const normalizedType = (input.type ?? "").replace(/\s+/g, "").toLowerCase();
  const isCommunicationLoss = normalizedType === "communicationloss";
  const evLat = evidenceNumber(evidence, "latitude");
  const evLon = evidenceNumber(evidence, "longitude");
  // Prefer the GPS pair saved with the alert. Show an empty state if both sources lack valid GPS.
  const useEvidencePair = hasValidCoordinates(evLat, evLon);
  const latitude = useEvidencePair ? evLat : (input.latitude ?? null);
  const longitude = useEvidencePair ? evLon : (input.longitude ?? null);

  if (latitude === null || longitude === null || !hasValidCoordinates(latitude, longitude)) {
    return {
      kind: "unavailable",
      label: "Location unavailable",
      isPreflight: false,
      reason: isCommunicationLoss
        ? "No last known UAV coordinates were recorded for this incident."
        : "No valid GPS coordinates were recorded with this incident.",
    };
  }

  return {
    kind: "telemetry",
    label: isCommunicationLoss ? "Last known UAV position" : "Recorded UAV position",
    isCommunicationLoss,
    latitude,
    longitude,
    sampleTimestamp: input.sourceTimestamp ?? evidenceText(evidence, "sourceTimestamp"),
    receivedAt: input.receivedAt ?? evidenceText(evidence, "receivedAt"),
    sourceId: evidenceText(evidence, "sourceId"),
  };
}

/**
 * Extract the primary actionable finding so the UI surfaces the actual problem first
 * (e.g., wind gust / cloud cover / low battery) instead of burying it below metadata.
 */
export function extractIncidentHighlight(
  type: string | null | undefined,
  description: string | null | undefined,
  preflight: PreflightEvidenceSummary | null,
): IncidentHighlight {
  if (preflight) {
    const blocking = [...preflight.issues, ...preflight.findings];
    const allWarnings = preflight.warnings;
    const primaryWarnings = allWarnings.filter(item => !ENDURANCE_BOILERPLATE_RE.test(item));
    const boilerplate = allWarnings.find(item => ENDURANCE_BOILERPLATE_RE.test(item)) ?? null;
    const prioritized = [...blocking, ...primaryWarnings];
    if (prioritized.length > 0) {
      return {
        headline: prioritized[0],
        secondaryItems: prioritized.slice(1),
        footnote: boilerplate,
        focusMetricKey: null,
      };
    }
    if (boilerplate) {
      return {
        headline: boilerplate,
        secondaryItems: [],
        footnote: null,
        focusMetricKey: null,
      };
    }
    return {
      headline: incidentDescription(description) || preflight.message || "Pre-flight advisory recorded.",
      secondaryItems: [],
      footnote: null,
      focusMetricKey: null,
    };
  }

  const normalized = (type ?? "").replace(/\s+/g, "").toLowerCase();
  const focusMetricKey: IncidentHighlight["focusMetricKey"] = normalized === "lowbattery"
    ? "battery"
    : normalized === "speedexceeded"
      ? "speed"
      : normalized === "altitudeexceeded"
        ? "altitude"
        : normalized === "geofencebreach"
          ? "fix"
          : normalized === "communicationloss"
            ? "timestamp"
            : null;

  const strippedDescription = description?.replace(/^\s*Mandatory checks passed\.\s*/i, "").trim();
  const findings = incidentDescriptionFindings(strippedDescription);
  const cleaned = findings.filter(item => !/^mandatory checks passed\.?$/i.test(item));
  const primary = cleaned.find(item => !ENDURANCE_BOILERPLATE_RE.test(item)) ?? cleaned[0];
  const rest = cleaned.filter(item => item !== primary);
  return {
    headline: primary && normalized === "speedexceeded"
      ? formatGroundSpeedObservation(primary)
      : primary ?? (incidentDescription(strippedDescription) || "Operational anomaly detected."),
    secondaryItems: rest.filter(item => !ENDURANCE_BOILERPLATE_RE.test(item)),
    footnote: rest.find(item => ENDURANCE_BOILERPLATE_RE.test(item)) ?? null,
    focusMetricKey,
  };
}

export function resolutionNoteTemplatesForType(type: string | null | undefined): NoteTemplateOption[] {
  const normalized = (type ?? "").replace(/\s+/g, "").toLowerCase();
  if (normalized === "preflightvalidation") {
    return [
      { label: "WEATHER REVIEWED", text: "Pre-flight weather advisory reviewed; mission parameters verified within safe limits." },
      { label: "PLAN REVALIDATED", text: "Pre-flight validation findings addressed and mission plan revalidated." },
      { label: "FLIGHT DEFERRED", text: "Mission deferred or adjusted due to pre-flight advisory conditions." },
    ];
  }
  if (normalized === "lowbattery") {
    return [
      { label: "SAFE LANDING", text: "Aircraft returned and landed safely prior to critical battery depletion." },
      { label: "BATTERY REPLACED", text: "Return-to-home completed; battery pack inspected and replaced." },
      { label: "SENSOR VERIFIED", text: "Battery voltage telemetry checked and alert verified after inspection." },
    ];
  }
  if (normalized === "altitudeexceeded" || normalized === "speedexceeded" || normalized === "geofencebreach") {
    return [
      { label: "RETURNED IN LIMITS", text: "Aircraft returned inside approved operating limits and route corridor." },
      { label: "RTH ACTIVATED", text: "Return-to-home procedure activated and aircraft recovery monitored." },
      { label: "PILOT OVERRIDE", text: "Manual flight override established by the assigned operator to restore compliance." },
    ];
  }
  return [
    { label: "MAVLINK RESTORED", text: "MAVLink connection restored and telemetry confirmed stable." },
    { label: "RTH ACTIVATED", text: "Return-to-home procedure activated and aircraft recovery monitored." },
    { label: "MANUAL OVERRIDE", text: "Manual override established by the assigned operator." },
  ];
}
