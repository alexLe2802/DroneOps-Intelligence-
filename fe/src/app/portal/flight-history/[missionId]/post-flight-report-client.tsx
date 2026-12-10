"use client";

import { formatVietnamDateTime } from "@/lib/portal/vietnam-time";

import Link from "next/link";
import { ArrowLeft, ChevronDown } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AccountRole } from "@/lib/auth/types";
import { getPostFlightIncidents, getPostFlightReport, getPostFlightReportRevisions, getPostFlightReportTelemetry, regeneratePostFlightReport } from "@/lib/portal/client";
import type { PostFlightIncident, PostFlightReport } from "@/lib/portal/types";
import { ModuleError, ModuleLoading } from "../../module-state";
import FlightPathMap from "./flight-path-map";
import {
  formatDebriefIncidentSummary,
  formatGroupStatusSummary,
  formatIncidentOccurrenceWindow,
  groupPostFlightIncidents,
  summarizeIncidentKpi,
} from "./debrief-incidents";
import {
  applyTelemetryEvidenceError,
  applyTelemetryEvidenceSuccess,
  buildTelemetryTrackSegments,
  classifySafetyEvaluationTone,
  createLoadingTelemetryState,
  describeTelemetryEvidenceProvenance,
  formatSampleCoordinatePair,
  hasValidTelemetryCoordinates,
  mergeQueuedReportRevision,
  selectReportTelemetrySamples,
  sliceReportTelemetryRows,
  type TelemetryEvidenceLoadState,
} from "./debrief-telemetry";
import styles from "../flight-history.module.css";
import { archiveHref } from "@/lib/portal/analytics-scope";

const dateTime = (value: string | null) => value ? formatVietnamDateTime(value) : "Not available";
const metric = (value: number | null, unit: string, digits = 1) => value == null ? "N/A" : `${value.toFixed(digits)} ${unit}`;
const duration = (minutes: number) => minutes >= 60 ? `${Math.floor(minutes / 60)}h ${Math.round(minutes % 60)}m` : `${Math.round(minutes)}m`;
const label = (value: string) => value.replace(/([a-z])([A-Z])/g, "$1 $2");

type ReportData = { report: PostFlightReport; revisions: PostFlightReport[]; incidents: PostFlightIncident[]; unavailable: string[] };

export default function PostFlightReportClient({ missionId, role, returnScope = "" }: { missionId: string; role: AccountRole; returnScope?: string }) {
  const [data, setData] = useState<ReportData | null>(null);
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);
  const [telemetryState, setTelemetryState] = useState<TelemetryEvidenceLoadState | null>(null);
  const [evidenceExpanded, setEvidenceExpanded] = useState(false);
  const [showAllSamples, setShowAllSamples] = useState(false);
  const [expandedIncidentTypes, setExpandedIncidentTypes] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const [reason, setReason] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const selectedReportIdRef = useRef<string | null>(null);
  const telemetryAbortRef = useRef<AbortController | null>(null);

  // Cancel the earlier request so switching versions cannot show the previous report's samples.
  const loadTelemetryForReport = useCallback(async (targetReportId: string, clearPrevious = true) => {
    telemetryAbortRef.current?.abort();
    const controller = new AbortController();
    telemetryAbortRef.current = controller;
    if (clearPrevious) {
      setTelemetryState(createLoadingTelemetryState(targetReportId));
    } else {
      setTelemetryState(current =>
        current && current.reportId === targetReportId ? current : createLoadingTelemetryState(targetReportId),
      );
    }
    try {
      const evidence = await getPostFlightReportTelemetry(missionId, targetReportId, controller.signal);
      if (controller.signal.aborted) return;
      setTelemetryState(current =>
        applyTelemetryEvidenceSuccess(current ?? createLoadingTelemetryState(targetReportId), evidence),
      );
    } catch {
      if (controller.signal.aborted) return;
      setTelemetryState(current =>
        applyTelemetryEvidenceError(current ?? createLoadingTelemetryState(targetReportId), targetReportId),
      );
    }
  }, [missionId]);

  const load = useCallback(async () => {
    setError(null);
    try {
      const report = await getPostFlightReport(missionId);
      const [revisions, incidents] = await Promise.allSettled([
        getPostFlightReportRevisions(missionId),
        getPostFlightIncidents(missionId),
      ]);
      const revisionList = revisions.status === "fulfilled" ? revisions.value : [report];
      setData({
        report,
        revisions: revisionList,
        incidents: incidents.status === "fulfilled" ? incidents.value : [],
        unavailable: [["Report revisions", revisions.status], ["Incidents", incidents.status]]
          .filter(([, status]) => status === "rejected")
          .map(([name]) => name),
      });
      const currentSelection = selectedReportIdRef.current;
      const targetReport = (currentSelection
        ? revisionList.find(item => item.reportId === currentSelection)
        : null) ?? report;
      void loadTelemetryForReport(targetReport.reportId, false);
    } catch (reasonValue) { setError(reasonValue); }
  }, [loadTelemetryForReport, missionId]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => {
      window.clearTimeout(timer);
      telemetryAbortRef.current?.abort();
    };
  }, [load]);

  const activeReport = useMemo(() => {
    if (!data) return null;
    if (!selectedReportId) return data.report;
    return data.revisions.find(item => item.reportId === selectedReportId)
      ?? (data.report.reportId === selectedReportId ? data.report : data.report);
  }, [data, selectedReportId]);

  const incidentsUnavailable = data ? data.unavailable.includes("Incidents") : false;
  const incidentGroups = useMemo(
    () => (data && !incidentsUnavailable ? groupPostFlightIncidents(data.incidents) : []),
    [data, incidentsUnavailable],
  );

  useEffect(() => {
    const status = activeReport?.generationStatus;
    if (status !== "Queued" && status !== "Generating") return;
    const timer = window.setInterval(() => void load(), 5_000);
    return () => window.clearInterval(timer);
  }, [activeReport?.generationStatus, load]);

  useEffect(() => {
    if (!dialogOpen) return;
    const close = (event: KeyboardEvent) => { if (event.key === "Escape" && !pending.current) setDialogOpen(false); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [dialogOpen]);

  function toggleIncidentType(typeKey: string) {
    setExpandedIncidentTypes(current => ({ ...current, [typeKey]: !current[typeKey] }));
  }

  function selectRevision(reportId: string) {
    if (activeReport?.reportId === reportId) return;
    selectedReportIdRef.current = reportId;
    setSelectedReportId(reportId);
    setShowAllSamples(false);
    void loadTelemetryForReport(reportId, true);
  }

  async function regenerate() {
    if (!reason.trim() || pending.current) return;
    pending.current = true; setBusy(true); setError(null); setNotice("");
    try {
      const response = await regeneratePostFlightReport(missionId, reason);
      const nextReport = response.data;
      selectedReportIdRef.current = nextReport.reportId;
      setSelectedReportId(nextReport.reportId);
      setShowAllSamples(false);
      setData(current => current ? {
        ...current,
        report: nextReport,
        revisions: mergeQueuedReportRevision(current.revisions, nextReport),
      } : current);
      setNotice(response.message || "Report regeneration queued.");
      setReason(""); setDialogOpen(false);
      void loadTelemetryForReport(nextReport.reportId, true);
    } catch (reasonValue) { setError(reasonValue); setDialogOpen(false); }
    finally { pending.current = false; setBusy(false); }
  }

  if (error && !data) return <ModuleError error={error} retry={() => void load()} />;
  if (!data || !activeReport) return <ModuleLoading label="Loading post-flight report" />;

  const { revisions, incidents, unavailable } = data;
  const activeExecutionRoute = activeReport.executionRoute ?? data.report.executionRoute;
  const available = activeReport.generationStatus === "Available";
  const provenance = describeTelemetryEvidenceProvenance(telemetryState, activeReport.reportId, activeReport.revision);
  // Use the selected report's samples for both the map and the evidence table.
  const samples = selectReportTelemetrySamples(telemetryState, activeReport.reportId);
  const trackSegments = buildTelemetryTrackSegments(samples);
  const { rows: visibleRows, totalCount, hasMore, isPreviewTruncated, summaryText } = sliceReportTelemetryRows(samples, showAllSamples);
  const validGpsCount = samples.filter(hasValidTelemetryCoordinates).length;
  const safetyTone = classifySafetyEvaluationTone(activeReport.safetyEvaluation);
  const incidentKpi = summarizeIncidentKpi(incidentGroups, activeReport.totalIncidents, incidentsUnavailable);
  const summaryNarrative = formatDebriefIncidentSummary(
    activeReport.summary,
    incidentGroups,
    incidents.length,
    incidentsUnavailable,
  );
  const evidenceData = telemetryState?.reportId === activeReport.reportId ? telemetryState.data : null;
  const coveredThrough = evidenceData?.coveredTelemetryThrough ?? activeReport.coveredTelemetryThrough;
  const coveredRecordsCount = evidenceData?.totalTelemetryRecords ?? activeReport.totalTelemetryRecords;
  const coverageText = provenance.kind === "loading"
    ? "LOADING COVERAGE..."
    : provenance.kind === "unavailable" || provenance.kind === "error"
      ? "EVIDENCE UNAVAILABLE"
      : coveredRecordsCount > 0 && coveredThrough
        ? `COVERED THROUGH ${dateTime(coveredThrough)}`
        : "COVERAGE UNAVAILABLE";

  return <div className={styles.reportPage}>
    <header className={styles.reportHeading}>
      <div><Link className={styles.reportBackButton} href={archiveHref(new URLSearchParams(returnScope))}><ArrowLeft size={15} strokeWidth={2} aria-hidden="true" /> BACK TO FLIGHT HISTORY</Link><p>POST-FLIGHT DEBRIEF · REVISION {activeReport.revision}{activeReport.isCurrent ? " · CURRENT" : ""}</p><h1>{activeReport.missionName}</h1></div>
      <div className={styles.reportHeadingActions}><span className={`${styles.generationState} ${styles[activeReport.generationStatus.toLowerCase()] ?? ""}`}>Report {label(activeReport.generationStatus)}</span>{role === "operation_manager" && <button type="button" onClick={() => setDialogOpen(true)} disabled={busy}>REGENERATE REPORT</button>}</div>
    </header>

    {!available && <section className={`${styles.reportNotice} ${activeReport.generationStatus === "Failed" ? styles.noticeDanger : ""}`} role="status"><b>REPORT {activeReport.generationStatus.toUpperCase()}</b><span>{activeReport.failureReason || (activeReport.generationStatus === "Outdated" ? "This report revision was superseded or invalidated by newer telemetry." : "This report is not currently available as a finalized snapshot.")}</span></section>}
    {!!unavailable.length && <section className={styles.reportNotice} role="status"><span>{unavailable.join(", ")} could not be loaded. Missing source responses do not mean zero records.</span><button type="button" onClick={() => void load()}>Retry sources</button></section>}
    {activeReport.generationStatus === "Queued" && notice && <section className={styles.reportNotice} role="status"><b>REQUEST ACCEPTED</b><span>{notice}</span><button type="button" onClick={() => setNotice("")}>DISMISS</button></section>}
    {Boolean(error) && <section className={`${styles.reportNotice} ${styles.noticeDanger}`} role="alert"><b>REQUEST FAILED</b><span>{error instanceof Error ? error.message : "Unable to process this report."}</span><button type="button" onClick={() => setError(null)}>DISMISS</button></section>}

    <section className={styles.reportMetrics} aria-label="Flight summary">
      <article><span>FLIGHT DURATION</span><strong>{activeReport.totalTelemetryRecords > 0 ? duration(activeReport.totalFlightDurationMinutes) : "N/A"}</strong></article>
      <article><span>TRACK DISTANCE</span><strong>{activeReport.totalDistanceMeters == null ? "N/A" : `${(activeReport.totalDistanceMeters / 1000).toFixed(2)} km`}</strong></article>
      <article><span>MAX ALTITUDE</span><strong>{metric(activeReport.maxAltitude, "m")}</strong></article>
      <article><span>BATTERY USE</span><strong>{activeReport.batteryConsumedPercentage == null ? "N/A" : `${activeReport.batteryConsumedPercentage}%`}</strong></article>
      <article>
        <span>INCIDENT TYPES</span>
        <strong className={incidentKpi.tone === "alert" ? styles.metricAlert : incidentKpi.tone === "warning" || incidentKpi.tone === "unavailable" ? styles.metricWarning : ""}>{incidentKpi.value}</strong>
        {incidentKpi.detail && <small>{incidentKpi.detail}</small>}
      </article>
    </section>

    <section className={styles.reportGrid}>
      <div className={styles.reportMain}>
        <article className={styles.summaryPanel}>
          <header>
            <span>GENERATED DEBRIEF · REV {activeReport.revision}</span>
            <h2>Report Summary</h2>
          </header>
          <div className={`${styles.safetyCallout} ${styles[`safety_${safetyTone}`] ?? ""}`}>
            <span>SAFETY EVALUATION</span>
            <strong>{activeReport.safetyEvaluation || "Not evaluated"}</strong>
          </div>
          <p>{summaryNarrative}</p>
          {!incidentsUnavailable && incidentGroups.length > 0 && (
            <div className={styles.incidentTypesSummary} aria-label="Incident types encountered">
              <span>
                INCIDENT TYPES ENCOUNTERED ({incidentGroups.length} {incidentGroups.length === 1 ? "TYPE" : "TYPES"} · {incidents.length} {incidents.length === 1 ? "RECORD" : "RECORDS"})
              </span>
              <ul>
                {incidentGroups.map(group => {
                  const severityKey = group.highestSeverity?.toLowerCase() ?? "";
                  return (
                    <li key={group.typeKey} className={styles[severityKey] ?? ""}>
                      <b>{group.highestSeverity || "Unrated"}</b>
                      <span>{group.typeLabel}</span>
                      {group.count > 1 && <em>×{group.count}</em>}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          <dl className={styles.summaryMetaGrid}>
            <div><dt>Generation reason</dt><dd>{activeReport.generationReason || "Not recorded"}</dd></div>
            <div><dt>Generated at</dt><dd>{dateTime(activeReport.generatedAt)}</dd></div>
            <div><dt>Notes</dt><dd>{activeReport.notes || "No report notes"}</dd></div>
          </dl>
        </article>

        <article className={styles.mapPanel}>
          <header>
            <div><span>TELEMETRY PLAYBACK · REV {activeReport.revision}</span><h2>Planned & recorded flight path</h2></div>
            <b>{coverageText}</b>
          </header>
          <FlightPathMap telemetry={samples} uavCode={activeReport.uavCode} planned={activeExecutionRoute} evidence={provenance} />
          {provenance.kind !== "exact" && provenance.kind !== "reconstructed" && (
            <div className={`${styles.evidenceNotice} ${styles[`evidence_${provenance.kind}`] ?? ""}`} role="status">
              <b>{provenance.badge}</b>
              <span>{provenance.headline}. {provenance.detail}</span>
            </div>
          )}
          <div className={styles.routeEvidence}>
            <p>Dashed blue with numbered pins = approved mission route. Solid orange = recorded flight path from Revision {activeReport.revision} samples{trackSegments.length > 1 ? ` (${trackSegments.length} track segments separated by telemetry or GPS gaps)` : ""}.</p>
            {activeExecutionRoute ? (
              <>
                <p>Execution started {dateTime(activeExecutionRoute.startedAt)} · Altitude reference: {activeExecutionRoute.altitudeReference || "Unavailable"}</p>
                {activeExecutionRoute.waypoints.length > 0 && (
                  <details className={styles.waypointsDisclosure}>
                    <summary>Approved execution waypoints ({activeExecutionRoute.waypoints.length})</summary>
                    <ol>{activeExecutionRoute.waypoints.map(p => <li key={p.sequenceOrder}>Waypoint {p.sequenceOrder}: {p.latitude}, {p.longitude} · {p.altitude == null ? "Altitude unavailable" : `${p.altitude} m`}</li>)}</ol>
                  </details>
                )}
              </>
            ) : <p>Planned route unavailable: no usable execution snapshot was recorded. The current editable mission plan is not substituted.</p>}
          </div>
        </article>

        <article className={styles.telemetryPanel} aria-label="Telemetry Evidence">
          <header>
            <button
              type="button"
              className={styles.collapseToggle}
              aria-expanded={evidenceExpanded}
              aria-controls="telemetry-evidence-body"
              onClick={() => setEvidenceExpanded(current => !current)}
            >
              <span>Telemetry Evidence</span>
              <small>{evidenceExpanded ? "Hide samples" : "Inspect samples"}</small>
              <ChevronDown size={16} aria-hidden="true" className={evidenceExpanded ? styles.chevronOpen : styles.chevronClosed} />
            </button>
            <b className={styles[`evidenceCount_${provenance.kind}`] ?? ""}>
              {provenance.kind === "loading"
                ? "LOADING..."
                : provenance.kind === "unavailable" || provenance.kind === "error"
                  ? "UNAVAILABLE"
                  : `${totalCount} REPORT SAMPLE${totalCount === 1 ? "" : "S"}`}
            </b>
          </header>

          <div className={`${styles.evidenceBanner} ${styles[`evidence_${provenance.kind}`] ?? ""}`} role="status">
            <div>
              <strong>{provenance.badge}</strong>
              <span>{provenance.headline}</span>
            </div>
            <p>{provenance.detail}</p>
            {provenance.kind === "error" && (
              <button type="button" className={styles.retryInlineButton} onClick={() => void loadTelemetryForReport(activeReport.reportId, true)}>
                Retry telemetry evidence
              </button>
            )}
          </div>

          {evidenceExpanded && (
            <div id="telemetry-evidence-body" className={styles.telemetryEvidenceBody}>
              {provenance.kind === "loading" ? (
                <p className={styles.telemetryEmptyMessage}>Loading telemetry samples bound to Revision {activeReport.revision}...</p>
              ) : provenance.kind === "unavailable" || provenance.kind === "error" ? null : visibleRows.length ? (
                <>
                  <div className={styles.telemetryEvidenceMeta}>
                    <span>
                      {summaryText}
                      {validGpsCount < totalCount ? ` · ${validGpsCount} of ${totalCount} with valid GPS coordinates` : ""}
                    </span>
                    {hasMore && (
                      <button
                        type="button"
                        className={styles.expandSamplesButton}
                        onClick={() => setShowAllSamples(current => !current)}
                      >
                        {isPreviewTruncated ? `Show remaining ${totalCount - visibleRows.length} samples` : "Show first 8 samples"}
                      </button>
                    )}
                  </div>
                  <div className={styles.telemetryTableScroll}>
                    <table>
                      <thead><tr><th>RECORDED</th><th>POSITION</th><th>ALTITUDE</th><th>SPEED</th><th>BATTERY</th></tr></thead>
                      <tbody>
                        {visibleRows.map((point, index) => {
                          const coord = formatSampleCoordinatePair(point);
                          return (
                            <tr key={`${point.recordedAt ?? "missing"}-${index}`}>
                              <td className={!point.recordedAt ? styles.missingCell : undefined}>{point.recordedAt ? dateTime(point.recordedAt) : "Not recorded"}</td>
                              <td className={coord.isMissing ? styles.missingCell : undefined}>{coord.text}</td>
                              <td className={point.altitude == null ? styles.missingCell : undefined}>{metric(point.altitude, "m")}</td>
                              <td className={point.speed == null ? styles.missingCell : undefined}>{metric(point.speed, "m/s")}</td>
                              <td className={point.batteryLevel == null ? styles.missingCell : undefined}>{point.batteryLevel == null ? "N/A" : `${point.batteryLevel}%`}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </>
              ) : (
                <p className={styles.telemetryEmptyMessage}>No telemetry samples were returned for Revision {activeReport.revision}.</p>
              )}
            </div>
          )}
        </article>
      </div>

      <aside className={styles.reportAside}>
        <article className={styles.identityPanel}><header><span>FLIGHT RECORD</span><b>MS-{activeReport.missionId.slice(0, 8).toUpperCase()}</b></header><dl><div><dt>AIRFRAME</dt><dd>{activeReport.uavCode || "N/A"}<small>{activeReport.uavName || "Aircraft unavailable"}</small></dd></div><div><dt>PILOT IN COMMAND</dt><dd>{activeReport.pilotName || "N/A"}</dd></div><div><dt>MISSION STATUS</dt><dd>{activeReport.status}</dd></div></dl></article>
        <article className={styles.incidentPanel}>
          <header>
            <span>INCIDENT CROSS-REFERENCES</span>
            <b className={!incidentsUnavailable && incidents.length > 0 ? styles.incidentHeaderSummary : undefined}>
              {incidentsUnavailable
                ? "Unavailable"
                : incidents.length === 0
                  ? "0"
                  : `${incidentGroups.length} ${incidentGroups.length === 1 ? "type" : "types"} · ${incidents.length} ${incidents.length === 1 ? "record" : "records"}`}
            </b>
          </header>
          {incidentGroups.length ? (
            <ul className={styles.incidentGroupList}>
              {incidentGroups.map(group => {
                if (group.count === 1) {
                  const incident = group.items[0];
                  const severityKey = incident.severity?.toLowerCase() ?? "";
                  return (
                    <li key={group.typeKey} className={styles.incidentGroupItem}>
                      <div className={styles.incidentGroupHeader}>
                        <div className={styles.incidentGroupMeta}>
                          <div className={styles.incidentBadgeRow}>
                            <span className={`${styles.severityPill} ${styles[severityKey] ?? ""}`}>{incident.severity || "Unrated"}</span>
                            <span className={styles.statusPill}>{incident.status || "Open"}</span>
                          </div>
                          <b>{incident.title || group.typeLabel}</b>
                          <small>{group.typeLabel}{" · "}{dateTime(incident.createdAt)}</small>
                        </div>
                        <Link className={styles.incidentOpenLink} href={`/portal/incidents/${encodeURIComponent(incident.id)}`}>OPEN</Link>
                      </div>
                    </li>
                  );
                }

                const isExpanded = Boolean(expandedIncidentTypes[group.typeKey]);
                const panelId = `incident-group-${group.typeKey.replace(/[^a-z0-9_-]/g, "-")}`;
                const severityKey = group.highestSeverity?.toLowerCase() ?? "";
                const showSubtitle = group.hasDistinctTitles
                  ? `Latest: ${group.representativeTitle}`
                  : group.representativeTitle.toLowerCase() !== group.typeLabel.toLowerCase()
                    ? group.representativeTitle
                    : null;

                return (
                  <li key={group.typeKey} className={styles.incidentGroupItem}>
                    <div className={styles.incidentGroupHeader}>
                      <div className={styles.incidentGroupMeta}>
                        <div className={styles.incidentBadgeRow}>
                          <span className={`${styles.severityPill} ${styles[severityKey] ?? ""}`}>{group.highestSeverity || "Unrated"}</span>
                          <span className={styles.repeatCountPill}>×{group.count}</span>
                          <span className={styles.statusPill}>{formatGroupStatusSummary(group)}</span>
                        </div>
                        <b>{group.typeLabel}</b>
                        {showSubtitle && <small className={styles.incidentGroupSubtitle}>{showSubtitle}</small>}
                        <small>{formatIncidentOccurrenceWindow(group.earliestCreatedAt, group.latestCreatedAt)}</small>
                      </div>
                      <button
                        type="button"
                        className={styles.incidentExpandButton}
                        aria-expanded={isExpanded}
                        aria-controls={panelId}
                        onClick={() => toggleIncidentType(group.typeKey)}
                      >
                        <span>{isExpanded ? "Hide" : `View ${group.count}`}</span>
                        <ChevronDown size={14} aria-hidden="true" className={isExpanded ? styles.chevronOpen : styles.chevronClosed} />
                      </button>
                    </div>
                    {isExpanded && (
                      <ol id={panelId} className={styles.incidentOccurrenceList}>
                        {group.items.map((incident, index) => {
                          const itemSeverityKey = incident.severity?.toLowerCase() ?? "";
                          return (
                            <li key={incident.id} className={styles.incidentOccurrenceRow}>
                              <div className={styles.incidentOccurrenceMeta}>
                                <div className={styles.incidentBadgeRow}>
                                  <span className={`${styles.severityPill} ${styles[itemSeverityKey] ?? ""}`}>{incident.severity || "Unrated"}</span>
                                  <small>#{group.count - index} · {incident.status || "Open"}</small>
                                </div>
                                <strong>{incident.title || group.typeLabel}</strong>
                                <time>{dateTime(incident.createdAt)}</time>
                              </div>
                              <Link className={styles.incidentOpenLink} href={`/portal/incidents/${encodeURIComponent(incident.id)}`}>OPEN</Link>
                            </li>
                          );
                        })}
                      </ol>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p>{incidentsUnavailable ? "Incident source unavailable; no incident count can be inferred." : "No incidents are associated with this flight."}</p>
          )}
        </article>
        <article className={styles.revisionPanel}>
          <header><span>IMMUTABLE REPORT REVISIONS</span><b>{revisions.length}</b></header>
          <ol>
            {revisions.map(rev => {
              const isViewing = rev.reportId === activeReport.reportId;
              return (
                <li key={rev.reportId} className={isViewing ? styles.currentRevision : ""}>
                  <button
                    type="button"
                    className={styles.revisionButton}
                    aria-current={isViewing ? "true" : undefined}
                    onClick={() => selectRevision(rev.reportId)}
                  >
                    <div>
                      <b>REV {rev.revision}{rev.isCurrent ? " · CURRENT" : ""}</b>
                      <span>{isViewing ? `Viewing · ${rev.generationStatus}` : rev.generationStatus}</span>
                    </div>
                    <time>{dateTime(rev.createdAt)}</time>
                    <small>{rev.generationReason || "No generation reason"}</small>
                  </button>
                </li>
              );
            })}
          </ol>
        </article>
      </aside>
    </section>

    {dialogOpen && <div className={styles.dialogBackdrop} role="presentation"><section className={styles.dialog} role="dialog" aria-modal="true" aria-labelledby="regenerate-title"><span>MANAGER ACTION</span><h2 id="regenerate-title">Regenerate post-flight report?</h2><p>A new immutable revision will be queued. Existing report revisions remain available.</p><label>REGENERATION REASON<textarea rows={4} maxLength={500} value={reason} onChange={event => setReason(event.target.value)} placeholder="Explain why a new report snapshot is required" /></label><div><button type="button" disabled={busy} onClick={() => setDialogOpen(false)}>CANCEL</button><button type="button" disabled={busy || !reason.trim()} onClick={() => void regenerate()}>{busy ? "QUEUING..." : "QUEUE NEW REVISION"}</button></div></section></div>}
  </div>;
}
