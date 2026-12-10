import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

async function loadTsModule(relativeUrl) {
  const source = await readFile(new URL(relativeUrl, import.meta.url), "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(transpiled).toString("base64")}`);
}

const debrief = await loadTsModule("../src/app/portal/flight-history/[missionId]/debrief-telemetry.ts");

function makeSample(index, overrides = {}) {
  const sec = String(index).padStart(2, "0");
  return {
    recordedAt: `2026-12-01T09:58:${sec}Z`,
    latitude: 10.841 + index * 0.0001,
    longitude: 106.810 + index * 0.0001,
    altitude: 20 + index,
    speed: 4.5,
    batteryLevel: 85 - index,
    ...overrides,
  };
}

test("API client executes GET /api/flight-history/{missionId}/report/{reportId}/telemetry and forwards AbortSignal", async () => {
  const compile = code => {
    const out = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
    return `data:text/javascript;base64,${Buffer.from(out).toString("base64")}`;
  };
  const authUrl = compile(await readFile(new URL("../src/lib/auth/client.ts", import.meta.url), "utf8"));
  const clientUrl = compile((await readFile(new URL("../src/lib/portal/client.ts", import.meta.url), "utf8")).replace('"@/lib/auth/client"', JSON.stringify(authUrl)));
  const client = await import(clientUrl);

  const payload = {
    reportId: "report-id",
    revision: 1,
    generationStatus: "Available",
    coveredTelemetryFrom: "2026-12-01T09:58:00Z",
    coveredTelemetryThrough: "2026-12-01T09:58:06Z",
    totalTelemetryRecords: 7,
    evidenceStatus: "Exact",
    unavailableReason: null,
    samples: Array.from({ length: 7 }, (_, i) => makeSample(i)),
  };

  const controller = new AbortController();
  const seen = [];
  const mock = test.mock.method(globalThis, "fetch", async (url, options = {}) => {
    seen.push({ url: String(url), method: options.method ?? "GET", signal: options.signal ?? null });
    return Response.json(payload);
  });
  try {
    const result = await client.getPostFlightReportTelemetry("mission-1", "report-id", controller.signal);
    assert.equal(result.reportId, "report-id");
    assert.equal(result.samples.length, 7);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "/api/flight-history/mission-1/report/report-id/telemetry");
    assert.equal(seen[0].method, "GET");
    assert.equal(seen[0].signal, controller.signal);
  } finally { mock.mock.restore(); }
});

test("proxy allowlist and API client target the revision-specific report telemetry endpoint", async () => {
  const routeSource = await readFile(new URL("../src/app/api/[...path]/route.ts", import.meta.url), "utf8");
  const clientSource = await readFile(new URL("../src/lib/portal/client.ts", import.meta.url), "utf8");
  const reportClientSource = await readFile(
    new URL("../src/app/portal/flight-history/[missionId]/post-flight-report-client.tsx", import.meta.url),
    "utf8",
  );
  const mapSource = await readFile(
    new URL("../src/app/portal/flight-history/[missionId]/flight-path-map.tsx", import.meta.url),
    "utf8",
  );

  const declaration = routeSource.split("\n").find(line => line.startsWith("const allowed = "));
  const allowed = Function(`${declaration} return allowed;`)();
  const missionId = "29b1aaff-9fba-4b06-9ed2-7f74d9edeb72";
  const reportId = "c6f83966-85bf-4c2d-97a9-22be6f4fa280";

  assert.equal(allowed.test(`flight-history/${missionId}/report/${reportId}/telemetry`), true);
  assert.equal(allowed.test(`flight-history/${missionId}/report/not-a-guid/telemetry`), false);
  assert.equal(allowed.test(`flight-history/${missionId}/report/${reportId}/telemetry/extra`), false);

  assert.match(clientSource, /getPostFlightReportTelemetry\([\s\S]*\/flight-history\/\$\{encodeURIComponent\(missionId\)\}\/report\/\$\{encodeURIComponent\(reportId\)\}\/telemetry/);
  assert.match(reportClientSource, /getPostFlightReportTelemetry/);
  assert.doesNotMatch(reportClientSource, /getFlightTelemetry|RECENT TELEMETRY SAMPLES|Plan hash|REPORT ID/);
  assert.match(reportClientSource, /summaryPanel[\s\S]*safetyCallout[\s\S]*mapPanel[\s\S]*telemetryPanel/);
  assert.match(reportClientSource, /waypointsDisclosure/);
  assert.match(reportClientSource, /FlightPathMap\s+telemetry=\{samples\}[\s\S]*planned=\{activeExecutionRoute\}/);
  assert.match(reportClientSource, /useState\(false\)[\s\S]*showAllSamples/);
  assert.match(reportClientSource, /Telemetry Evidence/);
  assert.match(reportClientSource, /aria-expanded=\{evidenceExpanded\}/);
  assert.match(mapSource, /hasValidTelemetryCoordinates/);
  assert.match(mapSource, /buildTelemetryTrackSegments/);

  assert.equal(debrief.classifySafetyEvaluationTone("HIGH RISK: Critical incidents."), "danger");
  assert.equal(debrief.classifySafetyEvaluationTone("MEDIUM RISK advisory"), "warning");
  assert.equal(debrief.classifySafetyEvaluationTone("LOW RISK"), "ok");
  assert.equal(debrief.classifySafetyEvaluationTone(null), "neutral");
});

test("exact 7-sample report revision exposes all 7 rows without truncation and clearly attributes current snapshot", () => {
  const samples = Array.from({ length: 7 }, (_, i) => makeSample(i));
  const loading = debrief.createLoadingTelemetryState("rev-1-id");
  const ready = debrief.applyTelemetryEvidenceSuccess(loading, {
    reportId: "rev-1-id",
    revision: 1,
    generationStatus: "Available",
    coveredTelemetryFrom: "2026-12-01T09:58:00Z",
    coveredTelemetryThrough: "2026-12-01T09:58:06Z",
    totalTelemetryRecords: 7,
    evidenceStatus: "Exact",
    unavailableReason: null,
    samples,
  });

  const selected = debrief.selectReportTelemetrySamples(ready, "rev-1-id");
  assert.equal(selected.length, 7);

  const tableView = debrief.sliceReportTelemetryRows(selected, false);
  assert.equal(tableView.rows.length, 7);
  assert.equal(tableView.totalCount, 7);
  assert.equal(tableView.hasMore, false);
  assert.equal(tableView.isPreviewTruncated, false);
  assert.equal(tableView.summaryText, "Showing all 7 report samples");

  const provenance = debrief.describeTelemetryEvidenceProvenance(ready, "rev-1-id", 1);
  assert.equal(provenance.kind, "exact");
  assert.match(provenance.headline, /Exact samples used for Revision 1/);
  assert.match(provenance.detail, /currently being viewed/);
});

test("reports with more than 8 samples show 'Showing 8 of N report samples' initially and expand remaining rows", () => {
  const samples = Array.from({ length: 14 }, (_, i) => makeSample(i));
  const ready = debrief.applyTelemetryEvidenceSuccess(debrief.createLoadingTelemetryState("rev-2-id"), {
    reportId: "rev-2-id",
    revision: 2,
    generationStatus: "Available",
    coveredTelemetryFrom: "2026-12-01T09:58:00Z",
    coveredTelemetryThrough: "2026-12-01T09:58:13Z",
    totalTelemetryRecords: 14,
    evidenceStatus: "Exact",
    unavailableReason: null,
    samples,
  });

  const selected = debrief.selectReportTelemetrySamples(ready, "rev-2-id");
  const collapsed = debrief.sliceReportTelemetryRows(selected, false);
  assert.equal(collapsed.rows.length, 8);
  assert.equal(collapsed.hasMore, true);
  assert.equal(collapsed.isPreviewTruncated, true);
  assert.equal(collapsed.summaryText, "Showing 8 of 14 report samples");
  assert.equal(collapsed.rows[0].recordedAt, samples[0].recordedAt);
  assert.equal(collapsed.rows[7].recordedAt, samples[7].recordedAt);

  const expanded = debrief.sliceReportTelemetryRows(selected, true);
  assert.equal(expanded.rows.length, 14);
  assert.equal(expanded.isPreviewTruncated, false);
  assert.equal(expanded.summaryText, "Showing all 14 report samples");
  assert.equal(expanded.rows[13].recordedAt, samples[13].recordedAt);
});

test("reconstructed evidence explains how recorded samples were matched to the report", () => {
  const samples = Array.from({ length: 5 }, (_, i) => makeSample(i));
  const ready = debrief.applyTelemetryEvidenceSuccess(debrief.createLoadingTelemetryState("legacy-rev-1"), {
    reportId: "legacy-rev-1",
    revision: 1,
    generationStatus: "Outdated",
    coveredTelemetryFrom: "2026-11-28T08:00:00Z",
    coveredTelemetryThrough: "2026-11-28T08:04:00Z",
    totalTelemetryRecords: 5,
    evidenceStatus: "Reconstructed",
    unavailableReason: null,
    samples,
  });

  const provenance = debrief.describeTelemetryEvidenceProvenance(ready, "legacy-rev-1", 1);
  assert.equal(provenance.kind, "reconstructed");
  assert.equal(provenance.badge, "RECONSTRUCTED");
  assert.equal(provenance.headline, "Telemetry matched to Revision 1");
  assert.equal(
    provenance.detail,
    "The system found 5 recorded telemetry samples in the report's original time range, matching the saved total. This report saved only the total count of samples used.",
  );
  assert.equal(debrief.selectReportTelemetrySamples(ready, "legacy-rev-1").length, 5);
});

test("unavailable evidence surfaces specific missing-evidence reasons and withholds telemetry samples", () => {
  for (const [reasonCode, expectedFragment] of [
    ["ReportNotReady", /still queued, generating/i],
    ["SnapshotIncomplete", /stored sample snapshot.*incomplete/i],
    ["LegacyEvidenceUnverifiable", /older report revision lacks stored sample IDs/i],
  ]) {
    const ready = debrief.applyTelemetryEvidenceSuccess(debrief.createLoadingTelemetryState("unavail-id"), {
      reportId: "unavail-id",
      revision: 3,
      generationStatus: reasonCode === "ReportNotReady" ? "Queued" : "Available",
      coveredTelemetryFrom: null,
      coveredTelemetryThrough: null,
      totalTelemetryRecords: reasonCode === "ReportNotReady" ? 0 : 7,
      evidenceStatus: "Unavailable",
      unavailableReason: reasonCode,
      samples: reasonCode === "SnapshotIncomplete" ? [makeSample(0)] : [],
    });

    assert.deepEqual(debrief.selectReportTelemetrySamples(ready, "unavail-id"), []);
    const provenance = debrief.describeTelemetryEvidenceProvenance(ready, "unavail-id", 3);
    assert.equal(provenance.kind, "unavailable");
    assert.equal(provenance.reasonCode, reasonCode);
    assert.match(provenance.detail, expectedFragment);
    assert.match(provenance.detail, /never substituted with mission-wide playback/i);
  }
});

test("null coordinates and null telemetry fields are preserved as missing data instead of coerced to zero", () => {
  const nullBoth = makeSample(0, { latitude: null, longitude: null, altitude: null, speed: null, batteryLevel: null, recordedAt: null });
  const partialLat = makeSample(1, { latitude: 10.84103, longitude: null, altitude: 0, speed: 0, batteryLevel: 0 });
  const validZero = makeSample(2, { latitude: 0, longitude: 0 });

  assert.equal(debrief.hasValidTelemetryCoordinates(nullBoth), false);
  assert.equal(debrief.hasValidTelemetryCoordinates(partialLat), false);
  assert.equal(debrief.hasValidTelemetryCoordinates(validZero), true);

  assert.deepEqual(debrief.formatSampleCoordinatePair(nullBoth), { text: "N/A", isMissing: true });
  assert.deepEqual(debrief.formatSampleCoordinatePair(partialLat), { text: "10.84103, N/A", isMissing: true });
  assert.deepEqual(debrief.formatSampleCoordinatePair(validZero), { text: "0.00000, 0.00000", isMissing: false });
});

test("switching reportId or regenerating clears prior revision evidence and rejects stale late responses", () => {
  const rev1Samples = Array.from({ length: 7 }, (_, i) => makeSample(i));
  const rev2Samples = Array.from({ length: 9 }, (_, i) => makeSample(i + 20));

  const rev1Ready = debrief.applyTelemetryEvidenceSuccess(debrief.createLoadingTelemetryState("rev-1"), {
    reportId: "rev-1",
    revision: 1,
    generationStatus: "Outdated",
    coveredTelemetryFrom: "2026-12-01T09:58:00Z",
    coveredTelemetryThrough: "2026-12-01T09:58:06Z",
    totalTelemetryRecords: 7,
    evidenceStatus: "Exact",
    unavailableReason: null,
    samples: rev1Samples,
  });
  assert.equal(debrief.selectReportTelemetrySamples(rev1Ready, "rev-1").length, 7);

  // Switch to rev-2 immediately discards rev-1 data.
  const switching = debrief.createLoadingTelemetryState("rev-2");
  assert.deepEqual(debrief.selectReportTelemetrySamples(rev1Ready, "rev-2"), []);
  assert.deepEqual(debrief.selectReportTelemetrySamples(switching, "rev-2"), []);
  assert.equal(debrief.describeTelemetryEvidenceProvenance(switching, "rev-2", 2).kind, "loading");

  // Late response for rev-1 cannot overwrite active rev-2 state.
  const afterLateRev1 = debrief.applyTelemetryEvidenceSuccess(switching, {
    reportId: "rev-1",
    revision: 1,
    generationStatus: "Available",
    coveredTelemetryFrom: null,
    coveredTelemetryThrough: null,
    totalTelemetryRecords: 7,
    evidenceStatus: "Exact",
    unavailableReason: null,
    samples: rev1Samples,
  });
  assert.equal(afterLateRev1.status, "loading");
  assert.deepEqual(debrief.selectReportTelemetrySamples(afterLateRev1, "rev-2"), []);

  // Late failure for rev-1 cannot mark active rev-2 as failed.
  const afterLateError = debrief.applyTelemetryEvidenceError(afterLateRev1, "rev-1");
  assert.equal(afterLateError.status, "loading");

  // Valid rev-2 response lands cleanly.
  const rev2Ready = debrief.applyTelemetryEvidenceSuccess(afterLateError, {
    reportId: "rev-2",
    revision: 2,
    generationStatus: "Available",
    coveredTelemetryFrom: "2026-12-01T09:58:20Z",
    coveredTelemetryThrough: "2026-12-01T09:58:28Z",
    totalTelemetryRecords: 9,
    evidenceStatus: "Exact",
    unavailableReason: null,
    samples: rev2Samples,
  });
  assert.equal(debrief.selectReportTelemetrySamples(rev2Ready, "rev-2").length, 9);
  assert.equal(debrief.sliceReportTelemetryRows(debrief.selectReportTelemetrySamples(rev2Ready, "rev-2"), false).summaryText, "Showing 8 of 9 report samples");

  const updatedRevisions = debrief.mergeQueuedReportRevision(
    [
      { reportId: "rev-3", revision: 3, isCurrent: true },
      { reportId: "rev-2", revision: 2, isCurrent: false },
    ],
    { reportId: "rev-4", revision: 4, isCurrent: true },
  );
  assert.deepEqual(
    updatedRevisions.map(item => [item.reportId, item.isCurrent]),
    [["rev-4", true], ["rev-3", false], ["rev-2", false]],
  );
});

test("buildTelemetryTrackSegments splits discontinuous tracks by trackSegmentIndex and preserves contiguous legacy tracks", () => {
  const segmented = [
    makeSample(0, { trackSegmentIndex: 0 }),
    makeSample(1, { trackSegmentIndex: 0 }),
    makeSample(2, { latitude: null, longitude: null, trackSegmentIndex: null }),
    makeSample(3, { trackSegmentIndex: 1 }),
    makeSample(4, { trackSegmentIndex: 2 }),
  ];
  const segments = debrief.buildTelemetryTrackSegments(segmented);
  assert.equal(segments.length, 3);
  assert.deepEqual(segments.map(group => group.map(item => item.recordedAt)), [
    [segmented[0].recordedAt, segmented[1].recordedAt],
    [segmented[3].recordedAt],
    [segmented[4].recordedAt],
  ]);

  const legacy = [
    makeSample(0),
    makeSample(1, { latitude: null, longitude: null }),
    makeSample(2),
  ];
  const legacySegments = debrief.buildTelemetryTrackSegments(legacy);
  assert.equal(legacySegments.length, 1);
  assert.equal(legacySegments[0].length, 2);
});
