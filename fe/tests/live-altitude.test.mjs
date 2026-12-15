import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/lib/portal/live-altitude.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
});
const { liveAltitude } = await import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"));
const time = "2026-12-15T10:00:00Z";
const now = Date.parse(time);
const sample = {
  isValid: true, isStale: false, sourceTimestamp: time,
  altitudeReference: "Relative", altitudeMeters: -2, altitudeMslMeters: 40,
  downwardDistanceMeters: 1.25, downwardDistanceObservedAt: time,
  altitudeAglMeters: 0, altitudeAglObservedAt: time,
};

test("downward range leads and preserves all three references", () => {
  assert.deepEqual(liveAltitude(sample, now), { sensor: true, primary: 1.25, relative: -2, msl: 40, agl: 0 });
});

test("missing, invalid and old range fall back to fresh zero AGL", () => {
  for (const change of [{ downwardDistanceMeters: null }, { downwardDistanceMeters: NaN },
    { downwardDistanceObservedAt: null }, { downwardDistanceObservedAt: new Date(now - 5001).toISOString() }]) {
    assert.equal(liveAltitude({ ...sample, ...change }, now).primary, 0);
  }
});

test("only explicitly tagged AGL can replace missing terrain telemetry", () => {
  const legacy = { ...sample, downwardDistanceMeters: null, altitudeAglMeters: null, altitudeMeters: 7 };
  assert.equal(liveAltitude(legacy, now).primary, null);
  assert.equal(liveAltitude({ ...legacy, altitudeReference: "MSL" }, now).primary, null);
  assert.equal(liveAltitude({ ...legacy, altitudeReference: "AGL" }, now).primary, 7);
});

test("stale, missing or invalid snapshots clear readings", () => {
  for (const value of [null, { ...sample, isValid: false }, { ...sample, isStale: true }]) {
    assert.equal(liveAltitude(value, now).primary, null);
  }
  assert.equal(liveAltitude(sample, now + 5001).primary, null);
});
