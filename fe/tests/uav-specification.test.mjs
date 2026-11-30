import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const compile = source => `data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText).toString("base64")}`;
const specification = await import(compile(await readFile(new URL("../src/lib/uav-specification.ts", import.meta.url), "utf8")));

const valid = {
  code: "UAV-01", name: "Survey", manufacturer: null, model: null, serialNumber: null,
  weightKg: 6,
  batteryType: null, batteryCapacityMah: 5000, batteryVoltage: 22.8, batteryCellCount: 6,
  maxFlightTimeMinutes: 40, maxRangeKm: 12, maxSpeedKmh: 70, maxWindSpeedMps: 10,
  maxOperatingAltitudeMeters: 5000, purchaseDate: null,
};

test("blank optional numbers become null", () => {
  assert.equal(specification.optionalNumber(""), null);
  assert.equal(specification.optionalNumber("  "), null);
  assert.equal(specification.optionalNumber("12.5"), 12.5);
});

test("valid UAV specifications pass client validation", () => {
  assert.equal(specification.uavSpecificationError(valid), null);
});

test("weight is required in kilograms with a minimum of one gram", () => {
  for (const weightKg of [null, 0, -1, NaN, 0.0001])
    assert.match(specification.uavSpecificationError({ ...valid, weightKg }), /weight/i);
  assert.equal(specification.uavSpecificationError({ ...valid, weightKg: 0.001 }), null);
});

test("battery integer and cell limits match the backend contract", () => {
  assert.match(specification.uavSpecificationError({ ...valid, batteryCellCount: 101 }), /1 to 100/i);
  assert.match(specification.uavSpecificationError({ ...valid, batteryCapacityMah: 5000.5 }), /whole number/i);
});
