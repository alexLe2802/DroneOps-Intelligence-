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
  if ((eventType ?? "").toLowerCase() === "raised") return formatGroundSpeedObservation(trimmed);
  if ((eventType ?? "").toLowerCase() === "escalated" && trimmed.startsWith("{")) {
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
