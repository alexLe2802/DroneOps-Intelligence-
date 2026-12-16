"use client";

import dynamic from "next/dynamic";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Download, Pause, Play, RotateCcw, Wind, X } from "lucide-react";
import { getMissionSimulationPresets, runMissionSimulation } from "@/lib/portal/client";
import { downloadSimulationPack } from "@/lib/portal/mission-planner-export";
import type {
  MissionSimulationResponse,
  MissionWaypoint,
  SimulationIncident,
  SimulationWeatherPreset,
} from "@/lib/portal/types";
import styles from "./mission-simulation-modal.module.css";

const MissionSimulationMap = dynamic(() => import("./mission-simulation-map"), {
  ssr: false,
  loading: () => <div style={{ padding: "24px", textAlign: "center", color: "#475569" }}>Loading simulation map…</div>,
});

type MissionSimulationModalProps = {
  missionId: string;
  missionName?: string | null;
  updateRequestId?: string | null;
  open: boolean;
  onClose: () => void;
};

type ScenarioMode = "dual" | "forecast" | "counterfactual";

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${String(rem).padStart(2, "0")}s`;
}

export default function MissionSimulationModal({
  missionId,
  missionName,
  updateRequestId,
  open,
  onClose,
}: MissionSimulationModalProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  const [data, setData] = useState<MissionSimulationResponse | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadingPresets = open && data === null && error === null;

  const [scenarioMode, setScenarioMode] = useState<ScenarioMode>("dual");
  const [windSpeed, setWindSpeed] = useState(3.5);
  const [windDir, setWindDir] = useState(90);
  const [windGust, setWindGust] = useState(5.0);
  const [baroNoise, setBaroNoise] = useState<"none" | "light" | "heavy">("none");
  const [gpsNoise, setGpsNoise] = useState<"none" | "light" | "heavy">("none");
  const [initialBattery, setInitialBattery] = useState(100);
  const [speedup, setSpeedup] = useState(5);
  const [customized, setCustomized] = useState(false);

  const [activeScenarioKey, setActiveScenarioKey] = useState<string>("forecast");
  const [scrubIndex, setScrubIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [focusedIncident, setFocusedIncident] = useState<SimulationIncident | null>(null);
  const [packStatus, setPackStatus] = useState<string>("");

  function applyPresetToControls(preset: SimulationWeatherPreset) {
    setWindSpeed(preset.windSpeedMps);
    setWindDir(preset.windDirectionDeg);
    setWindGust(preset.windGustMps);
    setBaroNoise((preset.baroNoiseLevel as "none" | "light" | "heavy") || "none");
    setGpsNoise((preset.gpsNoiseLevel as "none" | "light" | "heavy") || "none");
    setInitialBattery(preset.initialBatteryPercent);
    setSpeedup(preset.speedup || 5);
    setCustomized(false);
  }

  // Open / close native <dialog> via showModal()
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Load presets when modal opens
  useEffect(() => {
    if (!open || !missionId) return;
    let active = true;

    void getMissionSimulationPresets(missionId, updateRequestId)
      .then(res => {
        if (!active) return;
        setData(res);
        setError(null);
        setFocusedIncident(null);
        setPlaying(false);
        setScrubIndex(0);
        applyPresetToControls(res.forecastPreset);
        setActiveScenarioKey("forecast");
      })
      .catch(err => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Unable to load simulation presets.");
      });

    return () => {
      active = false;
    };
  }, [open, missionId, updateRequestId]);

  const activeScenario = useMemo(() => {
    if (!data?.scenarios.length) return null;
    return data.scenarios.find(s => s.scenarioKey === activeScenarioKey) ?? data.scenarios[0];
  }, [data, activeScenarioKey]);

  const trackLength = activeScenario?.track.length ?? 0;
  const activeTrackPoint = activeScenario && trackLength > 0
    ? activeScenario.track[Math.min(scrubIndex, trackLength - 1)]
    : null;

  // Replay timer
  useEffect(() => {
    if (!playing || trackLength <= 1) return;
    const timer = window.setInterval(() => {
      setScrubIndex(prev => {
        if (prev >= trackLength - 1) {
          setPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, 180);
    return () => window.clearInterval(timer);
  }, [playing, trackLength]);

  function handleModeChange(nextMode: ScenarioMode) {
    setScenarioMode(nextMode);
    if (!data) return;
    if (nextMode === "counterfactual") {
      applyPresetToControls(data.counterfactualPreset);
    } else {
      applyPresetToControls(data.forecastPreset);
    }
  }

  async function handleRun() {
    if (!missionId || running) return;
    setRunning(true);
    setError(null);
    setPlaying(false);
    setScrubIndex(0);
    setFocusedIncident(null);

    try {
      const result = await runMissionSimulation(missionId, {
        updateRequestId: updateRequestId ?? undefined,
        scenarioMode,
        customWeather: customized
          ? {
              windSpeedMps: windSpeed,
              windDirectionDeg: windDir,
              windGustMps: Math.max(windSpeed, windGust),
              baroNoiseLevel: baroNoise,
              gpsNoiseLevel: gpsNoise,
              initialBatteryPercent: initialBattery,
              speedup,
            }
          : undefined,
      });
      setData(result);
      setActiveScenarioKey(result.scenarios[0]?.scenarioKey ?? "forecast");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Simulation execution failed.");
    } finally {
      setRunning(false);
    }
  }

  async function handleDownloadMissionPlannerPack() {
    if (!data) return;
    const chosenPreset =
      activeScenario?.appliedWeather ??
      (scenarioMode === "counterfactual" ? data.counterfactualPreset : data.forecastPreset);

    try {
      await downloadSimulationPack(
        {
          id: data.missionId,
          name: data.missionName,
          altitudeReference: "Relative",
          averageSpeedMetersPerSecond: data.uav.cruiseSpeedMps,
          waypoints: data.plannedWaypoints.map(w => ({
            sequenceOrder: w.sequenceOrder,
            latitude: w.latitude,
            longitude: w.longitude,
            altitude: w.altitudeMeters,
            actionType: (w.actionType || "FlyThrough") as MissionWaypoint["actionType"],
          })),
        },
        chosenPreset.scenarioKey,
        chosenPreset.label,
        chosenPreset.sitlParamText,
      );
      setPackStatus("Downloaded Mission Planner SITL Pack (.zip)");
      window.setTimeout(() => setPackStatus(""), 3500);
    } catch {
      setPackStatus("Unable to export Mission Planner pack.");
    }
  }

  const verdictClass =
    data?.recommendation === "Go"
      ? styles.verdictGo
      : data?.recommendation === "NoGo"
        ? styles.verdictNoGo
        : styles.verdictConditional;

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      aria-labelledby={titleId}
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = "";
        setPlaying(false);
        onClose();
      }}
    >
      <header className={styles.header}>
        <div>
          <span className={styles.sandboxBadge}>
            <Wind size={13} aria-hidden="true" />
            SIMULATION SANDBOX · ISOLATED FROM LIVE FLIGHTS
          </span>
          <h1 id={titleId} className={styles.title}>
            Mission Flight Simulator — {data?.missionName ?? missionName ?? "Mission"}
          </h1>
          <p className={styles.subtitle}>
            {data
              ? `UAV ${data.uav.code} (${data.uav.name}) · Max wind ${data.uav.maxWindSpeedMps} m/s · ${data.uav.weightKg} kg · Engine: ${data.engine}`
              : "Loading aircraft specifications and dual-weather presets…"}
          </p>
        </div>
        <button
          type="button"
          className={styles.closeButton}
          onClick={() => dialogRef.current?.close()}
          aria-label="Close simulation window"
        >
          <X size={16} aria-hidden="true" />
          Close
        </button>
      </header>

      <div className={styles.body}>
        {error && <div className={styles.errorBox} role="alert">{error}</div>}
        {loadingPresets && <p style={{ margin: 0, color: "#475569" }}>Loading mission route &amp; live weather forecast presets…</p>}

        {data && (
          <>
            <div className={styles.grid}>
              {/* Left Panel: Weather Scenario & Overrides */}
              <section className={styles.panel} aria-label="Weather simulation parameters">
                <h2 className={styles.panelTitle}>Weather Scenario</h2>
                <div className={styles.modeTabs} role="group" aria-label="Simulation scenario mode">
                  <button
                    type="button"
                    className={`${styles.modeTab} ${scenarioMode === "dual" ? styles.modeTabActive : ""}`}
                    aria-pressed={scenarioMode === "dual"}
                    onClick={() => handleModeChange("dual")}
                  >
                    Compare Both
                  </button>
                  <button
                    type="button"
                    className={`${styles.modeTab} ${scenarioMode === "forecast" ? styles.modeTabActive : ""}`}
                    aria-pressed={scenarioMode === "forecast"}
                    onClick={() => handleModeChange("forecast")}
                  >
                    Actual Forecast
                  </button>
                  <button
                    type="button"
                    className={`${styles.modeTab} ${scenarioMode === "counterfactual" ? styles.modeTabActive : ""}`}
                    aria-pressed={scenarioMode === "counterfactual"}
                    onClick={() => handleModeChange("counterfactual")}
                  >
                    {data.counterfactualPreset.conditionSummary === "Adverse" ? "Adverse Stress" : "Calm Baseline"}
                  </button>
                </div>

                <div className={styles.presetSummary}>
                  <strong>Forecast ({data.forecastPreset.conditionSummary}):</strong>{" "}
                  {data.forecastPreset.windSpeedMps} m/s (gust {data.forecastPreset.windGustMps} m/s) ·{" "}
                  {data.forecastPreset.weatherProvider}
                  <br />
                  <strong>Counterfactual ({data.counterfactualPreset.conditionSummary}):</strong>{" "}
                  {data.counterfactualPreset.windSpeedMps} m/s (gust {data.counterfactualPreset.windGustMps} m/s)
                </div>

                <div className={styles.controlGroup}>
                  <label className={styles.controlLabel}>
                    <span>Wind Speed (SIM_WIND_SPD)</span>
                    <strong>{windSpeed.toFixed(1)} m/s</strong>
                  </label>
                  <input
                    type="range"
                    min={0}
                    max={25}
                    step={0.5}
                    value={windSpeed}
                    className={styles.rangeInput}
                    onChange={e => {
                      const v = Number(e.target.value);
                      setWindSpeed(v);
                      if (windGust < v) setWindGust(v);
                      setCustomized(true);
                    }}
                  />
                  <span className={styles.hintText}>
                    UAV max wind limit: {data.uav.maxWindSpeedMps} m/s {windSpeed > data.uav.maxWindSpeedMps ? "⚠ Exceeds limit" : ""}
                  </span>
                </div>

                <div className={styles.controlGroup}>
                  <label className={styles.controlLabel}>
                    <span>Wind Gust (SIM_WIND_TURB)</span>
                    <strong>{windGust.toFixed(1)} m/s</strong>
                  </label>
                  <input
                    type="range"
                    min={windSpeed}
                    max={35}
                    step={0.5}
                    value={Math.max(windSpeed, windGust)}
                    className={styles.rangeInput}
                    onChange={e => {
                      setWindGust(Number(e.target.value));
                      setCustomized(true);
                    }}
                  />
                </div>

                <div className={styles.controlGroup}>
                  <label className={styles.controlLabel}>
                    <span>Wind Direction (SIM_WIND_DIR)</span>
                    <strong>{Math.round(windDir)}°</strong>
                  </label>
                  <input
                    type="range"
                    min={0}
                    max={359}
                    step={5}
                    value={windDir}
                    className={styles.rangeInput}
                    onChange={e => {
                      setWindDir(Number(e.target.value));
                      setCustomized(true);
                    }}
                  />
                </div>

                <details className={styles.advancedDetails}>
                  <summary>Advanced sensor noise &amp; battery</summary>
                  <div className={styles.advancedGrid}>
                    <label className={styles.controlGroup}>
                      <span className={styles.hintText}>Baro Noise</span>
                      <select
                        className={styles.selectInput}
                        value={baroNoise}
                        onChange={e => {
                          setBaroNoise(e.target.value as "none" | "light" | "heavy");
                          setCustomized(true);
                        }}
                      >
                        <option value="none">None</option>
                        <option value="light">Light</option>
                        <option value="heavy">Heavy</option>
                      </select>
                    </label>
                    <label className={styles.controlGroup}>
                      <span className={styles.hintText}>GPS Noise</span>
                      <select
                        className={styles.selectInput}
                        value={gpsNoise}
                        onChange={e => {
                          setGpsNoise(e.target.value as "none" | "light" | "heavy");
                          setCustomized(true);
                        }}
                      >
                        <option value="none">None</option>
                        <option value="light">Light</option>
                        <option value="heavy">Heavy</option>
                      </select>
                    </label>
                    <label className={styles.controlGroup}>
                      <span className={styles.hintText}>Start Battery (%)</span>
                      <input
                        type="number"
                        min={20}
                        max={100}
                        value={initialBattery}
                        className={styles.numberInput}
                        onChange={e => {
                          setInitialBattery(Number(e.target.value));
                          setCustomized(true);
                        }}
                      />
                    </label>
                    <label className={styles.controlGroup}>
                      <span className={styles.hintText}>SITL Speedup</span>
                      <select
                        className={styles.selectInput}
                        value={speedup}
                        onChange={e => {
                          setSpeedup(Number(e.target.value));
                          setCustomized(true);
                        }}
                      >
                        <option value={1}>1x (Real-time)</option>
                        <option value={5}>5x (Recommended)</option>
                        <option value={8}>8x (Fast)</option>
                        <option value={10}>10x (Max)</option>
                      </select>
                    </label>
                  </div>
                </details>

                <div className={styles.actionsRow}>
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    disabled={running}
                    onClick={() => void handleRun()}
                    autoFocus
                  >
                    <Play size={14} aria-hidden="true" />
                    {running ? "Running Simulation…" : "Run Simulation"}
                  </button>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={running}
                    onClick={() => applyPresetToControls(scenarioMode === "counterfactual" ? data.counterfactualPreset : data.forecastPreset)}
                    title="Reset weather controls to default preset"
                  >
                    <RotateCcw size={14} aria-hidden="true" />
                    Reset
                  </button>
                </div>

                <div className={styles.actionsRow}>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    style={{ width: "100%" }}
                    onClick={() => void handleDownloadMissionPlannerPack()}
                    title="Download .waypoints + weather .param + Mission Planner 1-click launcher"
                  >
                    <Download size={14} aria-hidden="true" />
                    Open in Mission Planner (Download SITL Pack)
                  </button>
                  {packStatus && <span className={styles.hintText} role="status">{packStatus}</span>}
                </div>
              </section>

              {/* Right Panel: Interactive Simulation Map & Playback */}
              <section className={styles.mapCard} aria-label="Simulated flight trajectory map">
                <div className={styles.legendRow}>
                  <span className={styles.legendItem}><i className={styles.swatchDashed} /> Planned Route</span>
                  {activeScenario && trackLength >= 2 && (
                    activeScenario.scenarioKey === "forecast"
                      ? <span className={styles.legendItem}><i className={styles.swatchAmber} /> Forecast Track</span>
                      : <span className={styles.legendItem}><i className={styles.swatchPurple} /> Counterfactual Track</span>
                  )}
                  {data.scenarios.length > 1 && (
                    <div style={{ marginLeft: "auto", display: "flex", gap: "6px" }}>
                      {data.scenarios.map(sc => (
                        <button
                          key={sc.scenarioKey}
                          type="button"
                          className={`${styles.modeTab} ${activeScenario?.scenarioKey === sc.scenarioKey ? styles.modeTabActive : ""}`}
                          aria-pressed={activeScenario?.scenarioKey === sc.scenarioKey}
                          onClick={() => {
                            setActiveScenarioKey(sc.scenarioKey);
                            setScrubIndex(0);
                            setPlaying(false);
                            setFocusedIncident(null);
                          }}
                        >
                          {sc.scenarioKey === "forecast" ? "Inspect Forecast" : "Inspect Counterfactual"}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className={styles.mapWrap}>
                  <MissionSimulationMap
                    plannedWaypoints={data.plannedWaypoints}
                    activeScenario={activeScenario}
                    activeTrackPoint={activeTrackPoint}
                    focusedIncident={focusedIncident}
                    windDirectionDeg={activeScenario?.appliedWeather.windDirectionDeg ?? windDir}
                    windSpeedMps={activeScenario?.appliedWeather.windSpeedMps ?? windSpeed}
                  />
                </div>

                {activeScenario && trackLength > 0 && (
                  <div className={styles.scrubberBar}>
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      onClick={() => {
                        if (scrubIndex >= trackLength - 1) setScrubIndex(0);
                        setPlaying(p => !p);
                      }}
                    >
                      {playing ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
                      {playing ? "Pause" : "Replay"}
                    </button>
                    <input
                      type="range"
                      min={0}
                      max={Math.max(0, trackLength - 1)}
                      value={Math.min(scrubIndex, Math.max(0, trackLength - 1))}
                      onChange={e => {
                        setPlaying(false);
                        setScrubIndex(Number(e.target.value));
                      }}
                      aria-label="Simulation timeline scrubber"
                      style={{ flex: "1 1 160px", accentColor: "#1754A1" }}
                    />
                    {activeTrackPoint && (
                      <div className={styles.scrubberStats}>
                        <span>T+{Math.round(activeTrackPoint.timeSeconds)}s</span>
                        <span>{activeTrackPoint.mode}</span>
                        <span>Batt {activeTrackPoint.batteryPercent}%</span>
                        <span>Alt {activeTrackPoint.altitudeMeters}m</span>
                        <span>GS {activeTrackPoint.groundSpeedMps} m/s</span>
                      </div>
                    )}
                  </div>
                )}
              </section>
            </div>

            {/* Results Section */}
            {data.scenarios.length > 0 && activeScenario && (
              <>
                <div className={`${styles.verdictBanner} ${verdictClass}`} role="status">
                  <div className={styles.verdictHeader}>
                    <span>
                      RECOMMENDATION:{" "}
                      {data.recommendation === "Go"
                        ? "GO — SAFE TO FLY"
                        : data.recommendation === "NoGo"
                          ? "NO-GO — HIGH WEATHER / FLIGHT RISK"
                          : "CONDITIONAL GO — CAUTION REQUIRED"}
                    </span>
                    <small>{data.engine}</small>
                  </div>
                  <span>{data.recommendationSummary}</span>
                </div>

                <div className={styles.kpiGrid}>
                  <article className={styles.kpiCard}>
                    <span>Outcome ({activeScenario.scenarioKey})</span>
                    <strong>{activeScenario.outcome}</strong>
                    <small>{activeScenario.appliedWeather.conditionSummary} weather</small>
                  </article>
                  <article className={styles.kpiCard}>
                    <span>Remaining Battery</span>
                    <strong>{activeScenario.remainingBatteryPercent}%</strong>
                    <small>Min reached: {activeScenario.minBatteryPercent}%</small>
                  </article>
                  <article className={styles.kpiCard}>
                    <span>Simulated Duration</span>
                    <strong>{formatDuration(activeScenario.simulatedDurationSeconds)}</strong>
                    <small>
                      {activeScenario.plannedWindowSeconds
                        ? `Window: ${formatDuration(activeScenario.plannedWindowSeconds)}${activeScenario.scheduleOverrun ? " (Overrun)" : ""}`
                        : "No booked window"}
                    </small>
                  </article>
                  <article className={styles.kpiCard}>
                    <span>Max Path Deviation</span>
                    <strong>{activeScenario.maxPathDeviationMeters} m</strong>
                    <small>
                      {activeScenario.minGeofenceClearanceMeters !== null
                        ? `Nearest fence: ${activeScenario.minGeofenceClearanceMeters} m`
                        : "No geofence nearby"}
                    </small>
                  </article>
                  <article className={styles.kpiCard}>
                    <span>Peak Wind / Tilt</span>
                    <strong>{activeScenario.peakWindMps} m/s</strong>
                    <small>Max tilt: {activeScenario.maxTiltDegrees}°</small>
                  </article>
                  <article className={styles.kpiCard}>
                    <span>Predicted Incidents</span>
                    <strong>{activeScenario.incidents.length}</strong>
                    <small>
                      {activeScenario.criticalIncidentCount} critical · {activeScenario.warningIncidentCount} warning
                    </small>
                  </article>
                </div>

                {data.scenarios.length === 2 && (
                  <section className={styles.panel}>
                    <h2 className={styles.panelTitle}>Dual-Weather Comparison (Forecast vs Counterfactual)</h2>
                    <div className={styles.tableWrap}>
                      <table className={styles.table}>
                        <thead>
                          <tr>
                            <th>Metric</th>
                            <th>{data.scenarios[0].label}</th>
                            <th>{data.scenarios[1].label}</th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr>
                            <td>Wind / Gust</td>
                            <td>{data.scenarios[0].appliedWeather.windSpeedMps} / {data.scenarios[0].appliedWeather.windGustMps} m/s</td>
                            <td>{data.scenarios[1].appliedWeather.windSpeedMps} / {data.scenarios[1].appliedWeather.windGustMps} m/s</td>
                          </tr>
                          <tr>
                            <td>Outcome</td>
                            <td><strong>{data.scenarios[0].outcome}</strong></td>
                            <td><strong>{data.scenarios[1].outcome}</strong></td>
                          </tr>
                          <tr>
                            <td>Remaining Battery</td>
                            <td>{data.scenarios[0].remainingBatteryPercent}%</td>
                            <td>{data.scenarios[1].remainingBatteryPercent}%</td>
                          </tr>
                          <tr>
                            <td>Simulated Duration</td>
                            <td>{formatDuration(data.scenarios[0].simulatedDurationSeconds)}</td>
                            <td>{formatDuration(data.scenarios[1].simulatedDurationSeconds)}</td>
                          </tr>
                          <tr>
                            <td>Max Path Deviation</td>
                            <td>{data.scenarios[0].maxPathDeviationMeters} m</td>
                            <td>{data.scenarios[1].maxPathDeviationMeters} m</td>
                          </tr>
                          <tr>
                            <td>Predicted Incidents</td>
                            <td>{data.scenarios[0].criticalIncidentCount} critical / {data.scenarios[0].warningIncidentCount} warning</td>
                            <td>{data.scenarios[1].criticalIncidentCount} critical / {data.scenarios[1].warningIncidentCount} warning</td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </section>
                )}

                <section className={styles.panel}>
                  <h2 className={styles.panelTitle}>
                    Predicted Incidents ({activeScenario.label}) — {activeScenario.incidents.length}
                  </h2>
                  {activeScenario.incidents.length === 0 ? (
                    <p style={{ margin: 0, fontSize: "13px", color: "#065F46" }}>
                      No incidents predicted in this weather scenario.
                    </p>
                  ) : (
                    <div className={styles.tableWrap}>
                      <table className={styles.table}>
                        <thead>
                          <tr>
                            <th>Time</th>
                            <th>Segment</th>
                            <th>Type</th>
                            <th>Severity</th>
                            <th>Details</th>
                          </tr>
                        </thead>
                        <tbody>
                          {activeScenario.incidents.map((inc, idx) => (
                            <tr
                              key={`${inc.type}-${idx}`}
                              className={styles.incidentRow}
                              onClick={() => setFocusedIncident(inc)}
                              title="Click to focus on map"
                            >
                              <td>T+{Math.round(inc.timeSeconds)}s</td>
                              <td>{inc.segmentLabel}</td>
                              <td><strong>{inc.type}</strong></td>
                              <td>
                                <span className={inc.severity === "Critical" ? styles.sevCritical : styles.sevWarning}>
                                  {inc.severity}
                                </span>
                              </td>
                              <td>{inc.message}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              </>
            )}
          </>
        )}
      </div>
    </dialog>
  );
}
