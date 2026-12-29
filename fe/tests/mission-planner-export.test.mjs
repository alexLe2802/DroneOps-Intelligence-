import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('../src/lib/portal/mission-planner-export.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
const {
  resolveMissionHome,
  formatMissionPlannerHome,
  formatMissionPlannerHomeCommand,
  buildQgcWaypoints,
  buildQgcPlan,
  serializeQgcPlan,
  buildWaypointsFilename,
  buildPlanFilename,
} = await import('data:text/javascript;base64,' + Buffer.from(compiled).toString('base64'));

function parseRows(text) {
  const lines = text.trim().split('\n');
  assert.equal(lines[0], 'QGC WPL 110');
  return lines.slice(1).map(line => line.split('\t'));
}

test('resolveMissionHome always uses waypoint 1 coordinates as Home and preserves matching MSL altitude', () => {
  const withDifferentPlanned = [
    {
      sequenceOrder: 2,
      latitude: 10.85,
      longitude: 106.75,
      altitude: 30,
      actionType: 'FlyThrough',
    },
    {
      sequenceOrder: 1,
      latitude: 10.84,
      longitude: 106.74,
      altitude: 20,
      actionType: 'TakeOff',
      navigation: { plannedHome: { latitude: 10.839, longitude: 106.739, altitudeMslMeters: 15 } },
    },
  ];
  const resolved = resolveMissionHome(withDifferentPlanned);
  assert.equal(resolved.source, 'firstWaypoint');
  assert.equal(resolved.latitude, 10.84);
  assert.equal(resolved.longitude, 106.74);
  assert.equal(resolved.altitudeMslMeters, null);
  assert.equal(formatMissionPlannerHome(resolved), '10.8400000,106.7400000');
  assert.equal(formatMissionPlannerHomeCommand(resolved), '--home=10.8400000,106.7400000,0,0');

  const withMatchingPlanned = [
    {
      sequenceOrder: 1,
      latitude: 10.84,
      longitude: 106.74,
      altitude: 20,
      actionType: 'TakeOff',
      navigation: { plannedHome: { latitude: 10.84, longitude: 106.74, altitudeMslMeters: 15 } },
    },
  ];
  const matching = resolveMissionHome(withMatchingPlanned);
  assert.equal(matching.source, 'firstWaypoint');
  assert.equal(matching.altitudeMslMeters, 15);
  assert.equal(formatMissionPlannerHome(matching), '10.8400000,106.7400000');
  assert.equal(formatMissionPlannerHomeCommand(matching), '--home=10.8400000,106.7400000,0,0');
  assert.equal(formatMissionPlannerHome(null), '');
  assert.equal(formatMissionPlannerHomeCommand(null), '');
  assert.doesNotMatch(formatMissionPlannerHome(matching), /\s/);
  assert.doesNotMatch(formatMissionPlannerHomeCommand(matching), /\s/);
});

test('buildQgcWaypoints exports TakeOff, speed, Hover, FlyThrough, and Return (RTL) in sequence', () => {
  const output = buildQgcWaypoints({
    name: 'Test Survey',
    altitudeReference: 'Relative',
    averageSpeedMetersPerSecond: 6,
    waypoints: [
      { sequenceOrder: 3, latitude: 10.842, longitude: 106.742, altitude: 35, actionType: 'Hover', navigation: { holdTimeSeconds: 8 } },
      { sequenceOrder: 1, latitude: 10.84, longitude: 106.74, altitude: 25, actionType: 'TakeOff' },
      { sequenceOrder: 2, latitude: 10.841, longitude: 106.741, altitude: 35, actionType: 'FlyThrough' },
      { sequenceOrder: 4, latitude: 10.843, longitude: 106.743, altitude: 35, actionType: 'Return' },
    ],
  });

  const rows = parseRows(output);
  assert.equal(rows.length, 7);
  // 0: Home (MAV_FRAME_GLOBAL = 0, current = 1, coordinates = WP1)
  assert.equal(rows[0][0], '0');
  assert.equal(rows[0][1], '1');
  assert.equal(rows[0][2], '0');
  assert.equal(rows[0][3], '16');
  assert.equal(rows[0][8], '10.8400000');
  assert.equal(rows[0][9], '106.7400000');
  // 1: TakeOff (22)
  assert.equal(rows[1][3], '22');
  assert.equal(rows[1][2], '3');
  assert.equal(rows[1][10], '25.00');
  // 2: DO_CHANGE_SPEED (178)
  assert.equal(rows[2][3], '178');
  assert.equal(rows[2][2], '2');
  assert.equal(rows[2][5], '6.000000');
  // 3: FlyThrough -> NAV_WAYPOINT (16)
  assert.equal(rows[3][3], '16');
  assert.equal(rows[3][4], '0.000000');
  // 4: Hover -> NAV_WAYPOINT (16) with hold 8s
  assert.equal(rows[4][3], '16');
  assert.equal(rows[4][4], '8.000000');
  // 5: Return coordinate waypoint (16) + 6: RTL (20)
  assert.equal(rows[5][3], '16');
  assert.equal(rows[5][8], '10.8430000');
  assert.equal(rows[6][3], '20');
  assert.equal(rows[6][8], '0.0000000');
});

test('buildQgcWaypoints supports MSL frame and Land action', () => {
  const output = buildQgcWaypoints({
    altitudeReference: 'MSL',
    waypoints: [
      { sequenceOrder: 1, latitude: 10.84, longitude: 106.74, altitude: 50, actionType: 'TakeOff' },
      { sequenceOrder: 2, latitude: 10.841, longitude: 106.741, altitude: 50, actionType: 'Land' },
    ],
  });
  const rows = parseRows(output);
  assert.equal(rows[1][2], '0');
  assert.equal(rows[2][2], '0');
  assert.equal(rows[2][3], '21');
  assert.equal(rows[2][10], '0.00');
});

test('buildWaypointsFilename sanitizes Vietnamese/special characters', () => {
  assert.equal(
    buildWaypointsFilename('Nhiệm vụ khảo sát #1', '12345678-abcd-ef00'),
    'nhiem-vu-khao-sat-1-12345678.waypoints',
  );
  assert.equal(buildWaypointsFilename('', ''), 'mission.waypoints');
});

test('buildQgcPlan exports QGroundControl Plan v1 with TakeOff, speed, Hover, FlyThrough, and Return (RTL)', () => {
  const plan = buildQgcPlan({
    name: 'Auto Survey',
    altitudeReference: 'Relative',
    averageSpeedMetersPerSecond: 6,
    waypoints: [
      { sequenceOrder: 3, latitude: 10.842, longitude: 106.742, altitude: 35, actionType: 'Hover', navigation: { holdTimeSeconds: 8 } },
      { sequenceOrder: 1, latitude: 10.84, longitude: 106.74, altitude: 25, actionType: 'TakeOff', navigation: { plannedHome: { latitude: 10.84, longitude: 106.74, altitudeMslMeters: 12 } } },
      { sequenceOrder: 2, latitude: 10.841, longitude: 106.741, altitude: 35, actionType: 'FlyThrough' },
      { sequenceOrder: 4, latitude: 10.843, longitude: 106.743, altitude: 35, actionType: 'Return' },
    ],
  });

  assert.equal(plan.fileType, 'Plan');
  assert.equal(plan.version, 1);
  assert.equal(plan.groundStation, 'QGroundControl');
  assert.equal(plan.mission.version, 2);
  assert.equal(plan.mission.firmwareType, 3);
  assert.equal(plan.mission.vehicleType, 2);
  assert.equal(plan.mission.globalPlanAltitudeMode, 1);
  assert.equal(plan.mission.hoverSpeed, 6);
  assert.deepEqual(plan.mission.plannedHomePosition, [10.84, 106.74, 12]);
  assert.deepEqual(plan.geoFence, { circles: [], polygons: [], version: 2 });
  assert.deepEqual(plan.rallyPoints, { points: [], version: 2 });

  const { items } = plan.mission;
  assert.equal(items.length, 6);
  // 1: TakeOff (22)
  assert.equal(items[0].doJumpId, 1);
  assert.equal(items[0].command, 22);
  assert.equal(items[0].frame, 3);
  assert.equal(items[0].Altitude, 25);
  assert.equal(items[0].AltitudeMode, 1);
  assert.deepEqual(items[0].params, [0, 0, 0, null, 10.84, 106.74, 25]);
  // 2: DO_CHANGE_SPEED (178)
  assert.equal(items[1].doJumpId, 2);
  assert.equal(items[1].command, 178);
  assert.equal(items[1].frame, 2);
  assert.deepEqual(items[1].params, [1, 6, -1, 0, 0, 0, 0]);
  // 3: FlyThrough -> NAV_WAYPOINT (16)
  assert.equal(items[2].doJumpId, 3);
  assert.equal(items[2].command, 16);
  assert.equal(items[2].params[0], 0);
  // 4: Hover -> NAV_WAYPOINT (16) with hold 8s
  assert.equal(items[3].doJumpId, 4);
  assert.equal(items[3].command, 16);
  assert.equal(items[3].params[0], 8);
  // 5: Return coordinate waypoint (16) + 6: RTL (20)
  assert.equal(items[4].doJumpId, 5);
  assert.equal(items[4].command, 16);
  assert.equal(items[4].params[4], 10.843);
  assert.equal(items[5].doJumpId, 6);
  assert.equal(items[5].command, 20);
  assert.equal(items[5].frame, 2);
});

test('buildQgcPlan supports MSL altitude mode, Land action, and JSON serialization', () => {
  const jsonText = serializeQgcPlan({
    name: 'Nhiệm vụ tự động #2',
    id: 'abcdef12-3456-7890',
    altitudeReference: 'MSL',
    waypoints: [
      { sequenceOrder: 1, latitude: 10.84, longitude: 106.74, altitude: 50, actionType: 'TakeOff' },
      { sequenceOrder: 2, latitude: 10.841, longitude: 106.741, altitude: 50, actionType: 'Land' },
    ],
  });
  const parsed = JSON.parse(jsonText);
  assert.equal(parsed.mission.globalPlanAltitudeMode, 2);
  assert.equal(parsed.mission.items[0].frame, 0);
  assert.equal(parsed.mission.items[0].AltitudeMode, 2);
  assert.equal(parsed.mission.items[1].command, 21);
  assert.equal(parsed.mission.items[1].frame, 0);
  assert.equal(parsed.mission.items[1].Altitude, 0);
  assert.equal(
    buildPlanFilename('Nhiệm vụ tự động #2', 'abcdef12-3456-7890'),
    'nhiem-vu-tu-dong-2-abcdef12.plan',
  );
  assert.equal(buildPlanFilename('', ''), 'mission.plan');
});
