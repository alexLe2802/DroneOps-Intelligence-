"use client";

import { Download } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { getUavReviews, setManagedUavStatus } from "@/lib/portal/client";
import type { CreateUavRequest, UavReviewState } from "@/lib/portal/types";
import { formatVietnamDate } from "@/lib/portal/vietnam-time";
import styles from "./uav-review.module.css";

const fields: [keyof CreateUavRequest, string][] = [
  ["code", "Code"], ["name", "Name"], ["manufacturer", "Manufacturer"], ["model", "Model"], ["serialNumber", "Serial number"],
  ["weightKg", "Weight (kg)"],
  ["batteryType", "Battery type"], ["batteryCapacityMah", "Capacity (mAh)"], ["batteryVoltage", "Nominal voltage (V)"], ["batteryMaxVoltage", "Full-charge voltage (V)"], ["batteryCellCount", "Cells"],
  ["maxFlightTimeMinutes", "Endurance (min)"], ["maxRangeKm", "Range (km)"], ["maxSpeedKmh", "Speed (km/h)"], ["maxWindSpeedMps", "Wind limit (m/s)"], ["maxOperatingAltitudeMeters", "Altitude limit (m)"], ["purchaseDate", "Purchase date"]
];
const display = (value: unknown) => value == null || value === "" ? "Not provided" : String(value);
const documentLink = (id?: string | null) => id
  ? <a className={styles.downloadBtn} href={`/api/documents/${id}`} download><Download size={15} aria-hidden="true" /><span>Download PDF</span></a>
  : <span className={styles.noDoc}>No document recorded</span>;
const date = (value: string | null) => value ? formatVietnamDate(value) : "Not recorded";
type Action = "approve" | "reject" | "activate" | "deactivate";

export default function UavReviewPanel({ uavId, manager = false, onDecision }: { uavId: string; manager?: boolean; onDecision?: () => void }) {
  const tableCaptionId = useId();
  const [state, setState] = useState<UavReviewState | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [revision, setRevision] = useState(0);
  const [reason, setReason] = useState("");
  const [notice, setNotice] = useState("");
  const pending = useRef(false);
  useEffect(() => {
    let active = true;
    getUavReviews(uavId).then(value => { if (active) setState(value); }).catch(value => { if (active) setError(value instanceof Error ? value.message : "Review evidence unavailable."); });
    return () => { active = false; };
  }, [uavId, revision]);
  function reload() { setState(null); setError(""); setStale(false); setReason(""); setRevision(value => value + 1); }
  async function decide(targetAction: Action) {
    if (!state || pending.current || stale || !reason.trim()) return;
    pending.current = true; setBusy(true); setError("");
    try {
      await setManagedUavStatus(uavId, targetAction, { expectedVersion: state.registryVersion, requestId: targetAction === "approve" || targetAction === "reject" ? state.pending?.id : null, reason: reason.trim() });
      setNotice("Decision saved. Reloaded current information and review history.");
      window.dispatchEvent(new Event("droneops:notifications-refresh"));
      reload(); onDecision?.();
    } catch (value) { setError(value instanceof Error ? value.message : "Decision failed."); setStale(true); }
    finally { pending.current = false; setBusy(false); }
  }
  const reviewable = Boolean(state?.pending || state?.status === "Pending" || state?.status === "Pending Review");
  const canDeactivate = state?.status === "Active";
  const canReactivate = state?.status === "Inactive" && state.hasApprovedInformation;
  const hasManagerActions = reviewable || canDeactivate || canReactivate;
  const hasFieldChanges = state?.pending ? fields.some(([key]) => state.current[key] !== state.pending!.proposed[key]) : false;
  const isInitialRegistration = Boolean(state?.pending && !state.hasApprovedInformation && !hasFieldChanges);
  const showProposedDocRow = Boolean(
    state?.pending && (state.hasApprovedInformation || state.pending.proposed.manufacturerDocumentId !== state.current.manufacturerDocumentId)
  );
  return <section className={styles.panel}>
    <header><div><span className={styles.eyebrow}>APPROVAL & OPERATIONS</span><h3>UAV information review</h3></div><button type="button" disabled={busy} onClick={reload}>Reload review</button></header>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error} Reload before trying another decision.</p>}
    {!state ? <p>Review evidence {error ? "unavailable" : "loading…"}</p> : <>
      <div className={styles.docBox}>
        <div className={styles.docHeader}>
          <div>
            <h4>Manufacturer documentation</h4>
            <p className={styles.docLabel}>{state.hasApprovedInformation ? "Approved manufacturer certificate / specification PDF" : "Submitted registration document"}</p>
          </div>
          {documentLink(state.current.manufacturerDocumentId)}
        </div>
        {showProposedDocRow && state.pending && <div className={styles.docRow}><span>Proposed replacement document</span>{documentLink(state.pending.proposed.manufacturerDocumentId)}</div>}
      </div>
      <div className={styles.statusRow}>
        <span className={styles.statusLabel}>Operational status</span>
        <strong className={styles.statusPill}>{state.status}</strong>
        <span className={styles.statusNote}>{state.hasApprovedInformation ? "Approved information stays in use until a new proposal is approved." : "This registration has not yet been approved. Current information is submitted evidence."}</span>
      </div>
      {state.pending ? <>
        <p className={styles.pendingMeta}>Pending {state.pending.kind} · Submitted by <strong>{state.pending.submittedByName || "Operator"}</strong> · {date(state.pending.submittedAt)}</p>
        <div className={styles.table} tabIndex={0} role="region" aria-labelledby={tableCaptionId}>
          {isInitialRegistration ? (
            <table className={styles.singleColumn}>
              <caption id={tableCaptionId}>Submitted registration information</caption>
              <thead><tr><th scope="col">Field</th><th scope="col">Submitted value</th></tr></thead>
              <tbody>{fields.map(([key, label]) => <tr key={key}><th scope="row">{label}</th><td>{display(state.pending!.proposed[key])}</td></tr>)}</tbody>
            </table>
          ) : (
            <table>
              <caption id={tableCaptionId}>Current information compared with proposal</caption>
              <thead><tr><th scope="col">Field</th><th scope="col">{state.hasApprovedInformation ? "Approved current" : "Current registration"}</th><th scope="col">Proposed</th></tr></thead>
              <tbody>{fields.map(([key, label]) => <tr key={key}><th scope="row">{label}</th><td>{display(state.current[key])}</td><td>{display(state.pending!.proposed[key])}{state.current[key] !== state.pending!.proposed[key] && <strong className={styles.changed}>Changed</strong>}</td></tr>)}</tbody>
            </table>
          )}
        </div>
      </> : <p className={styles.empty}>No pending information proposal.</p>}
      <p className={styles.hint}>Changes are blocked during active flight.</p>
      {manager && hasManagerActions && <div className={styles.confirm}>
        <label>Decision reason<textarea required maxLength={500} placeholder="Enter decision reason before selecting an action…" value={reason} disabled={busy || stale} onChange={event => setReason(event.target.value)} /></label>
        <div className={styles.actions}>
          {reviewable && <><button type="button" className={styles.primary} disabled={busy || stale || !reason.trim()} onClick={() => void decide("approve")}>{busy ? "Saving…" : "Approve"}</button><button type="button" className={styles.danger} disabled={busy || stale || !reason.trim()} onClick={() => void decide("reject")}>{busy ? "Saving…" : "Reject"}</button></>}
          {canDeactivate && <button type="button" className={styles.danger} disabled={busy || stale || !reason.trim()} onClick={() => void decide("deactivate")}>{busy ? "Saving…" : "Deactivate UAV"}</button>}
          {canReactivate && <button type="button" className={styles.primary} disabled={busy || stale || !reason.trim()} onClick={() => void decide("activate")}>{busy ? "Saving…" : "Reactivate UAV"}</button>}
        </div>
      </div>}
      <details className={styles.history}><summary>Review &amp; status history <span>{state.history.length} recorded</span></summary>
      <p className={styles.hint}>Record version {state.registryVersion}. Aircraft image checks are separate from information approval.</p>
      {state.legacyHistoryUnavailable && <p>Earlier submission/reviewer evidence is unavailable. Historical approval dates are not reconstructed.</p>}
      {state.history.length ? <ol>{state.history.map(row => <li key={row.id}>
        <strong>{row.kind} · {row.status}</strong>
        <p>Submitted by: <strong>{row.submittedByName || (row.submittedBy ? "Operator" : "Not recorded")}</strong> · {date(row.submittedAt)}</p>
        <p>Reviewed by: <strong>{row.reviewedByName || (row.reviewedBy ? "Operations Manager" : "Not reviewed")}</strong> · {date(row.reviewedAt)} · Reason: {display(row.reason)}</p>
        <details><summary>Information captured in this request</summary><div className={styles.docRow}><span>Submitted manufacturer document</span>{documentLink(row.proposed.manufacturerDocumentId)}</div><dl>{fields.filter(([key]) => row.currentAtSubmission[key] !== row.proposed[key]).map(([key,label]) => <div key={key}><dt>{label}</dt><dd>{display(row.currentAtSubmission[key])} → {display(row.proposed[key])}</dd></div>)}</dl></details>
      </li>)}</ol> : <p>No recorded decisions.</p>}
      </details>
    </>}
  </section>;
}
