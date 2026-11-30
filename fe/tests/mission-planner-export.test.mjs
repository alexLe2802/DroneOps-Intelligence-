import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('../src/lib/portal/mission-planner-export.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
const {
  resolveMissionHome,
  formatMissionPlannerHome,
  buildQgcWaypoints,
  buildWaypointsFilename,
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
  assert.equal(formatMissionPlannerHome(resolved), '10.8400000, 106.7400000');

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
  assert.equal(formatMissionPlannerHome(matching), '10.8400000, 106.7400000');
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
