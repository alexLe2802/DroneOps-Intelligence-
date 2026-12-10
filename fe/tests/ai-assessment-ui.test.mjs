import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../src/app/portal/ai-assessment/ai-assessment-client.tsx", import.meta.url), "utf8");

test("assessment history can select and render a previous run", () => {
  assert.match(source, /setActiveAssessmentId\(item\.id\)/);
  assert.match(source, /aria-pressed=/);
  assert.match(source, /planHistory\?\.find\(item => item\.id === activeAssessmentId\)/);
});

test("historical evidence links to authorized flight and incident routes", () => {
  assert.match(source, /\/portal\/flight-history\/\$\{encodeURIComponent\(flight\.missionId\)\}/);
  assert.match(source, /\/portal\/incidents\/\$\{encodeURIComponent\(incident\.id\)\}/);
  assert.match(source, /RECORDED HISTORICAL EVIDENCE/);
  assert.match(source, /incidentTypeById\.get\(incidentId\)/);
  assert.match(source, /Incident \$\{String\(index \+ 1\)\.padStart\(2, "0"\)\}/);
  assert.doesNotMatch(source, /Incident patterns on similar flights/);
  assert.doesNotMatch(source, />\{incidentId\}<\/Link>/);
});

test("no-match and generated advice states do not imply approval or zero risk", () => {
  assert.match(source, /No historical evidence/);
  assert.match(source, /does not mean zero risk/i);
  assert.match(source, /Operational approval remains a separate step/);
  assert.doesNotMatch(source, /confidence/i);
});

test("provider retry preserves already loaded assessment history", () => {
  assert.match(source, /RETRY ASSESSMENT/);
  const generateCatch = source.slice(source.indexOf("} catch (reason) {", source.indexOf("async function generate")), source.indexOf("} finally", source.indexOf("async function generate")));
  assert.doesNotMatch(generateCatch, /setItems\(\[\]\)/);
  assert.match(source, /Previously loaded evidence remains available below/);
});

test("assessment request is blocked for incomplete plans and pending proposals require an explicit selection", () => {
  assert.match(source, /assessmentReadiness/);
  assert.match(source, /!readiness\.ready/);
  assert.match(source, /Pending proposal/);
  assert.match(source, /proposalSelection === pending.id/);
  assert.match(source, /updateRequestId: proposal\?\.id/);
});

test("feature provenance renders captured features and handles older reports", () => {
  assert.ok(source.includes("flight.usedFeatures?.length"));
  assert.doesNotMatch(source, /Features excluded as missing/);
});

test("redesigned workspace uses side-by-side comparison maps, exposes recovery policy, quick validation and run diff", async () => {
  const mapSource = await readFile(new URL("../src/app/portal/ai-assessment/comparison-map.tsx", import.meta.url), "utf8");
  const liveBatterySource = await readFile(new URL("../src/app/portal/ai-assessment/live-battery.tsx", import.meta.url), "utf8");
  const authClientSource = await readFile(new URL("../src/lib/auth/client.ts", import.meta.url), "utf8");
  assert.match(source, /<ComparisonMap[\s\S]*planned=\{flight\.plannedRoute \?\? \[\]\}[\s\S]*recorded=\{flight\.recordedRoute \?\? \[\]\}/);
  assert.match(mapSource, /L\.latLngBounds/);
  assert.match(source, /recoveryPolicy/);
  assert.match(source, /validateMission/);
  assert.match(source, /Compare with previous run/);
  assert.match(source, /formatIncidentType/);
  assert.match(source, /new AbortController\(\)/);
  assert.match(source, /SESSION EXPIRED/);
  assert.match(source, /canQuickValidate = needsValidationRefresh && Boolean\(actions\?\.validate\)/);
  assert.match(source, /!isTerminalMission/);
  assert.match(source, /MAX_VISIBLE_INCIDENTS/);
  assert.match(liveBatterySource, /status === 401/);
  assert.match(liveBatterySource, /stoppedForAuth = true/);
  assert.match(authClientSource, /response\.status === 401/);
});
