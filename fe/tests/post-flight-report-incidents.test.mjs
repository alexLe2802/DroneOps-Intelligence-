import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

function transpileDataUrl(source) {
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return `data:text/javascript;base64,${Buffer.from(js).toString("base64")}`;
}

const incidentDisplayUrl = transpileDataUrl(
  await readFile(new URL("../src/lib/portal/incident-display.ts", import.meta.url), "utf8"),
);
const vietnamTimeUrl = transpileDataUrl(
  await readFile(new URL("../src/lib/portal/vietnam-time.ts", import.meta.url), "utf8"),
);
const debriefIncidentsSource = (
  await readFile(new URL("../src/app/portal/flight-history/[missionId]/debrief-incidents.ts", import.meta.url), "utf8")
)
  .replace('"@/lib/portal/incident-display"', JSON.stringify(incidentDisplayUrl))
  .replace('"@/lib/portal/vietnam-time"', JSON.stringify(vietnamTimeUrl));

const debriefIncidents = await import(transpileDataUrl(debriefIncidentsSource));

function makeIncident(overrides = {}) {
  return {
    id: "inc-1",
    missionId: "mission-1",
    title: "Route deviation detected",
    description: "UAV deviated 14.2 m from planned route.",
    severity: "Low",
    type: "RouteDeviation",
    status: "Open",
    latitude: 10.841,
    longitude: 106.81,
    createdAt: "2026-12-02T09:07:52Z",
    acknowledgedAt: null,
    resolvedAt: null,
    resolutionNotes: null,
    ...overrides,
  };
}

test("groups repeated incident records by type while keeping distinct types separate", () => {
  const incidents = [
    makeIncident({
      id: "inc-route-2",
      type: "RouteDeviation",
      title: "Route deviation detected",
      severity: "Low",
      status: "Open",
      createdAt: "2026-12-02T09:08:54Z",
    }),
    makeIncident({
      id: "inc-route-1",
      type: "RouteDeviation",
      title: "Route deviation detected",
      severity: "Low",
      status: "Open",
      createdAt: "2026-12-02T09:07:52Z",
    }),
    makeIncident({
      id: "inc-preflight-1",
      type: "PreflightValidation",
      title: "Preflight weather advisory",
      severity: "Medium",
      status: "Open",
      createdAt: "2026-12-02T08:56:03Z",
    }),
  ];

  const groups = debriefIncidents.groupPostFlightIncidents(incidents);
  assert.equal(groups.length, 2);
  assert.deepEqual(
    groups.map(g => [g.typeLabel, g.count, g.highestSeverity]),
    [
      ["Pre-flight Validation", 1, "Medium"],
      ["Route Deviation", 2, "Low"],
    ],
  );
  assert.deepEqual(groups[1].items.map(i => i.id), ["inc-route-2", "inc-route-1"]);

  const kpi = debriefIncidents.summarizeIncidentKpi(groups, 3, false);
  assert.deepEqual(kpi, {
    value: "2 types",
    detail: "Pre-flight Validation · Route Deviation ×2",
    tone: "alert",
  });

  const summary = debriefIncidents.formatDebriefIncidentSummary(
    "Flight 'FPTU Campus Afternoon Flight_2/12' ended (Completed) with 16 valid telemetry records and 3 incident(s).",
    groups,
    3,
    false,
  );
  assert.equal(
    summary,
    "Flight 'FPTU Campus Afternoon Flight_2/12' ended (Completed) with 16 valid telemetry records and 2 incident types (3 total records).",
  );

  assert.equal(
    debriefIncidents.formatIncidentOccurrenceWindow("2026-12-02T09:07:52Z", "2026-12-02T09:08:54Z"),
    "16:07:52 – 16:08:54 02/12/2026 (GMT+7)",
  );
});

test("collapses 15 repeated route deviation records into 1 incident type in KPI and summary", () => {
  const repeated = Array.from({ length: 15 }, (_, index) =>
    makeIncident({
      id: `inc-route-${index + 1}`,
      createdAt: `2026-12-02T09:${String(index).padStart(2, "0")}:00Z`,
    }),
  );

  const groups = debriefIncidents.groupPostFlightIncidents(repeated);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].typeLabel, "Route Deviation");
  assert.equal(groups[0].count, 15);
  assert.equal(groups[0].items[0].id, "inc-route-15");
  assert.equal(groups[0].items[14].id, "inc-route-1");

  const kpi = debriefIncidents.summarizeIncidentKpi(groups, 15, false);
  assert.deepEqual(kpi, {
    value: "1 type",
    detail: "Route Deviation ×15",
    tone: "alert",
  });

  const summary = debriefIncidents.formatDebriefIncidentSummary(
    "Flight 'Campus Survey' ended (Completed) with 45 valid telemetry records and 15 incident(s).",
    groups,
    15,
    false,
  );
  assert.equal(
    summary,
    "Flight 'Campus Survey' ended (Completed) with 45 valid telemetry records and 1 incident type (Route Deviation, repeated 15 times).",
  );
});

test("merges mixed severities, titles, and statuses under one normalized type without losing highest severity", () => {
  const mixed = [
    makeIncident({
      id: "inc-1",
      type: "route_deviation",
      title: "Route deviation detected",
      severity: "Low",
      status: "Resolved",
      createdAt: "2026-12-02T09:01:00Z",
    }),
    makeIncident({
      id: "inc-2",
      type: "RouteDeviation",
      title: "Urgent route deviation detected",
      severity: "Critical",
      status: "Open",
      createdAt: "2026-12-02T09:05:00Z",
    }),
    makeIncident({
      id: "inc-3",
      type: "RouteDeviation",
      title: "Route deviation detected",
      severity: "Medium",
      status: "Acknowledged",
      createdAt: "2026-12-02T09:03:00Z",
    }),
  ];

  const [group] = debriefIncidents.groupPostFlightIncidents(mixed);
  assert.equal(group.count, 3);
  assert.equal(group.highestSeverity, "Critical");
  assert.equal(group.hasDistinctTitles, true);
  assert.equal(group.representativeTitle, "Urgent route deviation detected");
  assert.equal(debriefIncidents.formatGroupStatusSummary(group), "1 Open · 1 Ack · 1 Resolved");
});

test("handles unavailable incident source, zero incidents, snapshot mismatch, custom summaries, and KPI overflow cleanly", () => {
  assert.deepEqual(debriefIncidents.summarizeIncidentKpi([], 3, true), {
    value: "Unavailable",
    detail: "3 snapshot records · Types unavailable",
    tone: "unavailable",
  });
  assert.deepEqual(debriefIncidents.summarizeIncidentKpi([], 0, false), {
    value: "0",
    detail: "No incidents recorded",
    tone: "clear",
  });
  assert.deepEqual(debriefIncidents.summarizeIncidentKpi([], 2, false), {
    value: "0",
    detail: "Snapshot recorded 2; none currently linked",
    tone: "warning",
  });

  const manyTypes = debriefIncidents.groupPostFlightIncidents([
    makeIncident({ id: "1", type: "LowBattery", severity: "Critical", createdAt: "2026-12-02T09:04:00Z" }),
    makeIncident({ id: "2", type: "SpeedExceeded", severity: "High", createdAt: "2026-12-02T09:03:00Z" }),
    makeIncident({ id: "3", type: "RouteDeviation", severity: "Medium", createdAt: "2026-12-02T09:02:00Z" }),
    makeIncident({ id: "4", type: "PreflightValidation", severity: "Low", createdAt: "2026-12-02T09:01:00Z" }),
  ]);
  assert.deepEqual(debriefIncidents.summarizeIncidentKpi(manyTypes, 4, false), {
    value: "4 types",
    detail: "Low Battery · Speed Exceeded · Route Deviation +1 more",
    tone: "alert",
  });

  // Preserve custom Manager summary and preserve stored text when source is unavailable or mismatched.
  assert.equal(
    debriefIncidents.formatDebriefIncidentSummary(
      "Manual debrief summary approved by duty manager.",
      manyTypes,
      4,
      false,
    ),
    "Manual debrief summary approved by duty manager.",
  );
  assert.equal(
    debriefIncidents.formatDebriefIncidentSummary(
      "Flight 'X' ended (Completed) with 10 valid telemetry records and 3 incident(s).",
      manyTypes,
      4,
      false,
    ),
    "Flight 'X' ended (Completed) with 10 valid telemetry records and 3 incident(s).",
  );
  assert.equal(
    debriefIncidents.formatDebriefIncidentSummary(
      "Flight 'X' ended (Completed) with 10 valid telemetry records and 4 incident(s).",
      manyTypes,
      4,
      true,
    ),
    "Flight 'X' ended (Completed) with 10 valid telemetry records and 4 incident(s).",
  );
});

test("debrief and flight history components wire grouped incident types instead of raw record counts", async () => {
  const reportClient = await readFile(
    new URL("../src/app/portal/flight-history/[missionId]/post-flight-report-client.tsx", import.meta.url),
    "utf8",
  );
  const historyClient = await readFile(
    new URL("../src/app/portal/flight-history/flight-history-client.tsx", import.meta.url),
    "utf8",
  );
  const analyticsDetails = await readFile(
    new URL("../src/app/portal/analytics-details.tsx", import.meta.url),
    "utf8",
  );

  assert.doesNotMatch(reportClient, /INCIDENT RECORDS/);
  assert.match(reportClient, /INCIDENT TYPES/);
  assert.match(reportClient, /INCIDENT TYPES ENCOUNTERED/);
  assert.match(reportClient, /groupPostFlightIncidents/);
  assert.match(reportClient, /aria-expanded=\{isExpanded\}/);
  assert.match(reportClient, /aria-controls=\{panelId\}/);

  assert.match(historyClient, /INCIDENT RECORDS/);
  assert.match(historyClient, /LOGGED · VIEW TYPES/);
  assert.match(analyticsDetails, /formatIncidentTypeLabel/);
});
