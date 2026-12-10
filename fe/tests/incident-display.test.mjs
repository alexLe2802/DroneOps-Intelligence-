import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/lib/portal/incident-display.ts", import.meta.url), "utf8");
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const {
  incidentDescription,
  incidentDescriptionFindings,
  parsePreflightEvidence,
  explainIncidentTrigger,
  extractIncidentHighlight,
  formatCoordinatePair,
  formatSupplementaryTelemetryEntries,
  formatTransitionNotes,
  describeIncidentTransition,
  describeInitialIncidentTimeline,
  hasValidCoordinates,
  resolutionNoteTemplatesForType,
  resolveSpatialIncidentContext,
} = await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);

test("missing forecasts show one representative instead of repeating every waypoint", () => {
  const missing = "forecast unavailable (provider error, missing data or outside forecast horizon).";
  const value = `Mandatory checks passed. ${[1, 2, 3, 4, 5].map(n => `WP${n}: ${missing}`).join(" ")}`;
  assert.equal(incidentDescription(value), `Mandatory checks passed. WP1: ${missing}`);
});

test("identical weather findings collapse but different numbers and thresholds remain", () => {
  const value = "WP6: cloud cover 95 % reaches threshold 90 %. WP7: cloud cover 91 % reaches threshold 90 %. WP8: cloud cover 95 % reaches threshold 90 %. WP8: gust 7.9 m/s exceeds threshold 7 m/s. WP9: gust 8.2 m/s exceeds threshold 7 m/s.";
  const result = incidentDescription(value);
  assert.ok(!result.includes("WP8: cloud cover"));
  assert.ok(result.includes("WP7: cloud cover 91"));
  assert.ok(result.includes("gust 7.9"));
  assert.ok(result.includes("gust 8.2"));
});

test("non-weather errors, decimal commas and source text are preserved", () => {
  const value = "Preflight blocked. WP1: altitude exceeds ceiling. WP2: altitude exceeds ceiling. WP3: rain 0,2 mm/hour. WP4: rain 0,3 mm/hour.";
  assert.equal(incidentDescription(value), value);
  assert.equal(incidentDescriptionFindings(value).length, 5);
});

test("empty descriptions and advisory boilerplate do not create duplicate content", () => {
  assert.deepEqual(incidentDescriptionFindings(null), []);
  assert.equal(incidentDescription("Weather warnings are advisory."), "");
  assert.equal(incidentDescription("Communication lost for 30 seconds."), "Communication lost for 30 seconds.");
});

test("preflight evidence parser extracts weather/battery/findings and collapses duplicate waypoint warnings", () => {
  const parsed = parsePreflightEvidence("PreflightValidation", {
    id: "684d84ef-ea0a-4c59-91a1-5965ae68b502",
    stage: "Preflight",
    status: "Pass",
    isValid: true,
    checkedAt: "2026-12-01T03:49:29Z",
    issues: [],
    warnings: [
      "WP1: cloud cover 70 % exceeds the review threshold 70 %.",
      "WP6: cloud cover 70 % exceeds the review threshold 70 %.",
      "This remains an uncalibrated endurance estimate.",
    ],
    weather: { status: "Available", overallRisk: "Medium", maxWindMetersPerSecond: 4.2, maxGustMetersPerSecond: 6.1, thunderstormForecast: false },
    battery: { status: "Available", riskLevel: "Low", requiredBatteryPercent: 31.4, estimatedFlightMinutes: 8.5, warnings: ["This remains an uncalibrated endurance estimate."] },
  });
  assert.ok(parsed);
  assert.equal(parsed.stage, "Preflight");
  assert.equal(parsed.isValid, true);
  assert.equal(parsed.weather?.overallRisk, "Medium");
  assert.equal(parsed.battery?.requiredPercent, 31.4);
  assert.deepEqual(parsed.warnings, [
    "WP1: cloud cover 70 % exceeds the review threshold 70 %.",
    "This remains an uncalibrated endurance estimate.",
  ]);
});

test("telemetry evidence formatter omits duplicate snapshot metrics and raw fence JSON", () => {
  const entries = formatSupplementaryTelemetryEntries({
    sourceId: "sitl-1",
    latitude: 10.77,
    longitude: 106.7,
    altitude: 30,
    altitudeReference: "Relative",
    altitudeMslMeters: 35.5,
    speed: 5,
    batteryPercent: 80,
    appliedRule: "MissionGeofenceKeepIn",
    threshold: 0,
    detectedAt: "2026-12-01T03:49:29Z",
    ruleDetails: { missionFences: [{ id: 1 }, { id: 2 }], planHash: "abc123" },
  }, value => `VN:${value}`);
  assert.deepEqual(entries, [
    ["Altitude Reference", "Relative to Home"],
    ["Altitude (MSL)", "35.5 m MSL"],
    ["Detected At", "VN:2026-12-01T03:49:29Z"],
    ["Active Mission Fences", "2 configured boundary zone(s)"],
  ]);

  const routeEntries = formatSupplementaryTelemetryEntries({
    sourceId: "sitl-1",
    ruleDetails: {
      deviationMeters: 12.93,
      previousDeviationMeters: 15.14,
      nearestSegmentFrom: 1,
      nearestSegmentTo: 2,
    },
  }, value => value ?? "");
  assert.deepEqual(routeEntries, []);
});

test("speed incident explains the recorded UAV limit with readable precision", () => {
  const description = "Ground speed reached 17.53725748228611 m/s.";
  assert.equal(extractIncidentHighlight("SpeedExceeded", description, null).headline, "Ground speed reached 17.54 m/s.");
  assert.equal(formatTransitionNotes("Raised", description), "Ground speed reached 17.54 m/s.");
  assert.equal(formatTransitionNotes("Acknowledged", description), description);
  assert.equal(
    explainIncidentTrigger("SpeedExceeded", { appliedRule: "UavMaximumGroundSpeed", threshold: 11.111111111111112 }),
    "Two consecutive ground-speed readings exceeded the UAV's configured limit of 11.11 m/s at detection.",
  );
  assert.match(explainIncidentTrigger("SpeedExceeded", { threshold: 11 }, "UavMaximumGroundSpeed", 12), /limit of 12 m\/s/);
});

test("rule explanations distinguish altitude range, fences and timeouts, and omit unavailable rules", () => {
  assert.match(explainIncidentTrigger("AltitudeExceeded", { appliedRule: "ConfiguredMslRange", threshold: 120 }), /upper bound was 120 m MSL/);
  assert.match(explainIncidentTrigger("CommunicationLoss", { appliedRule: "CommunicationLoss", threshold: 25 }), /timeout .* was 25 s/);
  assert.match(explainIncidentTrigger("LowBattery", { appliedRule: "LowBattery", threshold: 0 }), /below the alert threshold of 0%/);
  assert.match(explainIncidentTrigger("GeofenceBreach", { appliedRule: "MissionGeofenceKeepIn" }), /areas saved for this mission/);
  assert.match(explainIncidentTrigger("GeofenceBreach", { appliedRule: "GeofenceKeepIn" }), /configured operating boundaries/);
  assert.match(explainIncidentTrigger("RouteDeviation", { appliedRule: "MissionRouteDeviation", threshold: 10 }), /at least 10 m off the planned route/);
  assert.equal(explainIncidentTrigger("SpeedExceeded", { appliedRule: "UavMaximumGroundSpeed" }), null);
  assert.equal(explainIncidentTrigger("SpeedExceeded", { threshold: 11 }), null);
  assert.equal(explainIncidentTrigger("SpeedExceeded", { appliedRule: "unknown", threshold: 11 }), null);
  assert.equal(explainIncidentTrigger("PreflightValidation", { appliedRule: "LowBattery", threshold: 20 }), null);
});

test("escalation JSON notes format cleanly and templates match incident type", () => {
  assert.equal(
    formatTransitionNotes("Escalated", '{"previous":"Warning","severity":"Critical","evidence":"{}"}'),
    "Severity escalated from Warning to Critical.",
  );
  const preflightTemplates = resolutionNoteTemplatesForType("PreflightValidation");
  assert.equal(preflightTemplates.some(item => item.label === "WEATHER REVIEWED"), true);
  assert.equal(preflightTemplates.some(item => item.label === "MAVLINK RESTORED"), false);
});

test("incident highlight surfaces weather/flight issues ahead of boilerplate", () => {
  const preflight = parsePreflightEvidence("PreflightValidation", {
    stage: "Preflight",
    isValid: true,
    issues: [],
    warnings: [
      "This remains an uncalibrated endurance estimate; it does not verify emergency-return energy, aircraft power or landing safety.",
      "WP1: cloud cover 70 % exceeds the review threshold 70 %.",
      "WP6: cloud cover 70 % exceeds the review threshold 70 %.",
      "Return to WP1: cloud cover 70 % exceeds the review threshold 70 %.",
    ],
  });
  const highlighted = extractIncidentHighlight("PreflightValidation", null, preflight);
  assert.equal(highlighted.headline, "WP1: cloud cover 70 % exceeds the review threshold 70 %.");
  assert.match(highlighted.footnote ?? "", /uncalibrated endurance estimate/);

  const rowHighlight = extractIncidentHighlight(
    "PreflightValidation",
    "Mandatory checks passed. WP1: wind gust 12.5 m/s exceeds threshold.",
    null,
  );
  assert.equal(rowHighlight.headline, "WP1: wind gust 12.5 m/s exceeds threshold.");

  const batteryHighlight = extractIncidentHighlight("LowBattery", "Battery dropped to 17%.", null);
  assert.equal(batteryHighlight.headline, "Battery dropped to 17%.");
  assert.equal(batteryHighlight.focusMetricKey, "battery");
});

test("incident detail keeps Pilot acknowledge-only, highlights primary finding and omits redundant footer clutter", async () => {
  const detailSource = await readFile(new URL("../src/app/portal/incidents/[id]/incident-detail-client.tsx", import.meta.url), "utf8");
  assert.match(detailSource, /!isManager[\s\S]*Only an Operations Manager may close the incident\.|isManager \? \([\s\S]*\) : \([\s\S]*Only an Operations Manager may close the incident\./);
  assert.match(detailSource, /PRIMARY FINDING/);
  assert.match(detailSource, /PRIMARY FINDING[\s\S]*triggerExplanation[\s\S]*Telemetry at trigger/);
  assert.doesNotMatch(detailSource, /APPLIED MONITORING RULE|RESOLUTION AUTHORITY|TRIGGER SAMPLE TIMESTAMP|TELEMETRY FREEZE-FRAME/);
  assert.match(detailSource, /RefreshCw/);
  assert.doesNotMatch(detailSource, /DUTY AUTHORITY|AUDIT INTEGRITY|Open Full Validation Results/);
  assert.doesNotMatch(detailSource, /Read-only Access/);
  assert.doesNotMatch(detailSource, /FR-16\.1/);
});

test("spatial context case 1: SpeedExceeded with GPS uses Recorded UAV position and sample time", () => {
  const ctx = resolveSpatialIncidentContext({
    type: "SpeedExceeded",
    description: "Ground speed reached 17.5 m/s.",
    latitude: 10.776912,
    longitude: 106.700945,
    sourceTimestamp: "2026-12-01T03:49:29Z",
    receivedAt: "2026-12-01T03:49:31Z",
    evidence: {
      latitude: 10.776912,
      longitude: 106.700945,
      speed: 17.5,
      sourceId: "sitl-1",
      sourceTimestamp: "2026-12-01T03:49:29Z",
    },
  });
  assert.equal(ctx.kind, "telemetry");
  assert.equal(ctx.isCommunicationLoss, false);
  assert.equal(ctx.label, "Recorded UAV position");
  assert.equal(ctx.latitude, 10.776912);
  assert.equal(ctx.longitude, 106.700945);
  assert.equal(ctx.sampleTimestamp, "2026-12-01T03:49:29Z");
});

test("spatial context case 2: CommunicationLoss with GPS uses Last known UAV position", () => {
  const ctx = resolveSpatialIncidentContext({
    type: "CommunicationLoss",
    description: "Telemetry link lost for 28 seconds.",
    latitude: 10.781234,
    longitude: 106.705678,
    sourceTimestamp: "2026-12-01T03:45:10Z",
    receivedAt: "2026-12-01T03:45:38Z",
    evidence: {
      sourceId: "sitl-2",
    },
  });
  assert.equal(ctx.kind, "telemetry");
  assert.equal(ctx.isCommunicationLoss, true);
  assert.equal(ctx.label, "Last known UAV position");
  assert.equal(ctx.latitude, 10.781234);
  assert.equal(ctx.longitude, 106.705678);
  assert.equal(ctx.sampleTimestamp, "2026-12-01T03:45:10Z");
});

test("spatial context case 3: Preflight matches historical waypoints and samples without defaulting to WP1", () => {
  const waypoints = [
    { sequenceOrder: 1, isRouteSample: false, isReturnLeg: false, latitude: 21.028511, longitude: 105.804817, altitudeMeters: 30, warnings: [] },
    { sequenceOrder: 2, isRouteSample: false, isReturnLeg: false, latitude: 21.029511, longitude: 105.805817, altitudeMeters: 35, forecastTime: "2026-12-01T05:00:00Z", warnings: ["WP2: wind gust 9.5 m/s exceeds threshold."] },
    { sequenceOrder: 1, isRouteSample: true, isReturnLeg: false, sampleOrder: 2, segmentFrom: 1, segmentTo: 2, latitude: 21.029011, longitude: 105.805317, altitudeMeters: 32, warnings: [] },
    { sequenceOrder: 3, isRouteSample: false, isReturnLeg: true, segmentFrom: 2, segmentTo: 1, latitude: 21.028611, longitude: 105.804917, altitudeMeters: 40, warnings: [] },
  ];

  // Matches WP2 (not WP1)
  const wp2Ctx = resolveSpatialIncidentContext({
    type: "PreflightValidation",
    description: "Mandatory checks passed. WP2: wind gust 9.5 m/s exceeds threshold.",
    evidence: {
      stage: "Preflight",
      isValid: true,
      warnings: ["WP2: wind gust 9.5 m/s exceeds threshold."],
      weather: { status: "Available", overallRisk: "Medium", waypoints },
    },
  });
  assert.equal(wp2Ctx.kind, "planned");
  assert.equal(wp2Ctx.label, "Planned location · WP2");
  assert.equal(wp2Ctx.markerBadge, "WP2");
  assert.equal(wp2Ctx.latitude, 21.029511);
  assert.equal(wp2Ctx.longitude, 105.805817);

  // Matches route sample on segment 1-2
  const sampleCtx = resolveSpatialIncidentContext({
    type: "PreflightValidation",
    description: "Route sample 2 on segment 1-2: wind gust 10.1 m/s exceeds threshold.",
    evidence: {
      stage: "Preflight",
      isValid: true,
      warnings: ["Route sample 2 on segment 1-2: wind gust 10.1 m/s exceeds threshold."],
      weather: { status: "Available", overallRisk: "Medium", waypoints },
    },
  });
  assert.equal(sampleCtx.kind, "planned");
  assert.equal(sampleCtx.label, "Planned location · Route sample 2 on segment 1-2");
  assert.equal(sampleCtx.markerBadge, "S2");
  assert.equal(sampleCtx.latitude, 21.029011);

  // Matches Return to WP1 (isReturnLeg: true, NOT outbound WP1)
  const returnCtx = resolveSpatialIncidentContext({
    type: "PreflightValidation",
    description: "Return to WP1: cloud cover 85 % exceeds review threshold.",
    evidence: {
      stage: "Preflight",
      isValid: true,
      warnings: ["Return to WP1: cloud cover 85 % exceeds review threshold."],
      weather: { status: "Available", overallRisk: "Medium", waypoints },
    },
  });
  assert.equal(returnCtx.kind, "planned");
  assert.equal(returnCtx.label, "Planned location · Return to WP1");
  assert.equal(returnCtx.markerBadge, "RTL");
  assert.equal(returnCtx.latitude, 21.028611);

  // Restriction finding matching WP2 via findings[].waypointSequence
  const restrictionCtx = resolveSpatialIncidentContext({
    type: "PreflightValidation",
    description: "Preflight blocked.",
    evidence: {
      stage: "Preflight",
      isValid: false,
      issues: ["Waypoint 2 violates restricted airspace 'NoFly'."],
      findings: [{ geofenceId: "g1", revision: 1, rule: "RestrictedAirspaceIntersection", waypointSequence: 2, reason: "Waypoint 2 violates restricted airspace 'NoFly'." }],
      weather: { status: "Available", overallRisk: "Low", waypoints },
    },
  });
  assert.equal(restrictionCtx.kind, "planned");
  assert.equal(restrictionCtx.label, "Planned location · WP2");
  assert.equal(restrictionCtx.latitude, 21.029511);

  // Unmatched finding MUST NOT default to WP1 even though waypoints[0] exists
  const unmatchedCtx = resolveSpatialIncidentContext({
    type: "PreflightValidation",
    description: "Battery estimate requires operator confirmation before takeoff.",
    evidence: {
      stage: "Preflight",
      isValid: true,
      warnings: ["This remains an uncalibrated endurance estimate."],
      weather: { status: "Available", overallRisk: "Low", waypoints },
    },
  });
  assert.equal(unmatchedCtx.kind, "unavailable");
  assert.equal(unmatchedCtx.label, "Location unavailable");
  assert.equal(unmatchedCtx.reason, "No planned location was recorded for this finding.");

  // Return to WP4 referenced when no return leg exists must NOT accidentally pick outbound WP4 or WP1
  const missingReturnCtx = resolveSpatialIncidentContext({
    type: "PreflightValidation",
    description: "Return to WP1: forecast unavailable.",
    evidence: {
      stage: "Preflight",
      isValid: true,
      warnings: ["Return to WP1: forecast unavailable."],
      weather: { status: "Available", overallRisk: "Unknown", waypoints: [waypoints[0], waypoints[1]] },
    },
  });
  assert.equal(missingReturnCtx.kind, "unavailable");
});

test("spatial context case 4: missing or invalid coordinates return Location unavailable cleanly", () => {
  assert.equal(hasValidCoordinates(null, 106.7), false);
  assert.equal(hasValidCoordinates(95, 106.7), false);
  assert.equal(hasValidCoordinates(10.77, 190), false);
  assert.equal(hasValidCoordinates(10.7769, 106.7009), true);

  const missingTelemetry = resolveSpatialIncidentContext({
    type: "CommunicationLoss",
    latitude: null,
    longitude: null,
    evidence: {},
  });
  assert.equal(missingTelemetry.kind, "unavailable");
  assert.equal(missingTelemetry.label, "Location unavailable");
  assert.equal(missingTelemetry.isPreflight, false);

  const invalidRangeTelemetry = resolveSpatialIncidentContext({
    type: "SpeedExceeded",
    latitude: 999,
    longitude: 106.7,
    evidence: { latitude: 999, longitude: 106.7 },
  });
  assert.equal(invalidRangeTelemetry.kind, "unavailable");

  const missingPreflight = resolveSpatialIncidentContext({
    type: "PreflightValidation",
    description: "WP1: cloud cover 70 % exceeds review threshold.",
    latitude: 10.77,
    longitude: 106.7,
    evidence: {
      stage: "Preflight",
      isValid: true,
      warnings: ["WP1: cloud cover 70 % exceeds review threshold."],
      weather: { status: "Available", overallRisk: "Medium", waypoints: [] },
    },
  });
  assert.equal(missingPreflight.kind, "unavailable");
  assert.equal(missingPreflight.label, "Location unavailable");
  assert.equal(missingPreflight.reason, "No planned location was recorded for this finding.");
});

test("spatial incident UI always renders section, keeps planned markers distinct, and avoids default fallback coordinates", async () => {
  const detailSource = await readFile(new URL("../src/app/portal/incidents/[id]/incident-detail-client.tsx", import.meta.url), "utf8");
  const mapSource = await readFile(new URL("../src/app/portal/incidents/incident-map.tsx", import.meta.url), "utf8");
  const cssSource = await readFile(new URL("../src/app/portal/incidents/[id]/incident-detail.module.css", import.meta.url), "utf8");

  assert.equal(formatCoordinatePair(10.842622, 106.80828), "10.842622° N, 106.808280° E");
  assert.equal(formatCoordinatePair(-33.86882, -151.209296), "33.868820° S, 151.209296° W");

  assert.doesNotMatch(detailSource, /\{hasFix\s*&&\s*<section/);
  assert.match(detailSource, /<section className=\{styles\.spatialPanel\} aria-label="Spatial Incident Context">/);
  assert.match(detailSource, /spatialContext\.kind === "telemetry"/);
  assert.match(detailSource, /spatialContext\.kind === "planned"/);
  assert.match(detailSource, /markerKind="planned-waypoint"/);
  assert.match(detailSource, /showHud=\{false\}/);
  assert.doesNotMatch(detailSource, /positionReadout|LAST KNOWN FIX|<span>LATITUDE<\/span>|<span>LONGITUDE<\/span>/);
  assert.match(detailSource, /GPS SAMPLE TIME/);
  assert.match(detailSource, /RECEIVED BY SYSTEM/);
  assert.match(detailSource, /Evidence details/);
  assert.match(detailSource, /Coordinate reference.*WGS84|WGS84/);
  assert.match(detailSource, /Gateway \/ Source ID/);
  assert.doesNotMatch(detailSource, /GPS FIX AVAILABLE/);
  assert.doesNotMatch(detailSource, /getMission\(/);

  assert.doesNotMatch(mapSource, /DEFAULT_CENTER/);
  assert.match(mapSource, /plannedMarkerShell/);
  assert.match(mapSource, /uav-last-known/);
  assert.match(mapSource, /Location unavailable/);

  assert.doesNotMatch(cssSource, /data-has-fix="false"/);
  assert.match(cssSource, /\.spatialUnavailable/);
  assert.match(cssSource, /\.legendPlanned/);
  assert.match(cssSource, /\.spatialTimestamps b[\s\S]*white-space:\s*normal/);
});

test("incident list puts triage queue first, surfaces primary findings and shares unified spatial context", async () => {
  const listSource = await readFile(new URL("../src/app/portal/incidents/incident-management-client.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(listSource, /API LINK ACTIVE|REGISTRY VOLUME|ACCESS SCOPE|TRIAGE ACTIVE|MITIGATION RECORDED|no flight GPS|PRE-FLIGHT CONTEXT/);
  assert.match(listSource, /priorityFinding/);
  assert.match(listSource, /triageWorkspace/);
  assert.match(listSource, /resolveSpatialIncidentContext/);
  assert.match(listSource, /formatCoordinatePair/);
  assert.match(listSource, /RouteDeviation/);
  assert.match(listSource, /filterPanel[\s\S]*triageWorkspace/);
});

test("incident detail balances evidence and spatial panels across two columns without stretching or losing context", async () => {
  const detailSource = await readFile(new URL("../src/app/portal/incidents/[id]/incident-detail-client.tsx", import.meta.url), "utf8");
  const detailCss = await readFile(new URL("../src/app/portal/incidents/[id]/incident-detail.module.css", import.meta.url), "utf8");
  const mapSource = await readFile(new URL("../src/app/portal/incidents/incident-map.tsx", import.meta.url), "utf8");
  const listCss = await readFile(new URL("../src/app/portal/incidents/incident-management.module.css", import.meta.url), "utf8");

  assert.match(detailSource, /data-has-map=\{hasSpatialMap\}/);
  assert.match(detailSource, /data-layout=\{detailLayout\}/);
  assert.match(detailSource, /<PanelHeader label="Pre-flight validation"/);
  assert.match(detailSource, /label="Spatial incident context"/);
  assert.match(detailSource, /telemetryPanel[\s\S]*spatialPanel[\s\S]*actionPanel/);
  assert.equal((detailSource.match(/size="detail"/g) ?? []).length, 2);

  assert.match(mapSource, /mapStageDetail/);
  assert.match(listCss, /\.mapStageDetail\s*\{\s*height:\s*315px;\s*\}/);

  assert.match(detailCss, /\.telemetryPanel,\s*\.spatialPanel,\s*\.actionPanel[\s\S]*align-self:\s*start;/);
  assert.match(detailCss, /\[data-layout="stacked-left"\]\s+\.spatialPanel\s*\{[\s\S]*grid-row:\s*1\s*\/\s*span\s*2;/);
  assert.match(detailCss, /\[data-layout="band-below"\]\s+\.telemetryPanel\s*\{[\s\S]*grid-column:\s*1\s*\/\s*-1;/);
  assert.match(detailCss, /\[data-layout="no-map-manager"\]\s+\.actionPanel\s*\{[\s\S]*grid-row:\s*1\s*\/\s*span\s*2;/);
  assert.match(detailCss, /\[data-layout="no-map-compact"\]\s+\.spatialPanel\s*\{[\s\S]*grid-column:\s*1\s*\/\s*-1;/);
  assert.match(detailCss, /@media\s*\(max-width:\s*980px\)[\s\S]*grid-template-columns:\s*1fr;/);
});

test("timeline transitions translate system status arrows into clear human phrasing with restrained semantic styling", async () => {
  const detailSource = await readFile(new URL("../src/app/portal/incidents/[id]/incident-detail-client.tsx", import.meta.url), "utf8");
  const detailCss = await readFile(new URL("../src/app/portal/incidents/[id]/incident-detail.module.css", import.meta.url), "utf8");

  const raised = describeIncidentTransition({
    eventType: "Raised",
    fromStatus: "",
    toStatus: "Open",
    changedByName: null,
    notes: "Ground speed reached 17.537 m/s.",
  });
  assert.deepEqual(raised, {
    badgeLabel: "Alert Opened",
    title: "Alert opened automatically",
    summary: "Ground speed reached 17.54 m/s.",
    tone: "raised",
  });

  const recoveredOpen = describeIncidentTransition({
    eventType: "Recovered",
    fromStatus: "Open",
    toStatus: "Open",
    changedByName: null,
    notes: "SpeedExceeded condition recovered for two consecutive telemetry samples.",
  });
  assert.equal(recoveredOpen.badgeLabel, "Recovered");
  assert.equal(recoveredOpen.title, "Telemetry returned to normal · Still needs review");
  assert.equal(recoveredOpen.summary, "Speed Exceeded condition cleared for two consecutive telemetry samples.");
  assert.equal(recoveredOpen.tone, "recovered");

  const recoveredAck = describeIncidentTransition({
    eventType: "Recovered",
    fromStatus: "Acknowledged",
    toStatus: "Acknowledged",
    changedByName: null,
    notes: null,
  });
  assert.equal(recoveredAck.title, "Telemetry returned to normal · Awaiting Manager closure");

  const acked = describeIncidentTransition({
    eventType: "Acknowledged",
    fromStatus: "Open",
    toStatus: "Acknowledged",
    changedByName: "UAV Operator Demo",
    notes: null,
  });
  assert.equal(acked.title, "Acknowledged by UAV Operator Demo");
  assert.equal(acked.tone, "acknowledged");

  const resolved = describeIncidentTransition({
    eventType: "Resolved",
    fromStatus: "Acknowledged",
    toStatus: "Resolved",
    changedByName: "anhduc",
    notes: "Flight path cleared by manager.",
  });
  assert.equal(resolved.title, "Closed & resolved by anhduc");
  assert.equal(resolved.summary, "Flight path cleared by manager.");
  assert.equal(resolved.tone, "resolved");

  assert.equal(describeInitialIncidentTimeline("Open").title, "Alert opened automatically");
  assert.equal(describeInitialIncidentTimeline("Acknowledged", "UAV Operator Demo").title, "Acknowledged by UAV Operator Demo");

  assert.doesNotMatch(detailSource, /Detected →|fromStatus \|\| "Detected"/);
  assert.match(detailSource, /describeIncidentTransition/);
  assert.match(detailSource, /data-status=\{status\}/);
  assert.match(detailCss, /\.timeline_raised/);
  assert.match(detailCss, /\.timeline_recovered/);
  assert.match(detailCss, /\.timelineItem header b[\s\S]*white-space:\s*nowrap;/);
  assert.match(detailCss, /\.actionPanel\[data-status="open"\]/);
});
