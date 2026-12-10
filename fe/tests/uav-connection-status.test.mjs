import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const helperSource = await readFile(
  new URL("../src/app/portal/uav/uav-connection-status.ts", import.meta.url),
  "utf8",
);
const compiled = ts.transpileModule(helperSource, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
  },
}).outputText;
const helperUrl = `data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`;
const { resolveUavConnectionStatus, uavConnectionTooltip } = await import(helperUrl);

function makeConnection(overrides = {}) {
  return {
    id: "conn-1",
    uavId: "uav-1",
    missionId: null,
    createdAt: "2026-12-10T10:00:00Z",
    codeExpiresAt: "2026-12-10T10:05:00Z",
    expiresAt: "2026-12-10T22:00:00Z",
    hardwareIdentity: "UID64-0123456789ABCDEF",
    pairedAt: "2026-12-10T10:01:00Z",
    lastGatewayAt: "2026-12-10T10:02:00Z",
    lastSampleAt: "2026-12-10T10:02:00Z",
    revokedAt: null,
    gatewayName: "jetson-1",
    systemId: 1,
    componentId: 1,
    gatewayTransport: "WebSocket",
    status: "ReceivingTelemetry",
    ...overrides,
  };
}

test("returns never_connected when UAV has no stored UID binding and no session with UID", () => {
  const result = resolveUavConnectionStatus(
    "uav-new",
    [{ uavId: "uav-other", hardwareIdentity: "UID64-1111111111111111", boundAt: "2026-12-01T00:00:00Z" }],
    [makeConnection({ uavId: "uav-new", hardwareIdentity: null, status: "AwaitingGateway", pairedAt: null })],
  );
  assert.deepEqual(result, {
    state: "never_connected",
    label: "Never connected",
    hardwareIdentity: null,
  });
  assert.match(uavConnectionTooltip(result), /never been connected/i);
});

test("returns not_connected when UAV has stored UID in DB but is not currently receiving telemetry", () => {
  const bindings = [
    { uavId: "uav-1", hardwareIdentity: "UID64-0123456789ABCDEF", boundAt: "2026-12-01T00:00:00Z" },
  ];

  for (const status of ["Offline", "Revoked", "Expired", "AwaitingGateway", "PairingExpired", "GatewayConnected"]) {
    const result = resolveUavConnectionStatus("uav-1", bindings, [makeConnection({ status })]);
    assert.deepEqual(
      result,
      {
        state: "not_connected",
        label: "Not connected",
        hardwareIdentity: "UID64-0123456789ABCDEF",
      },
      `Expected not_connected for status ${status}`,
    );
  }

  const noSessions = resolveUavConnectionStatus("uav-1", bindings, []);
  assert.equal(noSessions.state, "not_connected");
  assert.equal(noSessions.label, "Not connected");
  assert.match(uavConnectionTooltip(noSessions), /UID64-0123456789ABCDEF/);
});

test("returns connected when UAV has an active ReceivingTelemetry session", () => {
  const bindings = [
    { uavId: "uav-1", hardwareIdentity: "UID64-0123456789ABCDEF", boundAt: "2026-12-01T00:00:00Z" },
  ];
  const connections = [
    makeConnection({ id: "old", status: "Revoked" }),
    makeConnection({ id: "live", status: "ReceivingTelemetry" }),
  ];

  const result = resolveUavConnectionStatus("uav-1", bindings, connections);
  assert.deepEqual(result, {
    state: "connected",
    label: "Connected",
    hardwareIdentity: "UID64-0123456789ABCDEF",
  });
  assert.match(uavConnectionTooltip(result), /Receiving live telemetry/i);
});

test("My UAVs page and stylesheet wire all three connection badge states", async () => {
  const [clientSource, cssSource] = await Promise.all([
    readFile(new URL("../src/app/portal/uav/uav-client.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/app/portal/dashboard.css", import.meta.url), "utf8"),
  ]);

  assert.match(clientSource, /getDroneBindings/);
  assert.match(clientSource, /getDroneConnections/);
  assert.match(clientSource, /resolveUavConnectionStatus/);
  assert.match(clientSource, /uav-connection-\$\{connection\.state\}/);
  assert.match(cssSource, /\.uav-connection-never_connected\b/);
  assert.match(cssSource, /\.uav-connection-not_connected\b/);
  assert.match(cssSource, /\.uav-connection-connected\b/);
});
