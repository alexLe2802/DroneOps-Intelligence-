"use client";

import { useState } from "react";
import { Play, Wind } from "lucide-react";
import { runMissionSimulation } from "@/lib/portal/client";
import type { MissionSimulationResponse } from "@/lib/portal/types";
import MissionSimulationModal from "../missions/mission-simulation-modal";

type MissionApprovalSimulationProps = {
  missionId: string;
  missionName: string;
  updateRequestId?: string | null;
};

export default function MissionApprovalSimulation({
  missionId,
  missionName,
  updateRequestId,
}: MissionApprovalSimulationProps) {
  const [result, setResult] = useState<MissionSimulationResponse | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);

  async function runDualCheck() {
    if (running) return;
    setRunning(true);
    setError(null);
    try {
      const response = await runMissionSimulation(missionId, {
        updateRequestId: updateRequestId ?? undefined,
        scenarioMode: "dual",
      });
      setResult(response);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Dual-weather simulation failed.");
    } finally {
      setRunning(false);
    }
  }

  const verdictBg =
    result?.recommendation === "Go"
      ? { bg: "#ECFDF5", border: "#6EE7B7", color: "#065F46", label: "GO" }
      : result?.recommendation === "NoGo"
        ? { bg: "#FEF2F2", border: "#FCA5A5", color: "#991B1B", label: "NO-GO" }
        : { bg: "#FFFBEB", border: "#FCD34D", color: "#92400E", label: "CONDITIONAL GO" };

  return (
    <section
      aria-label="Dual-weather simulation validation"
      style={{
        background: "#FFFFFF",
        border: "1px solid #DCE3EC",
        borderRadius: "12px",
        padding: "16px",
        display: "flex",
        flexDirection: "column",
        gap: "12px",
      }}
    >
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
        <div>
          <span style={{ fontSize: "11px", fontWeight: 700, letterSpacing: "0.06em", color: "#003D7E" }}>
            DUAL-WEATHER SIMULATION VALIDATION
          </span>
          <h2 style={{ margin: "2px 0 0", fontSize: "16px", color: "#0D1C2E" }}>
            Forecast vs Counterfactual Stress-Test
          </h2>
        </div>
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            className="module-primary"
            disabled={running}
            onClick={() => void runDualCheck()}
            style={{ display: "inline-flex", alignItems: "center", gap: "6px", padding: "8px 12px", fontSize: "12.5px" }}
          >
            <Play size={13} aria-hidden="true" />
            {running ? "Running Dual-Weather…" : "Run Dual-Weather Check"}
          </button>
          <button
            type="button"
            className="module-secondary"
            onClick={() => setModalOpen(true)}
            style={{ display: "inline-flex", alignItems: "center", gap: "6px", padding: "8px 12px", fontSize: "12.5px" }}
          >
            <Wind size={13} aria-hidden="true" />
            Open Full Simulator
          </button>
        </div>
      </header>

      {error && (
        <p role="alert" style={{ margin: 0, color: "#991B1B", fontSize: "13px" }}>
          {error}
        </p>
      )}

      {!result && !running && (
        <p style={{ margin: 0, fontSize: "13px", color: "#475569" }}>
          Test this mission proposal under both actual forecast weather and opposite counterfactual weather (adverse stress-test or calm baseline) to detect potential low-battery RTL, wind drift, or geofence incidents before approving.
        </p>
      )}

      {result && (
        <>
          <div
            style={{
              background: verdictBg.bg,
              border: `1px solid ${verdictBg.border}`,
              color: verdictBg.color,
              borderRadius: "8px",
              padding: "10px 12px",
              fontSize: "13px",
            }}
          >
            <strong>{verdictBg.label}</strong> ({result.engine}): {result.recommendationSummary}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: "10px" }}>
            {result.scenarios.map(sc => (
              <article
                key={sc.scenarioKey}
                style={{
                  border: "1px solid #E2E8F0",
                  borderRadius: "8px",
                  padding: "10px 12px",
                  background: "#F8FAFC",
                  fontSize: "12.5px",
                  color: "#1E293B",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", marginBottom: "6px" }}>
                  <strong>{sc.label}</strong>
                  <span>{sc.outcome}</span>
                </div>
                <div>
                  Wind: <b>{sc.appliedWeather.windSpeedMps} m/s</b> (gust {sc.appliedWeather.windGustMps} m/s) · Batt left:{" "}
                  <b>{sc.remainingBatteryPercent}%</b> · Max drift: <b>{sc.maxPathDeviationMeters} m</b>
                </div>
                <div style={{ marginTop: "6px", color: sc.criticalIncidentCount > 0 ? "#991B1B" : "#475569" }}>
                  Incidents: <b>{sc.criticalIncidentCount} critical</b>, {sc.warningIncidentCount} warning
                  {sc.incidents.length > 0 && (
                    <ul style={{ margin: "6px 0 0", paddingLeft: "18px" }}>
                      {sc.incidents.slice(0, 3).map((inc, i) => (
                        <li key={`${inc.type}-${i}`}>
                          <strong>{inc.type}</strong> ({inc.segmentLabel}): {inc.message}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </article>
            ))}
          </div>
        </>
      )}

      <MissionSimulationModal
        missionId={missionId}
        missionName={missionName}
        updateRequestId={updateRequestId}
        open={modalOpen}
        onClose={() => setModalOpen(false)}
      />
    </section>
  );
}
