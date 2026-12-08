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

const authClientUrl = transpileDataUrl(
  await readFile(new URL("../src/lib/auth/client.ts", import.meta.url), "utf8"),
);
const vietnamTimeUrl = transpileDataUrl(
  await readFile(new URL("../src/lib/portal/vietnam-time.ts", import.meta.url), "utf8"),
);
const incidentDisplayUrl = transpileDataUrl(
  await readFile(new URL("../src/lib/portal/incident-display.ts", import.meta.url), "utf8"),
);
const debriefTelemetryUrl = transpileDataUrl(
  await readFile(new URL("../src/app/portal/flight-history/[missionId]/debrief-telemetry.ts", import.meta.url), "utf8"),
);
const portalClientSource = (
  await readFile(new URL("../src/lib/portal/client.ts", import.meta.url), "utf8")
)
  .replace('"@/lib/auth/client"', JSON.stringify(authClientUrl))
  .replace('"./vietnam-time"', JSON.stringify(vietnamTimeUrl));
const portalClientUrl = transpileDataUrl(portalClientSource);

const incidentSpatialSource = (
  await readFile(new URL("../src/lib/portal/incident-spatial.ts", import.meta.url), "utf8")
)
  .replace('"@/app/portal/flight-history/[missionId]/debrief-telemetry"', JSON.stringify(debriefTelemetryUrl))
  .replace('"./client"', JSON.stringify(portalClientUrl))
  .replace('"./incident-display"', JSON.stringify(incidentDisplayUrl))
  .replace('"./vietnam-time"', JSON.stringify(vietnamTimeUrl));

const spatial = await import(transpileDataUrl(incidentSpatialSource));

test("execution route draws the RTL leg without creating another numbered waypoint", () => {
  const waypoints = [
    { sequenceOrder: 2, latitude: 10.9, longitude: 106.8, actionType: "Return" },
    { sequenceOrder: 1, latitude: 10.8, longitude: 106.7 },
  ];
  assert.deepEqual(spatial.extractExecutionRoutePoints({ executionRoute: { waypoints } }), [
    { sequenceOrder: 1, latitude: 10.8, longitude: 106.7 },
    { sequenceOrder: 2, latitude: 10.9, longitude: 106.8 },
    { latitude: 10.8, longitude: 106.7 },
  ]);
});

test("extractPreflightPlannedRoute builds ordered route including RTL endpoint and excludes route samples", () => {
  const route = spatial.extractPreflightPlannedRoute({
    weather: {
      waypoints: [
        { sequenceOrder: 2, isRouteSample: false, isReturnLeg: false, latitude: 10.8414, longitude: 106.8104 },
        { sequenceOrder: 1, isRouteSample: true, isReturnLeg: false, sampleOrder: 1, latitude: 10.8412, longitude: 106.8102 },
        { sequenceOrder: 1, isRouteSample: false, isReturnLeg: false, latitude: 10.8411, longitude: 106.8101 },
        { sequenceOrder: 3, isRouteSample: false, isReturnLeg: false, latitude: 10.8415, longitude: 106.8101 },
        { sequenceOrder: 4, isRouteSample: false, isReturnLeg: true, latitude: 10.8411, longitude: 106.8101 },
      ],
    },
  });

  assert.deepEqual(route, [
    { latitude: 10.8411, longitude: 106.8101, sequenceOrder: 1 },
    { latitude: 10.8414, longitude: 106.8104, sequenceOrder: 2 },
    { latitude: 10.8415, longitude: 106.8101, sequenceOrder: 3 },
    { latitude: 10.8411, longitude: 106.8101 },
  ]);

  assert.deepEqual(spatial.extractPreflightPlannedRoute({ weather: { waypoints: [] } }), []);
});

test("splitTelemetryPlaybackSegments respects trackSegmentIndex and splits disconnected raw playback gaps", () => {
  const withIndices = [
    { latitude: 10.841, longitude: 106.81, altitude: 10, speed: 3, batteryLevel: 90, recordedAt: "2026-12-02T09:00:00Z", trackSegmentIndex: 0 },
    { latitude: 10.842, longitude: 106.811, altitude: 10, speed: 3, batteryLevel: 89, recordedAt: "2026-12-02T09:00:40Z", trackSegmentIndex: 1 },
  ];
  assert.equal(spatial.splitTelemetryPlaybackSegments(withIndices, 25).length, 2);

  const rawPlayback = [
    { latitude: 10.841, longitude: 106.81, altitude: 10, speed: 3, batteryLevel: 90, recordedAt: "2026-12-02T09:00:00Z" },
    { latitude: 10.8412, longitude: 106.8102, altitude: 10, speed: 3, batteryLevel: 89, recordedAt: "2026-12-02T09:00:05Z" },
    { latitude: null, longitude: null, altitude: null, speed: null, batteryLevel: 88, recordedAt: "2026-12-02T09:00:10Z" },
    { latitude: 10.8414, longitude: 106.8104, altitude: 10, speed: 3, batteryLevel: 87, recordedAt: "2026-12-02T09:00:15Z" },
    { latitude: 10.842, longitude: 106.811, altitude: 10, speed: 3, batteryLevel: 86, recordedAt: "2026-12-02T09:01:05Z" },
  ];
  const split = spatial.splitTelemetryPlaybackSegments(rawPlayback, 25);
  assert.equal(split.length, 3);
  assert.equal(split[0].length, 2);
  assert.equal(split[1].length, 1);
  assert.equal(split[2].length, 1);
});

test("fetchIncidentFlightContext uses preflight evidence without extra network calls", async () => {
  let fetchCount = 0;
  const mock = test.mock.method(globalThis, "fetch", async () => {
    fetchCount += 1;
    return Response.json({});
  });
  try {
    const result = await spatial.fetchIncidentFlightContext("mission-1", {
      isPreflight: true,
      evidence: {
        weather: {
          waypoints: [
            { sequenceOrder: 1, isRouteSample: false, isReturnLeg: false, latitude: 10.841, longitude: 106.81 },
            { sequenceOrder: 2, isRouteSample: false, isReturnLeg: false, latitude: 10.842, longitude: 106.811 },
          ],
        },
      },
    });
    assert.equal(fetchCount, 0);
    assert.equal(result.plannedRouteSource, "preflight-evidence");
    assert.equal(result.plannedRoute.length, 2);
    assert.equal(result.flightTrackSegments.length, 0);
  } finally { mock.mock.restore(); }
});

test("fetchIncidentFlightContext loads executionRoute + revision telemetry for completed flights", async () => {
  const urls = [];
  const mock = test.mock.method(globalThis, "fetch", async url => {
    urls.push(String(url));
    if (String(url).endsWith("/flight-history/mission-1/report")) {
      return Response.json({
        reportId: "rep-1",
        missionId: "mission-1",
        generationStatus: "Available",
        telemetryGapThresholdSeconds: 25,
        executionRoute: {
          planHash: "hash",
          startedAt: "2026-12-02T09:07:19Z",
          altitudeReference: "AGL",
          waypoints: [
            { sequenceOrder: 2, latitude: 10.8415, longitude: 106.8104, altitude: 10 },
            { sequenceOrder: 1, latitude: 10.8411, longitude: 106.8101, altitude: 10 },
          ],
        },
      });
    }
    if (String(url).endsWith("/flight-history/mission-1/report/rep-1/telemetry")) {
      return Response.json({
        reportId: "rep-1",
        revision: 1,
        generationStatus: "Available",
        evidenceStatus: "Reconstructed",
        telemetryGapThresholdSeconds: 25,
        samples: [
          { latitude: 10.8411, longitude: 106.8101, recordedAt: "2026-12-02T09:07:20Z", trackSegmentIndex: 0 },
          { latitude: 10.8413, longitude: 106.8103, recordedAt: "2026-12-02T09:07:25Z", trackSegmentIndex: 0 },
        ],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
  try {
    const result = await spatial.fetchIncidentFlightContext("mission-1", {
      isPreflight: false,
      evidence: {},
    });
    assert.deepEqual(urls, [
      "/api/flight-history/mission-1/report",
      "/api/flight-history/mission-1/report/rep-1/telemetry",
    ]);
    assert.equal(result.plannedRouteSource, "execution");
    assert.equal(result.plannedRouteLabel, "Approved execution route");
    assert.deepEqual(result.plannedRoute.map(p => p.sequenceOrder), [1, 2]);
    assert.equal(result.telemetrySource, "report-reconstructed");
    assert.equal(result.telemetryPointCount, 2);
    assert.equal(result.flightTrackSegments.length, 1);
  } finally { mock.mock.restore(); }
});

test("fetchIncidentFlightContext falls back to mission playback & saved mission route when report does not exist", async () => {
  const urls = [];
  const mock = test.mock.method(globalThis, "fetch", async url => {
    urls.push(String(url));
    if (String(url).endsWith("/flight-history/mission-live/report")) {
      return Response.json({ message: "Not queued" }, { status: 404 });
    }
    if (String(url).endsWith("/flight-history/mission-live/telemetry")) {
      return Response.json([
        { latitude: 10.8411, longitude: 106.8101, recordedAt: "2026-12-02T09:07:20Z" },
        { latitude: 10.8412, longitude: 106.8102, recordedAt: "2026-12-02T09:07:25Z" },
      ]);
    }
    if (String(url).endsWith("/missions/mission-live")) {
      return Response.json({
        id: "mission-live",
        name: "Live Mission",
        status: "In Progress",
        waypoints: [
          { sequenceOrder: 1, latitude: 10.8411, longitude: 106.8101, actionType: "Takeoff" },
          { sequenceOrder: 2, latitude: 10.8415, longitude: 106.8105, actionType: "Return" },
        ],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
  try {
    const result = await spatial.fetchIncidentFlightContext("mission-live", {
      isPreflight: false,
      evidence: {},
    });
    assert.equal(urls.some(u => u.includes("/missions/my")), false);
    assert.equal(result.plannedRouteSource, "saved-mission");
    assert.equal(result.plannedRouteLabel, "Planned mission route");
    assert.equal(result.plannedRoute.length, 3);
    assert.equal(result.telemetrySource, "mission-playback");
    assert.equal(result.telemetryPointCount, 2);
  } finally { mock.mock.restore(); }
});

test("incident map and detail/list clients wire planned route and recorded flight path layers", async () => {
  const mapSource = await readFile(new URL("../src/app/portal/incidents/incident-map.tsx", import.meta.url), "utf8");
  const detailSource = await readFile(new URL("../src/app/portal/incidents/[id]/incident-detail-client.tsx", import.meta.url), "utf8");
  const listSource = await readFile(new URL("../src/app/portal/incidents/incident-management-client.tsx", import.meta.url), "utf8");

  assert.match(mapSource, /plannedRoute/);
  assert.match(mapSource, /flightTrackSegments/);
  assert.match(mapSource, /corridorRadiusMeters/);
  assert.match(mapSource, /deviationOffset/);
  assert.match(mapSource, /routeCorridorPane/);
  assert.match(mapSource, /lastFittedKeyRef/);
  assert.match(mapSource, /L\.polyline\(plannedCoords, plannedRouteStyle\)/);
  assert.match(mapSource, /waypointIcon\(L, index \+ 1\)/);
  assert.match(mapSource, /L\.polyline\(segmentCoords, recordedTrackStyle\)/);
  assert.match(mapSource, /FLIGHT START/);
  assert.match(mapSource, /FLIGHT END[\s\S]*#dc2626|#dc2626[\s\S]*FLIGHT END/);
  assert.match(mapSource, /fitBounds/);

  assert.match(detailSource, /fetchIncidentFlightContext/);
  assert.match(detailSource, /buildIncidentDeviationOverlay/);
  assert.doesNotMatch(detailSource, /spatialRouteLegend|Allowed corridor|Trigger offset|Approved execution route|Flight start|Flight end/);
  assert.match(detailSource, /flightTrackSegments=\{activeFlightSpatial\.flightTrackSegments\}/);

  assert.match(listSource, /fetchIncidentFlightContext/);
  assert.match(listSource, /buildIncidentDeviationOverlay/);
  assert.doesNotMatch(listSource, /inspectorRouteLegend|Recorded path|Allowed corridor|Trigger offset/);
});

test("route deviation projection, metric corridor capsules, and overlay builder handle real mission geometry", () => {
  const planned = [
    { sequenceOrder: 1, latitude: 10.841061, longitude: 106.810293 },
    { sequenceOrder: 2, latitude: 10.841193, longitude: 106.810403 },
    { sequenceOrder: 3, latitude: 10.841343, longitude: 106.810282 },
    { sequenceOrder: 4, latitude: 10.841325, longitude: 106.810092 },
  ];

  const evidence = {
    appliedRule: "MissionRouteDeviation",
    threshold: 10,
    ruleDetails: {
      deviationMeters: 12.93,
      nearestSegmentFrom: 1,
      nearestSegmentTo: 2,
    },
  };

  const overlay = spatial.buildIncidentDeviationOverlay({
    type: "RouteDeviation",
    evidence,
    threshold: 10,
    latitude: 10.841171,
    longitude: 106.8102317,
    plannedRoute: planned,
    plannedRouteSource: "execution",
  });
  assert.equal(overlay.isRouteDeviation, true);
  assert.equal(overlay.corridorRadiusMeters, 10);
  assert.ok(overlay.deviationOffset);
  assert.equal(overlay.deviationOffset.distanceMeters, 12.93);
  assert.equal(overlay.deviationOffset.segmentLabel, "WP1–WP2");

  const projection = spatial.computeRouteDeviationProjection(10.841171, 106.8102317, planned, { from: 1, to: 2 });
  assert.ok(projection);
  assert.ok(Math.abs(projection.distanceMeters - 12.93) < 0.2);

  const corridor = spatial.buildRouteCorridorSegmentPolygons(planned, 10);
  assert.equal(corridor.length, 3);
  assert.ok(corridor.every(ring => ring.length >= 16));
  assert.deepEqual(spatial.buildRouteCorridorSegmentPolygons(planned, 0), []);

  // Guard against drawing a bogus connector if saved-mission route was later edited far away.
  const modifiedOverlay = spatial.buildIncidentDeviationOverlay({
    type: "RouteDeviation",
    evidence,
    threshold: 10,
    latitude: 10.841171,
    longitude: 106.8102317,
    plannedRoute: [
      { sequenceOrder: 1, latitude: 10.85, longitude: 106.82 },
      { sequenceOrder: 2, latitude: 10.851, longitude: 106.821 },
    ],
    plannedRouteSource: "saved-mission",
  });
  assert.equal(modifiedOverlay.deviationOffset, null);

  // Non-route-deviation incidents omit corridor and offset.
  const batteryOverlay = spatial.buildIncidentDeviationOverlay({
    type: "LowBattery",
    evidence: { appliedRule: "LowBattery", threshold: 20 },
    threshold: 20,
    latitude: 10.841171,
    longitude: 106.8102317,
    plannedRoute: planned,
    plannedRouteSource: "execution",
  });
  assert.equal(batteryOverlay.isRouteDeviation, false);
  assert.equal(batteryOverlay.corridorRadiusMeters, null);
  assert.equal(batteryOverlay.deviationOffset, null);
});
