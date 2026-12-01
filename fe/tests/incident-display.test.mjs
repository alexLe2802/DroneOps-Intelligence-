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
  formatSupplementaryTelemetryEntries,
  formatTransitionNotes,
  resolutionNoteTemplatesForType,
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
  assert.match(detailSource, /PRIMARY FINDING[\s\S]*triggerExplanation[\s\S]*TELEMETRY FREEZE-FRAME/);
  assert.doesNotMatch(detailSource, /APPLIED MONITORING RULE/);
  assert.match(detailSource, /RefreshCw/);
  assert.doesNotMatch(detailSource, /DUTY AUTHORITY|AUDIT INTEGRITY|Open Full Validation Results/);
  assert.doesNotMatch(detailSource, /Read-only Access/);
  assert.doesNotMatch(detailSource, /FR-16\.1/);
});
