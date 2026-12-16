import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("API proxy allowlists mission simulation presets and run routes", () => {
  const proxySource = readFileSync(new URL("../src/app/api/[...path]/route.ts", import.meta.url), "utf8");
  assert.match(proxySource, /missions\\\/\[0-9a-f-\]\{36\}\\\/simulation\\\/\(\?:presets\|run\)/);
  assert.match(proxySource, /simulationPath && request\.method === "POST" \? 120000/);
});

test("Mission Registry renders RUN SIMULATION action under OPEN only for approved missions", () => {
  const registrySource = readFileSync(new URL("../src/app/portal/missions/missions-client.tsx", import.meta.url), "utf8");
  assert.match(registrySource, /missionState === "approved"/);
  assert.match(registrySource, /RUN SIMULATION/);
  assert.match(registrySource, /<MissionSimulationModal/);
});

test("Mission Simulation Modal uses native dialog with scroll containment and no redundant ARIA", () => {
  const modalSource = readFileSync(new URL("../src/app/portal/missions/mission-simulation-modal.tsx", import.meta.url), "utf8");
  const cssSource = readFileSync(new URL("../src/app/portal/missions/mission-simulation-modal.module.css", import.meta.url), "utf8");

  assert.match(modalSource, /<dialog/);
  assert.match(modalSource, /showModal\(\)/);
  assert.doesNotMatch(modalSource, /role="dialog"/);
  assert.doesNotMatch(modalSource, /aria-modal/);
  assert.match(cssSource, /\.dialog:modal\s*\{[^}]*overscroll-behavior:\s*contain;/s);
  assert.match(cssSource, /\.dialog::backdrop\s*\{[^}]*overflow:\s*hidden;[^}]*overscroll-behavior:\s*contain;/s);
});

test("Mission Approvals embeds Dual-Weather Simulation Validation panel", () => {
  const approvalsSource = readFileSync(new URL("../src/app/portal/mission-approvals/mission-approvals-client.tsx", import.meta.url), "utf8");
  assert.match(approvalsSource, /MissionApprovalSimulation/);
});
