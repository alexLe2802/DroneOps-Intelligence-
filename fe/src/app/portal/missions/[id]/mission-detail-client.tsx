"use client";

import { formatVietnamDateTime } from "@/lib/portal/vietnam-time";

import Link from "next/link";
import { archiveHref } from "@/lib/portal/analytics-scope";
import { useRouter } from "next/navigation";
import { formatAutomaticLimits } from "@/lib/portal/automatic-flight-limits";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AccountRole } from "@/lib/auth/types";
import { cancelMission, getGeofences, getMission, getMissionHistory, submitMission, confirmHighRiskMission, cancelHighRiskMission, validateMission } from "@/lib/portal/client";
import { missionActions, reviewHistory, validationState } from "@/lib/portal/mission-review";
import type { Geofence, MissionDetail, MissionUpdateSummary, MissionValidationResult } from "@/lib/portal/types";
import { ModuleError, ModuleLoading } from "../../module-state";
import MissionMap from "../mission-map";
import dialogStyles from "./mission-dialog.module.css";

import MissionPlanComparison from "../mission-plan-comparison";
import MissionPermits from "../mission-permits";
import MissionEvidencePanel from "../mission-evidence-panel";
import MissionValidationEvidence from "../mission-validation-evidence";
import HighRiskConfirmation from "../new/high-risk-confirmation";
import MissionPlannerTools from "../mission-planner-tools";
import MissionSimulationModal from "../mission-simulation-modal";

const formatDate = (value: string | null) => value ? formatVietnamDateTime(value) : "Not scheduled";
const formatStatus = (value: string) => value === "TakeOff" ? "Takeoff" : value === "Return" ? "Return/RTL" : value.replace(/([A-Z])/g, " $1").trim();
const statusKey = (value: string) => value.toLowerCase().replaceAll(" ", "");
type MissionDialog = "cancel" | null;
type BusyAction = "validate" | "start" | "cancel" | "submit" | null;

export default function MissionDetailClient({ id, role, actorId }: { id: string; role: AccountRole; actorId: string }) {
  const router = useRouter();
  const [mission, setMission] = useState<MissionDetail | null>(null);
  const [geofences, setGeofences] = useState<Geofence[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [validation, setValidation] = useState<MissionValidationResult | null>(null);
  const [validatedAt, setValidatedAt] = useState<Date | null>(null);
  const [dialog, setDialog] = useState<MissionDialog>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [busy, setBusy] = useState<BusyAction>(null);
  const actionPending = useRef(false);
  const submitOperation = useRef<string | null>(null);
  const [riskOpen, setRiskOpen] = useState(false);
  const [riskBusy, setRiskBusy] = useState<"confirm" | "cancel" | null>(null);
  const [planHistory, setPlanHistory] = useState<MissionUpdateSummary[]>([]);
  const [waypointVersion, setWaypointVersion] = useState("");
  const [evidenceVersion, setEvidenceVersion] = useState(0);
  const [simOpen, setSimOpen] = useState(false);
  const actions = mission ? missionActions(mission, role, actorId) : null;

  const refreshDetail = useCallback(async () => {
    const [missionResult, historyResult] = await Promise.allSettled([getMission(id), getMissionHistory(id)]);
    if (missionResult.status === "rejected") throw missionResult.reason;
    const latest = missionResult.value;
    setMission(latest);
    setValidation(latest.validation?.updateRequestId ? null : latest.validation ?? null);
    setValidatedAt(!latest.validation?.updateRequestId && latest.validation?.checkedAt ? new Date(latest.validation.checkedAt) : null);
    if (historyResult.status === "fulfilled") setPlanHistory(reviewHistory(historyResult.value));
    setEvidenceVersion(version => version + 1);
    router.refresh();
  }, [id, router]);

  const load = useCallback(() => {
    setMission(null);
    setError(null);
    setActionError("");
    setNotice("");
    setValidation(null);
    setValidatedAt(null);
    void Promise.allSettled([getMission(id), getGeofences(), getMissionHistory(id)]).then(([missionResult, geofenceResult, historyResult]) => {
      if (missionResult.status === "rejected") {
        setError(missionResult.reason);
        return;
      }
      setMission(missionResult.value);
      setValidation(missionResult.value.validation?.updateRequestId ? null : missionResult.value.validation ?? null);
      setValidatedAt(!missionResult.value.validation?.updateRequestId && missionResult.value.validation?.checkedAt ? new Date(missionResult.value.validation.checkedAt) : null);
      setGeofences(geofenceResult.status === "fulfilled" ? geofenceResult.value : []);
      setPlanHistory(historyResult.status === "fulfilled" ? reviewHistory(historyResult.value) : []);
    });
  }, [id]);

  useEffect(() => {
    let active = true;
    void Promise.allSettled([getMission(id), getGeofences(), getMissionHistory(id)]).then(([missionResult, geofenceResult, historyResult]) => {
      if (!active) return;
      if (missionResult.status === "rejected") {
        setError(missionResult.reason);
        return;
      }
      setMission(missionResult.value);
      setValidation(missionResult.value.validation?.updateRequestId ? null : missionResult.value.validation ?? null);
      setValidatedAt(!missionResult.value.validation?.updateRequestId && missionResult.value.validation?.checkedAt ? new Date(missionResult.value.validation.checkedAt) : null);
      setGeofences(geofenceResult.status === "fulfilled" ? geofenceResult.value : []);
      setPlanHistory(historyResult.status === "fulfilled" ? reviewHistory(historyResult.value) : []);
    });
    return () => { active = false; };
  }, [id]);

  useEffect(() => {
    if (!dialog) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !actionPending.current) setDialog(null);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [dialog]);

  const duration = useMemo(() => {
    if (!mission?.startTime || !mission.endTime) return "Not available";
    const minutes = Math.max(0, Math.round((new Date(mission.endTime).getTime() - new Date(mission.startTime).getTime()) / 60000));
    return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes} min`;
  }, [mission]);

  async function runValidation() {
    if (!mission || !actions?.validate || actionPending.current) return;
    actionPending.current = true;
    setBusy("validate");
    setActionError("");
    setNotice("");
    try {
      const result = await validateMission(mission, mission.pendingUpdate?.id);
      await refreshDetail();
      setValidation(result);
      setValidatedAt(result.checkedAt ? new Date(result.checkedAt) : new Date());
    } catch (reason) {
      setValidation(null);
      setValidatedAt(null);
      setActionError(reason instanceof Error ? reason.message : "Unable to validate this mission.");
    } finally {
      actionPending.current = false;
      setBusy(null);
    }
  }

  async function confirmCancel() {
    if (!mission || !actions?.cancel || !cancelReason.trim() || actionPending.current) return;
    actionPending.current = true;
    setBusy("cancel");
    setActionError("");
    setNotice("");
    try {
      await cancelMission(mission.id, cancelReason);
      await refreshDetail();
      setCancelReason("");
      setDialog(null);
      setNotice("Mission cancelled.");
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : "Unable to cancel this mission.");
      setDialog(null);
    } finally {
      actionPending.current = false;
      setBusy(null);
    }
  }

  async function submitDraft() {
    if (!mission || !actions?.submit || actionPending.current) return;
    actionPending.current = true; setBusy("submit"); setActionError(""); setNotice("");
    try {
      submitOperation.current ??= crypto.randomUUID();
      await submitMission(mission.id, submitOperation.current);
      submitOperation.current = null;
      await refreshDetail();
      setNotice("Draft validated and sent for review. Review the submission status below.");
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : "Unable to submit the draft.");
    } finally { actionPending.current = false; setBusy(null); }
  }

  async function decideRisk(confirm: boolean) {
    const request = mission?.pendingUpdate;
    if (actionPending.current) return;
    setActionError("");
    setNotice("");
    setRiskOpen(false);
    if (!request?.id || (confirm && !request.validation?.id)) {
      setActionError("Missing review information. Reload the mission and check its latest validation.");
      return;
    }
    actionPending.current = true;
    setRiskBusy(confirm ? "confirm" : "cancel");
    try {
      if (confirm) await confirmHighRiskMission(id, request.id, request.validation!.id!);
      else await cancelHighRiskMission(id, request.id);
      setNotice(confirm ? "High risk confirmed successfully." : "Proposal withdrawn successfully.");
      try {
        await refreshDetail();
      } catch {
        setActionError("Decision saved. Reload to see the latest mission status.");
      }
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : "Unable to save the pilot decision.");
    }
    finally { actionPending.current = false; setRiskBusy(null); }
  }

  if (error) return <ModuleError error={error} retry={load} />;
  if (!mission) return <ModuleLoading label="Loading mission details" />;
  const isManager = role === "operation_manager";
  const currentStatus = statusKey(mission.status);
  const readinessValidation = [validation, mission.validation, mission.latestValidation, mission.preflightValidation]
    .filter(result => !result?.updateRequestId)
    .filter((result): result is MissionValidationResult => result != null)
    .sort((a, b) => new Date(b.checkedAt ?? 0).getTime() - new Date(a.checkedAt ?? 0).getTime())[0];
  const readinessStatus = readinessValidation ? validationState(readinessValidation) : "AwaitingPreflight";
  const battery = readinessValidation?.battery ?? null;
  const readinessHref = readinessValidation?.id
    ? `/portal/validation-results?missionId=${encodeURIComponent(id)}&runId=${encodeURIComponent(readinessValidation.id)}`
    : `/portal/validation-results?missionId=${encodeURIComponent(id)}`;
  const versionHistory = (() => {
    const merged = [...planHistory];
    if (mission.pendingUpdate && !merged.some(item => item.id === mission.pendingUpdate?.id)) {
      merged.unshift(mission.pendingUpdate);
    }
    return reviewHistory(merged);
  })();
  const waypointVersionOptions = [
    { id: "", label: `Current mission (${mission.waypoints.length} WP)`, shortLabel: "Current", request: null as MissionUpdateSummary | null },
    ...versionHistory.map((request, index) => {
      const version = versionHistory.length - index;
      const kind = request.isInitial ? "Initial" : "Update";
      const count = request.proposedPlan?.waypoints?.length ?? 0;
      return {
        id: request.id,
        label: `v${version} · ${kind} (${request.status}) · ${formatDate(request.createdAt)} · ${count} WP`,
        shortLabel: `v${version} · ${request.status}`,
        request,
      };
    }),
  ];
  const selectedVersionOption = waypointVersionOptions.find(option => option.id === waypointVersion) ?? waypointVersionOptions[0];
  const displayedWaypoints = selectedVersionOption.request?.proposedPlan?.waypoints ?? mission.waypoints;
  const displayedFindings = selectedVersionOption.request ? selectedVersionOption.request.validation?.findings : readinessValidation?.findings;
  const canEdit = actions?.edit;
  const canValidate = actions?.validate;
  const canCancel = actions?.cancel;
  const awaitingApproval = ["submitted", "pending", "pendingapproval", "pendingreview"].includes(currentStatus);
  const approvalTitle = currentStatus === "approved" ? "Flight authorized" : currentStatus === "rejected" ? "Changes requested" : currentStatus === "cancelled" ? "Mission cancelled" : awaitingApproval ? "Awaiting manager review" : "No decision recorded";
  const approvalCopy = currentStatus === "approved" ? "The backend reports that this mission has manager approval." : currentStatus === "rejected" ? "Edit and save the plan to run validation and send it for review again." : currentStatus === "cancelled" ? "No further approval action is available for this mission." : currentStatus === "submitted" ? "The backend accepted the submission. Manager queue visibility depends on pending-status mapping." : awaitingApproval ? "The mission is waiting for manager review. Saving changes submits a separate proposal." : "Approval evidence will appear after the plan is submitted and reviewed.";

  return <>
    <header className="module-heading mission-detail-heading">
      <div>
        <p className="module-kicker">{isManager ? "OPERATIONS / MISSION PLANNING / MISSION DETAIL" : "PILOT / MY MISSIONS / MISSION DETAIL"}</p>
        <div className="mission-title-line"><h1>{mission.name}</h1><span className={`status status-${currentStatus}`}>{formatStatus(mission.status)}</span></div>
        <p>{mission.description ?? "No mission description has been provided."}</p>
      </div>
      <div className="heading-actions">
        <Link className="module-secondary module-link" href={isManager ? "/portal/mission-planning" : "/portal/missions"}>&lt; {isManager ? "MISSION PLANNING" : "MY MISSIONS"}</Link>
        <Link className="module-secondary module-link" href={"/portal/ai-assessment?" + new URLSearchParams({ missionId: mission.id, ...(mission.pendingUpdate ? { updateRequestId: mission.pendingUpdate.id } : {}) })}>{isManager ? "Inspect risk assessment" : "Assess mission risks"}</Link>
        {canEdit && <Link className="module-primary module-link" href={`/portal/missions/${mission.id}/edit`}>EDIT PLAN</Link>}
        {(currentStatus === "approved" || currentStatus === "ready") && (
          <button type="button" className="module-primary" onClick={() => setSimOpen(true)}>
            RUN SIMULATION
          </button>
        )}
        {actions?.review && <Link className="module-primary module-link" href={`/portal/mission-approvals?missionId=${encodeURIComponent(mission.id)}`}>REVIEW REQUEST</Link>}
        {currentStatus === "cancelled" && <Link className="module-secondary module-link" href={archiveHref(new URLSearchParams({ missionId: mission.id }))}>VIEW IN FLIGHT HISTORY</Link>}
      </div>
    </header>
    {mission.automaticFlightRequested && <p className="form-warning" role="status">Automatic flight preparation requested. Keep the pilot portal open and the bound drone connected for the five-minute confirmation prompt. Aircraft launch commands are not enabled.</p>}
    {mission.detailAvailable === false && <p className="api-pending-banner" role="status"><b>MISSION DETAIL API PENDING</b> Showing the available mission summary. Route and waypoint data will appear when the backend returns a response from GET /api/missions/{mission.id}.</p>}

    <section className="mission-action-feedback" aria-label="Persisted mission validation">
      <b>Current mission flight readiness: {formatStatus(readinessStatus)}</b>
      <Link className="module-link" href={readinessHref}>View validation result</Link>
    </section>
    {battery && <section className="mission-battery-requirement" role="status" aria-label="Required departure battery">
      <div>
        <span>REQUIRED DEPARTURE BATTERY</span>
        <strong>{battery.status.toLowerCase() === "available" ? `${Math.ceil(battery.requiredBatteryPercent)}% minimum` : battery.status}</strong>
      </div>
      <p>{battery.message || "Battery requirement was calculated from this mission route."}</p>
      {battery.status.toLowerCase() === "available" && <small>{battery.estimatedFlightMinutes.toFixed(1)} min estimated flight · {battery.safetyReservePercent}% safety reserve · +{battery.weatherAdjustmentPercent}% weather adjustment</small>}
    </section>}

    {mission.pendingUpdate && <>
      <div className="mission-pending-banner" role="status">
        <span className="mission-pending-badge">{mission.pendingUpdate.isInitial ? "PENDING REVIEW" : "PENDING UPDATE"}</span>
        <p>A {mission.pendingUpdate.isInitial ? "submission" : "proposed update"} is pending review. Current mission status remains <strong>{formatStatus(mission.status)}</strong>.</p>
      </div>
      <MissionPlanComparison key={mission.pendingUpdate.id} missionId={mission.id} isInitial={mission.pendingUpdate.isInitial} current={{ automaticFlightLimits: mission.automaticFlightLimits, automaticFlightRequested: mission.automaticFlightRequested ?? false, uavId: mission.uavId ?? "", name: mission.name, description: mission.description, averageSpeedMetersPerSecond: mission.averageSpeedMetersPerSecond ?? 0, maxSpeedMetersPerSecond: mission.maxSpeedMetersPerSecond ?? 0, startTime: mission.startTime ?? "", endTime: mission.endTime ?? "", altitudeReference: mission.altitudeReference as "AGL" | "MSL" | "Relative" | null, waypoints: mission.waypoints }} proposed={mission.pendingUpdate.proposedPlan} baseUavName={mission.pendingUpdate.baseUavName ?? mission.uavName ?? mission.uavCode} proposedUavName={mission.pendingUpdate.proposedUavName ?? mission.uavName ?? mission.uavCode} validation={mission.pendingUpdate.validation} />
    </>}
    <MissionValidationEvidence missionId={id} validation={readinessValidation} />
    {["inprogress"].includes(currentStatus) && mission.validation?.stale && <p role="alert">Configured restrictions changed after this flight was approved. The flight retains its original execution snapshot; review the updated restriction evidence.</p>}
    <MissionPermits key={id + mission.status} path={`/missions/${id}/permits`} status={mission.status} manager={role === "operation_manager"} pendingPlan={!!mission.pendingUpdate} refresh={() => void refreshDetail().catch(load)} />
    <MissionEvidencePanel key={`${id}-${mission.status}-${mission.pendingUpdate?.id ?? "current"}-${evidenceVersion}`} id={id} />
    <section className="mission-command-panel" aria-label="Mission lifecycle actions">
      <div className="mission-command-state">
        <span>PRE-FLIGHT CONTROL</span>
        <strong>{mission.pendingUpdate?.requiresPilotConfirmation ? "HIGH-RISK CONFIRMATION REQUIRED" : (validation ?? readinessValidation) ? validationState(validation ?? readinessValidation) === "Pass" ? "VALIDATION PASSED" : "VALIDATION FAILED" : canValidate ? "VALIDATION REQUIRED" : formatStatus(mission.status).toUpperCase()}</strong>
        <small>{mission.pendingUpdate?.requiresPilotConfirmation ? "Mandatory checks passed, but high-risk weather or battery findings require pilot confirmation before Manager review." : (validation ?? readinessValidation) ? (validation ?? readinessValidation)!.message : canValidate ? "Submit a Draft for validation." : "Lifecycle actions are restricted by the current mission status."}</small>
      </div>
      <div className="mission-command-actions">
        {actions?.submit && <button type="button" className="mission-submit-button" disabled={busy !== null} onClick={() => void submitDraft()}>{busy === "submit" ? "SUBMITTING..." : "SUBMIT DRAFT FOR REVIEW"}</button>}
        {role === "uav_operator" && mission.createdBy === actorId && mission.pendingUpdate?.requiresPilotConfirmation && <button type="button" className="mission-submit-button" disabled={busy !== null || riskBusy !== null} onClick={() => setRiskOpen(true)}>{riskBusy ? "SAVING DECISION..." : "REVIEW HIGH RISK"}</button>}
        <button type="button" className="mission-validate-button" disabled={!canValidate || busy !== null} onClick={() => void runValidation()}>{busy === "validate" ? "VALIDATING..." : "RUN VALIDATION"}</button>
        {canCancel && <button type="button" className="mission-cancel-button" disabled={busy !== null} onClick={() => setDialog("cancel")}>CANCEL MISSION</button>}
      </div>
      {actionError && <div className="mission-action-feedback mission-command-feedback error" role="alert" aria-live="assertive"><span>{actionError}</span><button type="button" onClick={() => setActionError("")}>DISMISS</button></div>}
      {notice && <div className="mission-action-feedback mission-command-feedback success" role="status" aria-live="polite"><span>{notice}</span><button type="button" onClick={() => setNotice("")}>DISMISS</button></div>}
    </section>

    <section className="mission-detail-stats" aria-label="Mission summary">
      <article><span>UPDATE REQUEST</span><strong>{mission.pendingUpdate?.status ?? "No pending update"}</strong><small>{mission.pendingUpdate ? "PENDING REVIEW" : "CURRENT PLAN"}</small></article>
      <article><span>ASSIGNED UAV</span><strong>{mission.uavName || mission.uavCode || "UNASSIGNED"}</strong><small>{mission.uavCode || "NO AIRCRAFT"}</small></article>
      <article><span>WAYPOINTS</span><strong>{mission.waypoints.length.toString().padStart(2, "0")}</strong><small>ROUTE NODES</small></article>
      <article><span>EST. DURATION</span><strong>{duration}</strong><small>PLANNED WINDOW</small></article>
    </section>

    <section className="mission-detail-layout">
      <div className="mission-route-panel">
        <header>
          <div><p className="module-kicker">ROUTE PLAN</p><h2>{selectedVersionOption.request ? `Flight Path · ${selectedVersionOption.shortLabel}` : "Current Mission Flight Path"}</h2></div>
          {waypointVersionOptions.length > 1 && <label className="mission-waypoint-version">
            <span>VERSION</span>
            <select value={selectedVersionOption.id} onChange={event => setWaypointVersion(event.target.value)}>
              {waypointVersionOptions.map(option => <option key={option.id || "current"} value={option.id}>{option.label}</option>)}
            </select>
          </label>}
        </header>
        {displayedWaypoints.length > 0 ? <MissionMap altitudeReference={selectedVersionOption.request?.proposedPlan?.altitudeReference ?? mission.altitudeReference} automaticFlight={Boolean(selectedVersionOption.request?.proposedPlan?.automaticFlightRequested ?? mission.automaticFlightRequested)} waypoints={displayedWaypoints} geofences={geofences} readOnly findings={displayedFindings} /> : <div className="mission-route-empty"><span>⌁</span><h3>Route data unavailable</h3><p>No waypoint data was returned for this version.</p></div>}
      </div>
      <aside className="mission-overview-panel">
        <header><p className="module-kicker">MISSION RECORD</p><h2>Plan Overview</h2></header>
        <dl>
          <div><dt>Status</dt><dd>{formatStatus(mission.status)}</dd></div>
          <div><dt>Start time</dt><dd>{formatDate(mission.startTime)}</dd></div>
          <div><dt>End time</dt><dd>{formatDate(mission.endTime)}</dd></div>
          <div><dt>Average speed</dt><dd>{mission.averageSpeedMetersPerSecond == null ? "Not provided" : `${mission.averageSpeedMetersPerSecond} m/s`}</dd></div>
          <div><dt>Maximum speed</dt><dd>{mission.maxSpeedMetersPerSecond == null ? "Not provided" : `${mission.maxSpeedMetersPerSecond} m/s`}</dd></div>
          {mission.automaticFlightRequested && <div><dt>Automatic operating envelope</dt><dd>{formatAutomaticLimits(mission.automaticFlightLimits)}</dd></div>}
          <div><dt>Created</dt><dd>{mission.createdAt ? formatDate(mission.createdAt) : "Not provided"}</dd></div>
        </dl>
      </aside>
    </section>

    <section className="mission-waypoint-panel">
      <header>
        <div><p className="module-kicker">ROUTE MANIFEST</p><h2>{selectedVersionOption.request ? `Waypoint Sequence · ${selectedVersionOption.shortLabel}` : "Waypoint Sequence"}</h2></div>
        <div className="mission-waypoint-header-actions">
          {waypointVersionOptions.length > 1 && <label className="mission-waypoint-version">
            <span>VERSION</span>
            <select value={selectedVersionOption.id} onChange={event => setWaypointVersion(event.target.value)}>
              {waypointVersionOptions.map(option => <option key={option.id || "current"} value={option.id}>{option.label}</option>)}
            </select>
          </label>}
          <MissionPlannerTools
            missionId={mission.id}
            missionName={selectedVersionOption.request?.proposedPlan?.name ?? mission.name}
            altitudeReference={selectedVersionOption.request?.proposedPlan?.altitudeReference ?? mission.altitudeReference}
            averageSpeedMetersPerSecond={selectedVersionOption.request?.proposedPlan?.averageSpeedMetersPerSecond ?? mission.averageSpeedMetersPerSecond}
            waypoints={displayedWaypoints}
          />
          <span className="mission-waypoint-count">{displayedWaypoints.length} TOTAL</span>
        </div>
      </header>
      <div className="mission-waypoint-table-wrap">
        <table className="mission-waypoint-table">
          <thead><tr><th>SEQ</th><th>LATITUDE</th><th>LONGITUDE</th><th>ALTITUDE</th><th>ACTION</th></tr></thead>
          <tbody>{displayedWaypoints.length > 0 ? displayedWaypoints.map((point, index) => <tr key={`${selectedVersionOption.id || "current"}-${point.sequenceOrder}-${index}`}><td><b>{String(point.sequenceOrder).padStart(2, "0")}</b></td><td>{point.latitude.toFixed(6)}</td><td>{point.longitude.toFixed(6)}</td><td>{point.altitude} m</td><td><span>{formatStatus(point.actionType)}</span></td></tr>) : <tr><td className="mission-waypoint-empty" colSpan={5}>Waypoint data is waiting for the mission detail API.</td></tr>}</tbody>
        </table>
      </div>
    </section>

    <section className="mission-review-grid">
      <article><span className={`review-state ${busy === "validate" ? "running" : validationState(validation) === "Pass" ? "passed" : validation ? "failed" : "pending"}`}>{busy === "validate" ? "..." : validationState(validation) === "Pass" ? "OK" : validation ? "!" : "--"}</span><div><p className="module-kicker">BACKEND VALIDATION</p><h2>{busy === "validate" ? "Validation in progress" : validationState(validation) === "Pass" ? "Pre-flight check passed" : validation ? "Pre-flight check failed" : "Not validated"}</h2><p>{validation?.message ?? "No persisted validation result is available for this mission."}</p>{validatedAt && <time>Checked {formatVietnamDateTime(validatedAt)}</time>}</div></article>
      <article><span className={`review-state ${currentStatus === "approved" ? "passed" : currentStatus === "rejected" || currentStatus === "cancelled" ? "failed" : awaitingApproval ? "running" : ""}`}>{currentStatus === "approved" ? "OK" : currentStatus === "rejected" || currentStatus === "cancelled" ? "!" : awaitingApproval ? "..." : "--"}</span><div><p className="module-kicker">MANAGER APPROVAL</p><h2>{approvalTitle}</h2><p>{approvalCopy}</p></div></article>
    </section>

    {riskOpen && mission.pendingUpdate && <HighRiskConfirmation mission={{ ...mission, ...mission.pendingUpdate.proposedPlan, validation: mission.pendingUpdate.validation }} busy={riskBusy} onClose={() => setRiskOpen(false)} onConfirm={() => void decideRisk(true)} onCancel={() => void decideRisk(false)} />}
    {dialog && <div className="mission-dialog-backdrop" role="presentation">
      <section className="mission-dialog" role="dialog" aria-modal="true" aria-labelledby="mission-dialog-title">
        <header>
          <div><p className="module-kicker">MISSION LIFECYCLE · CANCELLATION</p><h2 id="mission-dialog-title">Cancel this mission plan?</h2></div>
          <button type="button" aria-label="Close cancellation dialog" disabled={busy !== null} onClick={() => setDialog(null)}>x</button>
        </header>
        <div className="mission-dialog-body">
          <p>The mission remains in the audit history with status Cancelled. This action does not send a stop or return-to-home command to an aircraft.</p>
          <dl>
            <div><dt>Mission</dt><dd>{mission.name}</dd></div>
            <div><dt>Current status</dt><dd>{formatStatus(mission.status)}</dd></div>
          </dl>
          <label>
            <span className={dialogStyles.reasonHeading}>CANCELLATION REASON <b>REQUIRED</b></span>
            <textarea autoFocus rows={4} maxLength={1000} value={cancelReason} placeholder="Describe why this mission plan is being cancelled..." onChange={event => setCancelReason(event.target.value)} />
          </label>
          <small className={dialogStyles.counter}>{cancelReason.length} / 1000</small>
        </div>
        <footer>
          <button className={dialogStyles.back} type="button" disabled={busy !== null} onClick={() => setDialog(null)}>BACK</button>
          <button className={dialogStyles.confirm} type="button" disabled={busy !== null || !cancelReason.trim()} onClick={() => void confirmCancel()}>{busy === "cancel" ? "CANCELLING..." : "CONFIRM CANCELLATION"}</button>
        </footer>
      </section>
    </div>}
    {simOpen && (
      <MissionSimulationModal
        missionId={mission.id}
        missionName={mission.name}
        open={simOpen}
        onClose={() => setSimOpen(false)}
      />
    )}
  </>;
}
