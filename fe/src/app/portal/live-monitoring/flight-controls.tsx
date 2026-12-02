"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/auth/client";
import styles from "../flight-preparation.module.css";

type Options = { configureRecovery?: boolean; firmwareTarget: string; vehicleClass: string; acceptanceRadiusMeters: number | null;
  yawPolicy: string | null; yawDegrees: number | null; hoverDurationSeconds: number | null; landingGroundAltitudeMeters: number | null };
type Execution = { automatic?: boolean; enabled: boolean; missionStatus?: string; droneConnected?: boolean;
  serverNow: string; scheduledAt: string; endsAt: string; stage: string;
  actualStartedAt?: string | null; actualEndedAt?: string | null;
  message: string; options: Options | null; compiledHash: string | null; uploadVerified: boolean; launchAt: string | null;
  armed: boolean | null; landedState?: number | null; navigationReady?: boolean | null; preArmReady?: boolean | null;
  onGround: boolean; canStart?: boolean; startRequested?: boolean; canUpload?: boolean; canArm: boolean; canArmTest?: boolean; canDisarm: boolean; canEndMission?: boolean;
  landTarget?: { latitude: number; longitude: number; altitudeMeters: number; hoverSeconds: number; waypointSequence: number } | null;
  fcProfileError?: string | null; reason: string | null;
  readinessChecks?: {key: string; label: string; satisfied: boolean; detail: string}[];
  recoveryAssessment?: {status: string; availableEnergyWh: number | null; reserveEnergyWh: number | null;
    canAuthorizeRecovery: boolean; missingData: string[]; sites: {siteId: string; distanceMeters: number | null;
      requiredEnergyWh: number | null; fitsDeclaredEnergyBudget: boolean | null; surveyDeclaredCurrent: boolean; missingData: string[]}[]};
  homeLatitudeDegrees?: number | null; homeLongitudeDegrees?: number | null; homeAltitudeMslMeters?: number | null };

export default function FlightControls({ missionId, planHash, confirmed, onExecutionUpdate }: {
  missionId: string;
  planHash: string;
  confirmed: boolean;
  onExecutionUpdate?: (execution: Execution | null) => void;
}) {
  const [state, setState] = useState<Execution | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [editing, setEditing] = useState(false);
  const latest = useRef<Execution | null>(null);
  const received = useRef(0);
  const acting = useRef(false);
  const version = useRef(0);
  const onExecutionUpdateRef = useRef(onExecutionUpdate);
  useEffect(() => { onExecutionUpdateRef.current = onExecutionUpdate; }, [onExecutionUpdate]);
  const base = `/missions/${missionId}/automation`;
  const apply = useCallback((value: Execution) => {
    received.current = performance.now(); setElapsed(0); latest.current = value; setState(value);
    onExecutionUpdateRef.current?.(value);
  }, []);
  useEffect(() => {
    let active = true, pending = false;
    async function poll() {
      if (!active || pending || acting.current || document.visibilityState !== "visible" || !navigator.onLine) return;
      pending = true;
      const request = ++version.current;
      try {
        const value = await api<Execution>(`${base}/execution`, { method: "POST" });
        if (active && request === version.current) { apply(value); setError(""); }
      } catch (reason) {
        if (active && request === version.current) { setState(null); setError(reason instanceof Error ? reason.message : "FC controls unavailable."); }
      } finally { pending = false; }
    }
    function leave() {
      ++version.current;
      if (latest.current && ["Arming", "Countdown"].includes(latest.current.stage)) {
        void api(`${base}/cancel`, { method: "POST" }).catch(() => {});
      }
      latest.current = null;
      if (active) setState(null);
    }
    const visibility = () => { if (document.visibilityState !== "visible" || !navigator.onLine) leave(); else void poll(); };
    void poll();
    const timer = window.setInterval(() => void poll(), 4000);
    const clock = window.setInterval(() => setElapsed(performance.now() - received.current), 250);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("offline", visibility); window.addEventListener("online", visibility);
    return () => { active = false; leave(); clearInterval(timer); clearInterval(clock);
      document.removeEventListener("visibilitychange", visibility); window.removeEventListener("offline", visibility); window.removeEventListener("online", visibility); };
  }, [base, apply]);

  async function act(action: "start" | "arm" | "disarm" | "end" | "cancel") {
    if (!state || acting.current) return;
    if (action === "disarm" && !state.onGround) {
      setError("Drone is not on the ground. In-air DISARM is blocked — land the drone before disarming.");
      return;
    }
    acting.current = true; ++version.current; setBusy(true); setError("");
    try {
      if (action === "cancel") {
        await api(`${base}/cancel`, { method: "POST" });
        setState(null); latest.current = null;
      } else if (action === "end") {
        apply(await api<Execution>(`${base}/end`, { method: "POST", body: JSON.stringify({
          operationId: crypto.randomUUID(),
        }) }));
        window.dispatchEvent(new Event("droneops:automation-refresh"));
      } else {
        apply(await api<Execution>(`${base}/${action}`, { method: "POST", body: JSON.stringify({
          operationId: crypto.randomUUID(), compiledHash: state.compiledHash ?? "",
        }) }));
        if (action === "start") window.dispatchEvent(new Event("droneops:automation-refresh"));
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Command outcome unavailable. Check FC status before trying again."); }
    finally { acting.current = false; setBusy(false); }
  }

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (acting.current) return;
    const fields = new FormData(event.currentTarget);
    const number = (key: string) => fields.get(key) === "" ? null : Number(fields.get(key));
    acting.current = true; ++version.current; setBusy(true); setError("");
    try {
      apply(await api<Execution>(`${base}/plan`, { method: "POST", body: JSON.stringify({ planHash, options: {
        firmwareTarget: fields.get("firmware"), vehicleClass: "Multicopter", acceptanceRadiusMeters: number("radius"),
        yawPolicy: fields.get("yaw"), yawDegrees: fields.get("yaw") === "Fixed" ? number("angle") : null,
        hoverDurationSeconds: number("hover"), landingGroundAltitudeMeters: number("ground"),
        configureRecovery: fields.get("recovery") === "on",
      } }) }));
      setEditing(false);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Unable to save FC settings."); }
    finally { acting.current = false; setBusy(false); }
  }
  const fresh = elapsed < 15000;
  const now = state ? Date.parse(state.serverNow) + elapsed : 0;
  const ended = state && now >= Date.parse(state.endsAt);
  const countdown = state?.stage === "Countdown" && state.launchAt && fresh && !ended;
  const seconds = countdown ? Math.max(0, Math.ceil((Date.parse(state.launchAt!) - now) / 1000)) : null;
  const defaultFcProfileDetail = "Gateway applies and reads back the supported FC profile before upload";
  const fcProfileCheckDetail = fresh
    ? state?.readinessChecks?.find(check => check.key === "fc-profile")?.detail
    : undefined;
  const fcBlocker = fresh
    ? (state?.fcProfileError?.trim()
      || (fcProfileCheckDetail && fcProfileCheckDetail !== defaultFcProfileDetail ? fcProfileCheckDetail : null))
    : null;
  const isFailed = Boolean(fresh && (state?.stage === "Failed" || state?.stage === "Unknown"));
  const alertDetail = error || fcBlocker || (isFailed ? state?.message ?? null : null);
  const alertTitle = error
    ? "Command failed"
    : isFailed || fcBlocker
      ? "Action blocked by flight controller check"
      : "";
  const pendingChecks = fresh && state?.readinessChecks
    ? state.readinessChecks.filter(check => !check.satisfied)
    : [];
  return <div className={styles.controls} aria-label="Pilot aircraft controls">
    {alertDetail && <div className={styles.blockerAlert} role="alert">
      <div className={styles.blockerIcon} aria-hidden="true">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
      </div>
      <div className={styles.blockerBody}>
        <div className={styles.blockerHeader}>
          <span className={styles.blockerBadge}>BLOCKED</span>
          <strong className={styles.blockerTitle}>{alertTitle}</strong>
        </div>
        <p className={styles.blockerMessage}>{alertDetail}</p>
        {isFailed && fcBlocker && state?.message && state.message !== fcBlocker && (
          <p className={styles.blockerSubtext}>{state.message}</p>
        )}
      </div>
    </div>}
    {state && <>
      <div className={countdown ? styles.countdown : isFailed ? styles.statusFailed : styles.status} role="status" aria-live="polite">
        {countdown ? <><strong>{seconds ? `TAKEOFF IN ${seconds}s` : "WAITING FOR FC MISSION START"}</strong><span>FC confirmed ARM. Keep this screen online and the takeoff area clear.</span></>
          : <><strong>{!fresh ? "FC STATUS STALE" : state.armed === true ? "ARMED" : state.armed === false ? "DISARMED" : "ARM STATUS UNKNOWN"}</strong><span>{state.message}</span></>}
      </div>
      <p>FC mission: <strong>{!fresh ? "Status expired" : state.uploadVerified ? "Upload and read-back verified" : "Not verified"}</strong>. Automatic ARM requires your agreement, passing FC pre-arm checks and a verified mission, including when connecting after the scheduled start.</p>
      <p>FC Home: {fresh && state.homeLatitudeDegrees != null && state.homeLongitudeDegrees != null
        ? `${state.homeLatitudeDegrees.toFixed(7)}, ${state.homeLongitudeDegrees.toFixed(7)} · ${state.homeAltitudeMslMeters ?? "unknown"} m MSL`
        : "Waiting for fresh Home from the bound flight controller"}. This is the FC reference, not a map-click estimate.</p>
      {state.reason && <p className={styles.blockerSubtext}>{state.reason}</p>}
      {!alertDetail && state.readinessChecks && state.readinessChecks.length > 0 && (
        pendingChecks.length > 0 ? (
          <div className={styles.pendingHint} role="status">
            <div className={styles.pendingHintHeader}>
              <span className={styles.pendingBadge}>ACTION REQUIRED</span>
              <strong>{pendingChecks.length} of {state.readinessChecks.length} readiness {pendingChecks.length === 1 ? "check" : "checks"} still pending</strong>
            </div>
          </div>
        ) : fresh ? (
          <div className={styles.readyHint} role="status">
            <div className={styles.readyHintHeader}>
              <span className={styles.readyBadge}>ALL READY</span>
              <strong>{state.readinessChecks.length}/{state.readinessChecks.length} readiness checks complete</strong>
            </div>
          </div>
        ) : null
      )}
      {state.readinessChecks && <details className={styles.readiness} open>
        <summary>Flight readiness <span>{fresh ? `${state.readinessChecks.filter(check => check.satisfied).length}/${state.readinessChecks.length} complete` : "Status expired"}</span></summary>
        <ul>{state.readinessChecks.map(check => {
          const isReady = Boolean(check.satisfied && fresh);
          return <li key={check.key} data-ready={isReady}>
            <strong data-ready={isReady}>{!fresh ? "Unknown" : isReady ? "✓ Complete" : "Pending"}</strong>
            <div><b>{check.label}</b><small>{!fresh ? "Waiting for a fresh server status" : check.detail}</small></div>
          </li>;
        })}</ul>
      </details>}
      {state.recoveryAssessment && <details className={styles.readiness}>
        <summary>Recovery preparation <span>Planning only</span></summary>
        <p>Declared energy budget: {fresh && state.recoveryAssessment.availableEnergyWh != null ? `${state.recoveryAssessment.availableEnergyWh.toFixed(2)} Wh · reserve ${state.recoveryAssessment.reserveEnergyWh?.toFixed(2)} Wh` : "Waiting for measured data and fresh telemetry"}.</p>
        <p>Site inspections and energy measurements are declarations reviewed with the plan. They do not authorize a recovery maneuver.</p>
        {state.recoveryAssessment.sites.length > 0 && <div className={styles.siteTable}><table><thead><tr><th>Site</th><th>Direct distance</th><th>Energy + reserve</th><th>Declared survey</th></tr></thead><tbody>{state.recoveryAssessment.sites.map(site => <tr key={site.siteId}><td>{site.siteId}</td><td>{fresh && site.distanceMeters != null ? `${site.distanceMeters.toFixed(0)} m` : "Unavailable"}</td><td>{fresh && site.requiredEnergyWh != null ? `${site.requiredEnergyWh.toFixed(2)} + ${state.recoveryAssessment?.reserveEnergyWh?.toFixed(2) ?? "?"} Wh · ${site.fitsDeclaredEnergyBudget ? "within declared budget" : "insufficient budget"}` : "Missing data"}</td><td>{fresh && site.surveyDeclaredCurrent ? "Current declaration" : "Required / refresh"}</td></tr>)}</tbody></table></div>}
        <ul>{state.recoveryAssessment.missingData.map(reason => <li key={reason}>{reason}</li>)}</ul>
      </details>}
      <div className={styles.actions}>
        <p>{state.stage === "Landing"
          ? `Landing command active: flying to WP${state.landTarget?.waypointSequence ?? "?"}, hovering ${state.landTarget?.hoverSeconds ?? 5}s, then switching to LAND mode.`
          : state.startRequested && state.stage === "Uploading"
            ? "Uploading the verified mission to the flight controller. ARM & takeoff will begin automatically once FC read-back succeeds."
            : confirmed
              ? "Click ARM & START MISSION to upload (if needed), arm and launch immediately before the planned end time."
              : "Click ARM & START MISSION to upload the route to the FC, arm and launch. Use ARM / DISARM ON GROUND to test arming safely on the ground."}</p>
        {state.missionStatus === "Approved" && (
          <button type="button" className="module-primary" disabled={busy || !fresh || !state.enabled || !state.canStart || !state.compiledHash} onClick={() => void act("start")}>
            {state.stage === "Uploading" && state.startRequested ? "STARTING — UPLOADING MISSION TO FC…" : state.stage === "Arming" ? "STARTING — ARMING FC…" : ["Countdown", "Starting", "AwaitingFlight"].includes(state.stage) ? "STARTING — LAUNCHING MISSION…" : state.stage === "Running" ? "MISSION IN PROGRESS" : "ARM & START MISSION"}
          </button>
        )}
        {state.armed === true ? (
          <button
            type="button"
            className="module-secondary"
            disabled={busy || !fresh || !state.enabled || state.stage === "Disarming"}
            onClick={() => void act("disarm")}
          >
            {state.stage === "Disarming" ? "DISARMING…" : "DISARM ON GROUND"}
          </button>
        ) : (
          <button
            type="button"
            className="module-secondary"
            disabled={busy || !fresh || !state.enabled || !state.canArmTest}
            onClick={() => void act("arm")}
          >
            {state.stage === "ArmingTest" ? "ARMING ON GROUND…" : "ARM ON GROUND"}
          </button>
        )}
        {(state.canEndMission || state.stage === "Landing") && (
          <button
            type="button"
            className="module-danger"
            disabled={busy || !fresh || !state.enabled || state.stage === "Landing"}
            onClick={() => void act("end")}
          >
            {state.stage === "Landing" ? "LANDING AT NEAREST WAYPOINT…" : "END MISSION (LAND NEAREST WP)"}
          </button>
        )}
        {["Uploading", "Arming", "Countdown"].includes(state.stage) && <button type="button" className="module-secondary" disabled={busy} onClick={() => void act("cancel")}>CANCEL TAKEOFF</button>}
      </div>
      {state.stage === "Cancelled" && state.armed === true && <p>Takeoff cancelled. The aircraft remains armed; use DISARM while on the ground.</p>}
      <button className="module-secondary" disabled={busy || ended || state.armed === true || ["Arming", "Countdown", "Starting", "Running"].includes(state.stage)} aria-expanded={editing} onClick={() => setEditing(value => !value)}>FC MISSION SETTINGS</button>
      {editing && <form className={styles.settings} onSubmit={save}>
        <p>Saving settings withdraws the previous confirmation. When command execution is enabled, the connected, disarmed FC receives the mission automatically; upload never arms the aircraft.</p>
        <label>Firmware<select name="firmware" defaultValue={state.options?.firmwareTarget ?? "ArduPilot"}><option>ArduPilot</option><option>PX4</option></select></label>
        <label>Waypoint acceptance radius (m)<input name="radius" type="number" step="any" min="0.01" required defaultValue={state.options?.acceptanceRadiusMeters ?? ""} /></label>
        <label>Yaw policy<select name="yaw" defaultValue={state.options?.yawPolicy ?? "Autopilot"}><option>Autopilot</option><option>Fixed</option></select></label>
        <label>Fixed yaw angle (degrees, only for Fixed)<input name="angle" type="number" step="any" min="0" max="359.99" defaultValue={state.options?.yawDegrees ?? ""} /></label>
        <label>Hover duration (seconds, required for Hover nodes)<input name="hover" type="number" step="any" min="0.01" defaultValue={state.options?.hoverDurationSeconds ?? ""} /></label>
        <label>Landing ground altitude (m, in the mission altitude frame)<input name="ground" type="number" step="any" defaultValue={state.options?.landingGroundAltitudeMeters ?? ""} /></label>
        <p>ArduCopter lands using its onboard landing detector; ground elevation is optional. PX4 requires explicit ground elevation.</p>
        <label><input name="recovery" type="checkbox" defaultChecked={state.options?.configureRecovery ?? false} />Apply extended FC recovery profile (optional; requires calibrated battery settings)</label>
        <button className="module-primary" disabled={busy}>SAVE AND PREPARE FC MISSION</button>
      </form>}
    </>}
  </div>;
}
