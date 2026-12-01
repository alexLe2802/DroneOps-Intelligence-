"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { getMissionHistory, getMissionWeather } from "@/lib/portal/client";
import type { MissionUpdateSummary, MissionWeather } from "@/lib/portal/types";

import { useWeatherRefreshWait } from "../use-weather-refresh";
import { formatWeatherTime, groupWeatherWaypoints, weatherPointLabel } from "@/lib/portal/weather-display";
import { reviewHistory } from "@/lib/portal/mission-review";
import MissionValidationEvidence from "./mission-validation-evidence";
import MissionPlanComparison from "./mission-plan-comparison";
import styles from "./mission-evidence.module.css";

export default function MissionEvidencePanel({ id, requestId }: { id: string; requestId?: string }) {
  const requests = useRef(0);
  const [inspecting, setInspecting] = useState<string | null>(null);
  const [history, setHistory] = useState<MissionUpdateSummary[]>([]);
  const [weather, setWeather] = useState<MissionWeather | null>(null);
  const [retryAt, setRetryAt] = useState(0);
  const wait = useWeatherRefreshWait(weather?.nextRefreshAt ? Date.parse(weather.nextRefreshAt) : retryAt);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [context, setContext] = useState(requestId ?? "");
  const load = useCallback(async (refresh = false) => {
    const sequence = ++requests.current;
    setBusy(true); setError("");
    const [events, forecast] = await Promise.allSettled([getMissionHistory(id), getMissionWeather(id, context || undefined, refresh)]);
    if (sequence !== requests.current) return;
    if (events.status === "fulfilled") setHistory(reviewHistory(events.value));
    if (forecast.status === "fulfilled") setWeather(forecast.value);
    else { setWeather(null); setRetryAt(Date.now() + 60000); setError(forecast.reason instanceof Error ? forecast.reason.message : "Forecast unavailable."); }
    if (events.status === "rejected") { setHistory([]); setError(events.reason instanceof Error ? events.reason.message : "History unavailable."); }
    setBusy(false);
  }, [id, context]);
  useEffect(() => { const sequence = ++requests.current; let active = true; void Promise.allSettled([getMissionHistory(id), getMissionWeather(id, context || undefined)]).then(([events, forecast]) => { if (!active || sequence !== requests.current) return; setBusy(false); if (events.status === "fulfilled") setHistory(reviewHistory(events.value)); else { setHistory([]); setError("History unavailable. Retry to load history."); } if (forecast.status === "fulfilled") setWeather(forecast.value); else { setWeather(null); setRetryAt(Date.now() + 60000); setError("Forecast unavailable. You may still review the mission manually."); } }); return () => { active = false; }; }, [id, context]);
  const weatherGroups = weather ? groupWeatherWaypoints(weather.waypoints.map(point => ({
    ...point,
    arrivalTimeReason: point.estimatedArrivalTime
      ? point.arrivalTimeReason
      : "Forecast based on the scheduled mission flight window.",
  }))) : [];
  return <section className={styles.panel} aria-busy={busy}>
    <header className={styles.heading}><div><span className={styles.kicker}>SUPPORTING EVIDENCE</span><h2>Weather &amp; review history</h2><p>Check forecast conditions and previous review decisions.</p></div><button type="button" disabled={busy || wait > 0} onClick={() => void load(true)}>{busy ? "Refreshing…" : wait ? `Refresh in ${wait}s` : "Refresh forecast and history"}</button></header><div className={styles.body}>
    <label className={styles.context}><span>FORECAST FOR</span><select value={context} onChange={event => { setContext(event.target.value); setRetryAt(0); setWeather(null); setError(""); setBusy(true); }}><option value="">Current mission</option>{requestId && !history.some(request => request.id === requestId) && <option value={requestId}>Selected proposal</option>}{history.map(request => <option key={request.id} value={request.id}>{request.status} request · {formatWeatherTime(request.createdAt)}</option>)}</select></label>
    {busy && <p role="status">Loading forecast and review records…</p>}
    {error && <div className={styles.notice} role="alert"><strong>Some evidence could not be loaded</strong><p>{error}</p><span>Use Refresh to try again.</span></div>}
    <p className={styles.advisory}>Forecasts are provider estimates. High Risk weather or battery findings require explicit pilot confirmation before approval. <a href="https://open-meteo.com/" target="_blank" rel="noreferrer">Open-Meteo</a></p>
    {weather && <><div className={styles.weatherMetaBar}>
        <div className={styles.weatherStatusGroup}>
          <span className={`${styles.weatherStatusBadge} ${weather.status.toLowerCase() === "available" ? styles.weatherAvailable : styles.weatherUnavailable}`}>{weather.status}</span>
          <span><strong>Source:</strong> {weather.provider}</span>
          <span><strong>Fetched:</strong> {formatWeatherTime(weather.fetchedAt)}</span>
          <span><strong>Expires:</strong> {formatWeatherTime(weather.expiresAt)}</span>
        </div>
        <div className={styles.weatherWindowBox}>
          <span>FLIGHT WINDOW</span>
          <strong>{formatWeatherTime(weather.flightStartTime)} — {formatWeatherTime(weather.flightEndTime)}</strong>
        </div>
      </div>
      <div className="mission-waypoint-table-wrap"><table className="mission-waypoint-table"><thead><tr><th>WP / forecast time</th><th>Temperature / humidity</th><th>Wind / gust / direction</th><th>Rain / probability</th><th>Visibility / cloud</th><th>Condition</th></tr></thead><tbody>{weatherGroups.map(({ key, point, sequences }) => <tr key={key}><td><b>{weatherPointLabel(point)}</b>{sequences.length > 1 && <small>Covers: {sequences.map(sequence => `WP${sequence}`).join(", ")}</small>}<small>Forecast: {formatWeatherTime(point.forecastTime)}</small><small>Arrival: {formatWeatherTime(point.estimatedArrivalTime)}</small><small>{point.arrivalTimeReason}</small></td><td>{point.temperatureCelsius ?? "—"} °C / {point.relativeHumidityPercent ?? "—"}%</td><td>{point.windSpeedMetersPerSecond ?? "—"} / {point.windGustMetersPerSecond ?? "—"} m/s · {point.windDirectionDegrees ?? "—"}°<small>Wind reference: {point.windReferenceHeightMeters} m</small></td><td>{point.precipitationMillimeters ?? "—"} mm/h / {point.precipitationProbabilityPercent ?? "—"}%</td><td>{point.visibilityMeters ?? "—"} m / {point.cloudCoverPercent ?? "—"}%</td><td>{point.status} · {point.riskLevel}<small>Weather code: {point.weatherCode ?? "—"}</small></td></tr>)}</tbody></table></div></>}
    <div className={styles.historyHeading}><span className={styles.kicker}>REVIEW TRAIL</span><h3>Requests &amp; decisions <small>{history.length}</small></h3><p>Open a request to inspect its proposal and review outcome.</p></div>
    {!busy && history.length === 0 && <div className={styles.historyEmpty}><strong>No review records to display</strong><p>Requests and decisions will appear here when they are available.</p></div>}
    {history.map(request => <details className={styles.historyItem} key={request.id} onToggle={event => { if (event.currentTarget.open) setInspecting(request.id); }}><summary>{formatWeatherTime(request.createdAt)} · {request.isInitial ? "Initial submission" : "Update request"} · {request.status}</summary><p>Submitted by: {request.actorName || "Operator"}</p><p>Reviewed by: {request.reviewedByName || (request.reviewedBy ? "Operations Manager" : "Not reviewed")}{request.reviewedAt ? ` · ${formatWeatherTime(request.reviewedAt)}` : ""}</p><p>Decision reason: {request.reason || "No reason recorded"}</p><p>Proposed: {request.proposedPlan.name} · {formatWeatherTime(request.proposedPlan.startTime)} — {formatWeatherTime(request.proposedPlan.endTime)} · {request.proposedPlan.waypoints.length} waypoints</p>{inspecting === request.id && (request.isInitial || request.basePlan) && <MissionPlanComparison missionId={id} historical={request.status !== "Pending"} isInitial={request.isInitial} current={request.basePlan} proposed={request.proposedPlan} baseUavName={request.baseUavName} proposedUavName={request.proposedUavName} validation={request.validation} />}{(inspecting !== request.id || (!request.isInitial && !request.basePlan)) && <MissionValidationEvidence missionId={id} validation={request.validation} historical={request.status !== "Pending"} />}</details>)}
  </div></section>;
}
