"use client";

import { apiInstant } from "@/lib/portal/vietnam-time";
import IncidentDescription from "../../incident-description";
import {
  asEvidenceRecord,
  evidenceNumber,
  evidenceText,
  formatAppliedRuleName,
  formatIncidentTypeLabel,
  formatRuleThreshold,
  formatSupplementaryTelemetryEntries,
  formatTransitionNotes,
  parsePreflightEvidence,
  resolutionNoteTemplatesForType,
} from "@/lib/portal/incident-display";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import type { Account } from "@/lib/auth/types";
import { acknowledgeIncident, getIncident, getIncidentHistory, resolveIncident, type IncidentTransition } from "@/lib/portal/client";
import type { IncidentDetail } from "@/lib/portal/types";
import IncidentMap, { hasCoordinates } from "../incident-map";
import styles from "./incident-detail.module.css";

const NOTE_LIMIT = 500;

const keyOf = (value: string | null | undefined) => (value ?? "unknown").replace(/\s+/g, "").toLowerCase();

function formatDate(value: string | null | undefined) {
  if (!value) return "Unavailable";
  const date = apiInstant(value);
  if (Number.isNaN(date.getTime())) return "Unavailable";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Ho_Chi_Minh",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  }).format(date);
}

function elapsedSince(value: string, endMillis: number) {
  const startMillis = new Date(value).getTime();
  if (!Number.isFinite(startMillis) || !Number.isFinite(endMillis)) return "00:00:00";
  const elapsed = Math.max(0, endMillis - startMillis);
  const seconds = Math.floor(elapsed / 1000);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return `${days ? `${days}D ` : ""}${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
}

function metric(value: number | null, suffix: string, digits = 1) {
  return value === null ? "Not captured" : `${value.toFixed(digits)}${suffix}`;
}

function altitudeSuffix(reference: string | null): string {
  if (!reference) return " m";
  if (reference === "Relative") return " m Relative";
  return ` m ${reference}`;
}

export default function IncidentDetailClient({ id, account }: { id: string; account: Account }) {
  const [incident, setIncident] = useState<IncidentDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [history, setHistory] = useState<IncidentTransition[]>([]);
  const isManager = account.role === "operation_manager";
  const [error, setError] = useState("");
  const [refreshToken, setRefreshToken] = useState(0);
  const [clock, setClock] = useState(() => Date.now());
  const [resolutionDraft, setResolutionDraft] = useState("");
  const [action, setAction] = useState<"acknowledge" | "resolve" | null>(null);
  const [actionError, setActionError] = useState("");
  const [actionMessage, setActionMessage] = useState("");

  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let active = true;
    const task = window.setTimeout(() => {
      setLoading(true);
      setError("");
      setActionError("");
      setActionMessage("");
      void Promise.all([getIncident(id), getIncidentHistory(id)]).then(([result, events]) => {
        if (active) {
          setIncident(result);
          setHistory(events);
          setResolutionDraft(result.resolutionNotes ?? "");
        }
      }).catch(reason => {
        if (!active) return;
        setIncident(null);
        setError(reason instanceof Error ? reason.message : "Unable to load incident details.");
      }).finally(() => { if (active) setLoading(false); });
    }, 0);
    return () => { active = false; window.clearTimeout(task); };
  }, [id, refreshToken]);

  const evidence = useMemo(() => asEvidenceRecord(incident?.evidence), [incident?.evidence]);
  const preflight = useMemo(
    () => (incident ? parsePreflightEvidence(incident.type, incident.evidence) : null),
    [incident],
  );
  const supplementaryEntries = useMemo(
    () => (preflight ? [] : formatSupplementaryTelemetryEntries(evidence, formatDate)),
    [evidence, preflight],
  );
  const noteTemplates = useMemo(
    () => resolutionNoteTemplatesForType(incident?.type),
    [incident?.type],
  );

  if (loading) return <DetailState title="RETRIEVING INCIDENT RECORD" description="Loading telemetry evidence and handling history." loading />;
  if (error || !incident) return <DetailState title="INCIDENT RECORD UNAVAILABLE" description={error || "The backend returned no incident record."} action={<button type="button" onClick={() => setRefreshToken(value => value + 1)}>RETRY REQUEST</button>} />;

  const severity = keyOf(incident.severity);
  const status = keyOf(incident.status);
  const typeLabel = formatIncidentTypeLabel(incident.type);
  const latitude = evidenceNumber(evidence, "latitude") ?? incident.latitude;
  const longitude = evidenceNumber(evidence, "longitude") ?? incident.longitude;
  const hasFix = hasCoordinates(latitude, longitude);
  const altitude = evidenceNumber(evidence, "altitude");
  const altitudeRef = evidenceText(evidence, "altitudeReference");
  const altitudeMsl = evidenceNumber(evidence, "altitudeMslMeters");
  const speed = evidenceNumber(evidence, "speed");
  const battery = evidenceNumber(evidence, "batteryPercent");
  const voltage = evidenceNumber(evidence, "batteryVoltageVolts");
  const heading = evidenceNumber(evidence, "headingDegrees");
  const temperature = evidenceNumber(evidence, "boardTemperatureCelsius");
  const flightMode = evidenceText(evidence, "flightMode");
  const sourceId = evidenceText(evidence, "sourceId");
  const detectedAt = evidenceText(evidence, "detectedAt");
  const sourceTimestamp = incident.sourceTimestamp ?? evidenceText(evidence, "sourceTimestamp");
  const receivedAt = incident.receivedAt ?? evidenceText(evidence, "receivedAt");
  const appliedRule = incident.appliedRule?.trim();
  const threshold = incident.threshold ?? null;
  const formattedThreshold = formatRuleThreshold(appliedRule, threshold);
  const hasAnyTelemetryMetric = altitude !== null || speed !== null || battery !== null || heading !== null || temperature !== null || flightMode !== null;

  const handlingState = status === "open"
    ? (isManager ? "Awaiting operator or manager acknowledgement" : "Awaiting acknowledgement from you or an operations manager")
    : status === "acknowledged"
      ? "Acknowledged and under operational review"
      : "Resolved and closed; incident history is read-only";

  const resolvedAtMillis = incident.resolvedAt ? new Date(incident.resolvedAt).getTime() : NaN;
  const elapsedLabel = status === "resolved" && Number.isFinite(resolvedAtMillis) ? "RESOLVED IN" : "ELAPSED";
  const elapsedValue = status === "resolved" && Number.isFinite(resolvedAtMillis)
    ? elapsedSince(incident.createdAt, resolvedAtMillis)
    : elapsedSince(incident.createdAt, clock);

  const canDraftResolution = isManager && status !== "resolved";
  const trimmedDraft = resolutionDraft.trim();

  const preflightOutcomeLabel = preflight
    ? (preflight.stale
      ? "Stale"
      : preflight.error
        ? "Error"
        : preflight.incomplete
          ? "Incomplete"
          : !preflight.isValid
            ? "Blocked"
            : preflight.warnings.length > 0
              ? "Pass · Advisory"
              : "Pass")
    : "";
  const preflightOutcomeTone: "cyan" | "green" | "danger" | "violet" | "amber" = !preflight
    ? "cyan"
    : (!preflight.isValid || preflight.error || preflight.incomplete)
      ? "danger"
      : (preflight.stale || preflight.warnings.length > 0)
        ? "amber"
        : "green";

  const preflightSummaryText = preflight
    ? (!preflight.isValid
      ? `Pre-flight checks blocked this mission (${preflight.issues.length} blocking issue${preflight.issues.length === 1 ? "" : "s"}). Review the findings below before flight.`
      : preflight.warnings.length > 0
        ? `Mandatory pre-flight checks passed with ${preflight.warnings.length} operational advisor${preflight.warnings.length === 1 ? "y" : "ies"} to review before flight.`
        : "All mandatory pre-flight checks passed.")
    : null;

  function applyNoteTemplate(template: string) {
    if (!canDraftResolution) return;
    setResolutionDraft(current => {
      const lines = current.split(/\r?\n/);
      const templateApplied = lines.some(line => line.trim() === template);
      if (templateApplied) return lines.filter(line => line.trim() !== template).join("\n").replace(/\n{3,}/g, "\n\n").trim();
      const normalized = current.trim();
      const next = normalized ? `${normalized}\n${template}` : template;
      return next.slice(0, NOTE_LIMIT);
    });
  }

  async function acknowledge() {
    if (status !== "open" || action) return;
    setAction("acknowledge");
    setActionError("");
    setActionMessage("");
    try {
      const updated = await acknowledgeIncident(id, incident!.status, incident!.revision);
      setIncident(updated);
      setHistory(await getIncidentHistory(id));
      setActionMessage("Incident acknowledged. The handling timeline has been updated.");
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : "Unable to acknowledge this incident.");
    } finally {
      setAction(null);
    }
  }

  async function resolve() {
    if (!isManager || status === "resolved" || !trimmedDraft || action) return;
    setAction("resolve");
    setActionError("");
    setActionMessage("");
    try {
      const updated = await resolveIncident(id, trimmedDraft, incident!.status, incident!.revision);
      setIncident(updated);
      setHistory(await getIncidentHistory(id));
      setResolutionDraft(updated.resolutionNotes ?? trimmedDraft);
      setActionMessage("Incident resolved and closed. The resolution record is now read-only.");
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : "Unable to resolve this incident.");
    } finally {
      setAction(null);
    }
  }

  return <div className={styles.detailPage}>
    <nav className={styles.detailNavigation} aria-label="Incident detail navigation">
      <Link href="/portal/incidents"><span aria-hidden="true">&larr;</span> BACK TO INCIDENT LIST</Link>
      <span>INCIDENT RECORD / {incident.id.toUpperCase()}</span>
    </nav>
    <section className={`${styles.alertBand} ${styles[`alert${severity}`] ?? ""}`}>
      <div className={styles.alertIdentity}><i /><strong>{incident.severity.toUpperCase()} ALERT <em>{"//"}</em></strong></div>
      <div className={styles.alertState}><span>STATE:</span><b>{incident.status.toUpperCase()}</b></div>
      <p>{handlingState}</p>
      <div className={styles.elapsed}><span>{elapsedLabel}</span><b>{elapsedValue}</b></div>
      <div className={styles.severityTier}>{typeLabel.toUpperCase()}</div>
    </section>

    <header className={styles.titleBlock}>
      <div>
        <div className={styles.breadcrumb}><Link className={styles.backButton} href="/portal/incidents" aria-label="Back to incident list"><span aria-hidden="true">&larr;</span> INCIDENTS</Link><span>/</span><b>{incident.id.toUpperCase()}</b></div>
        <h1>{incident.title}</h1>
        {preflightSummaryText
          ? <p>{preflightSummaryText}</p>
          : <IncidentDescription value={incident.description} fallback="Immutable telemetry evidence and operational handling record." />}
      </div>
      <div className={styles.identityChips}>
        <span><i aria-hidden="true">MS</i>MISSION <b>{incident.missionName || incident.missionId}</b></span>
        <span><i aria-hidden="true">UA</i>AIRFRAME <b>{incident.uavCode ?? "UNASSIGNED"}</b></span>
        <span><i aria-hidden="true">EV</i>TYPE <b>{typeLabel}</b></span>
        <button type="button" onClick={() => setRefreshToken(value => value + 1)}>REFRESH RECORD</button>
      </div>
    </header>

    <div className={styles.investigationGrid} data-has-fix={hasFix}>
      {preflight ? (
        <section className={styles.telemetryPanel}>
          <PanelHeader label="PRE-FLIGHT CHECK SNAPSHOT" value={`${preflight.stage.toUpperCase()} VALIDATION`} />
          <div className={styles.triggerTime}>
            <span>VALIDATION TIMESTAMP</span>
            <b>{formatDate(preflight.checkedAt ?? incident.createdAt)}</b>
          </div>
          <div className={styles.metricGrid}>
            <MetricCard label="READINESS OUTCOME" value={preflightOutcomeLabel} tone={preflightOutcomeTone} />
            <MetricCard
              label="BLOCKING ISSUES"
              value={`${preflight.issues.length} issue${preflight.issues.length === 1 ? "" : "s"}`}
              tone={preflight.issues.length > 0 ? "danger" : "green"}
            />
            <MetricCard
              label="WEATHER RISK"
              value={preflight.weather ? preflight.weather.overallRisk : "Unavailable"}
              subValue={preflight.weather && preflight.weather.maxWind !== null
                ? `Max wind ${preflight.weather.maxWind} m/s${preflight.weather.maxGust !== null ? ` · gust ${preflight.weather.maxGust} m/s` : ""}`
                : preflight.weather?.provider ?? undefined}
              tone={preflight.weather?.thunderstorm || preflight.weather?.overallRisk.toLowerCase() === "high" ? "danger" : "amber"}
            />
            <MetricCard
              label="BATTERY ESTIMATE"
              value={preflight.battery?.requiredPercent !== null && preflight.battery?.requiredPercent !== undefined
                ? `${preflight.battery.requiredPercent.toFixed(1)}% needed`
                : "Unavailable"}
              subValue={preflight.battery?.estimatedMinutes !== null && preflight.battery?.estimatedMinutes !== undefined
                ? `${preflight.battery.estimatedMinutes.toFixed(1)} min · ${preflight.battery.riskLevel}`
                : preflight.battery?.riskLevel}
              tone={preflight.battery?.riskLevel.toLowerCase() === "high" ? "danger" : "green"}
            />
          </div>

          {preflight.issues.length > 0 && (
            <div className={`${styles.findingSection} ${styles.findingDanger}`}>
              <span>BLOCKING ISSUES</span>
              <ul>{preflight.issues.map(item => <li key={item}>{item}</li>)}</ul>
            </div>
          )}

          {preflight.findings.length > 0 && (
            <div className={`${styles.findingSection} ${styles.findingDanger}`}>
              <span>AIRSPACE &amp; ROUTE FINDINGS</span>
              <ul>{preflight.findings.map(item => <li key={item}>{item}</li>)}</ul>
            </div>
          )}

          {preflight.warnings.length > 0 && (
            <div className={`${styles.findingSection} ${styles.findingWarning}`}>
              <span>ADVISORIES TO REVIEW</span>
              <ul>{preflight.warnings.map(item => <li key={item}>{item}</li>)}</ul>
            </div>
          )}

          <div className={styles.preflightNote}>
            <span>CONTEXT</span>
            <p>Pre-flight checks evaluate planned route, weather forecast, and estimated endurance before flight. No live flight telemetry exists for this record.</p>
            <Link href={`/portal/validation-results?missionId=${encodeURIComponent(incident.missionId)}`}>
              Open Full Validation Results &rarr;
            </Link>
          </div>
        </section>
      ) : (
        <section className={styles.telemetryPanel}>
          <PanelHeader label="TELEMETRY FREEZE-FRAME" value="TRIGGER SNAPSHOT" />
          <div className={styles.triggerTime}>
            <span>{sourceTimestamp ? "TRIGGER SAMPLE TIMESTAMP" : "INCIDENT DETECTED TIMESTAMP"}</span>
            <b>{formatDate(sourceTimestamp ?? incident.createdAt)}</b>
            {detectedAt && sourceTimestamp && detectedAt !== sourceTimestamp && (
              <small className={styles.triggerSub}>Detected at {formatDate(detectedAt)}</small>
            )}
          </div>
          {!hasAnyTelemetryMetric && !sourceTimestamp && (
            <div className={styles.emptyTelemetryNotice}>
              No prior telemetry sample was received from the UAV before this alert was triggered.
            </div>
          )}
          <div className={styles.metricGrid}>
            <MetricCard
              label="ALTITUDE"
              value={metric(altitude, altitudeSuffix(altitudeRef))}
              subValue={altitudeMsl !== null && altitudeRef !== "MSL" ? `${altitudeMsl.toFixed(1)} m MSL` : undefined}
              tone="cyan"
            />
            <MetricCard label="GROUND SPEED" value={metric(speed, " m/s")} tone="green" />
            <MetricCard
              label="BATTERY STATE"
              value={metric(battery, "%", 0)}
              subValue={voltage === null ? undefined : `${voltage.toFixed(1)}V`}
              tone={battery !== null && battery <= 20 ? "danger" : "green"}
            />
            <MetricCard label="HEADING" value={metric(heading, " deg", 0)} tone="violet" />
            <MetricCard label="BOARD TEMPERATURE" value={metric(temperature, " C")} tone="amber" />
            <MetricCard label="FLIGHT MODE" value={flightMode ?? "Not captured"} tone="cyan" />
          </div>
          <div className={styles.positionReadout}>
            <span>LAST KNOWN FIX</span>
            <b>{hasFix ? `${latitude.toFixed(5)} N, ${longitude!.toFixed(5)} E` : "Position not captured"}</b>
            <small>SOURCE: {sourceId ?? "Unavailable"}</small>
          </div>
          {(appliedRule || threshold !== null) && (
            <div className={styles.rulePanel}>
              <span>APPLIED MONITORING RULE</span>
              {appliedRule && <b>{formatAppliedRuleName(appliedRule)}</b>}
              {formattedThreshold !== null && <p>Threshold: {formattedThreshold}</p>}
            </div>
          )}
          {supplementaryEntries.length > 0 && (
            <div className={styles.streamPanel}>
              <header><span>SUPPLEMENTARY EVIDENCE</span><b>{supplementaryEntries.length} ITEM{supplementaryEntries.length === 1 ? "" : "S"}</b></header>
              <div>
                {supplementaryEntries.map(([label, value]) => <p key={label}><span>{label}</span><code>{value}</code></p>)}
              </div>
            </div>
          )}
        </section>
      )}

      {hasFix && <section className={styles.spatialPanel}>
        <PanelHeader label="SPATIAL INCIDENT CONTEXT" value="GPS FIX AVAILABLE" />
        <IncidentMap latitude={latitude} longitude={longitude} uavCode={incident.uavCode} />
        <div className={styles.mapLegend}><span><i />LAST KNOWN FIX</span><span>WGS84 / INCIDENT SNAPSHOT</span></div>
        <div className={styles.spatialFacts}>
          <div><span>LATITUDE</span><b>{latitude?.toFixed(6) ?? "Unavailable"}</b></div>
          <div><span>LONGITUDE</span><b>{longitude?.toFixed(6) ?? "Unavailable"}</b></div>
          <div><span>SOURCE TIME</span><b>{formatDate(sourceTimestamp)}</b></div>
          <div><span>RECEIVED AT</span><b>{formatDate(receivedAt)}</b></div>
        </div>
        <div className={styles.integrityStrip}><i /><span>SPATIAL EVIDENCE IS READ-ONLY AND PRESERVED WITH THE INCIDENT RECORD</span></div>
      </section>}

      <aside className={styles.actionPanel}>
        <PanelHeader label="RESOLUTION & ACTION LOG" value={status === "resolved" ? "CLOSED" : "ACTION REQUIRED"} />
        <div className={styles.timeline}>
          <h2>APPEND-ONLY INCIDENT TIMELINE</h2>
          {history.length ? history.map(event => (
            <TimelineItem
              key={event.id}
              time={event.createdAt}
              label={formatIncidentTypeLabel(event.eventType)}
              title={`${event.fromStatus || "Detected"} → ${event.toStatus} · ${event.changedByName ?? "System"}`}
              text={formatTransitionNotes(event.eventType, event.notes)}
              done
            />
          )) : (
            <TimelineItem
              time={incident.createdAt}
              label="Created"
              title={`Detected → ${incident.status} · System`}
              text="Initial alert record created. No subsequent handling transitions have been logged yet."
              done
            />
          )}
        </div>

        {status === "resolved" ? (
          <div className={styles.resolvedSummary}>
            <span>RESOLUTION SUMMARY</span>
            <p>{incident.resolutionNotes?.trim() || "Incident closed without additional resolution notes."}</p>
            {(incident.resolvedByName || incident.resolvedAt) && (
              <small>
                Closed by {incident.resolvedByName ?? "Operations Manager"} · {formatDate(incident.resolvedAt)}
              </small>
            )}
          </div>
        ) : isManager ? (
          <div className={styles.notesPanel}>
            <label htmlFor="incident-resolution-notes">OPERATIONAL NOTES / RESOLUTION REASON <b>*</b></label>
            <textarea
              id="incident-resolution-notes"
              value={resolutionDraft}
              maxLength={NOTE_LIMIT}
              aria-describedby="incident-resolution-guidance incident-resolution-count"
              placeholder="Enter the operational mitigation and resolution reason..."
              onChange={event => setResolutionDraft(event.target.value)}
            />
            <div className={styles.noteMeta}>
              <small id="incident-resolution-guidance">
                {!trimmedDraft
                  ? "A resolution reason is required before this incident can be closed."
                  : "These notes will be saved permanently when the incident is resolved."}
              </small>
              <b id="incident-resolution-count">{resolutionDraft.length}/{NOTE_LIMIT}</b>
            </div>
            <div className={styles.noteTemplates} aria-label="Resolution note templates">
              <span>PRE-FILL NOTE TEMPLATES</span>
              <div>{noteTemplates.map(template => {
                const applied = resolutionDraft.split(/\r?\n/).some(line => line.trim() === template.text);
                return (
                  <button
                    key={template.text}
                    type="button"
                    className={applied ? styles.noteTemplateActive : ""}
                    aria-pressed={applied}
                    onClick={() => applyNoteTemplate(template.text)}
                  >
                    {template.label}
                  </button>
                );
              })}</div>
            </div>
          </div>
        ) : (
          <div className={styles.operatorBoundaryBox}>
            <span>RESOLUTION AUTHORITY</span>
            <p>Only an Operations Manager may close the incident.</p>
            <small>
              {status === "open"
                ? "Acknowledge receipt below to confirm operational awareness while addressing the finding."
                : "Your acknowledgement is recorded. An Operations Manager can enter final mitigation notes and close this record."}
            </small>
          </div>
        )}

        {status !== "resolved" ? <div className={styles.actionControls}>
          {actionError && <p className={styles.actionError} role="alert">{actionError}</p>}
          {actionMessage && <p className={styles.actionSuccess} role="status">{actionMessage}</p>}
          <div className={isManager ? undefined : styles.singleAction}>
            <button type="button" disabled={status !== "open" || action !== null} onClick={() => void acknowledge()}>
              {action === "acknowledge" ? "ACKNOWLEDGING..." : status === "acknowledged" ? "INCIDENT ACKNOWLEDGED" : "ACKNOWLEDGE INCIDENT"}
            </button>
            {isManager && <button type="button" className={styles.primaryAction} disabled={!trimmedDraft || action !== null} onClick={() => void resolve()}>{action === "resolve" ? "RESOLVING..." : "RESOLVE & CLOSE INCIDENT"}</button>}
          </div>
          <p>
            {isManager
              ? (status === "open"
                ? "Acknowledge operational ownership, or enter resolution notes above to close this incident."
                : "Acknowledgement recorded. Enter resolution notes above to close this incident.")
              : (status === "open"
                ? "Acknowledge to confirm you have reviewed this alert. Only an Operations Manager may close the incident."
                : "Acknowledgement recorded. Waiting for Operations Manager review and closure.")}
          </p>
        </div> : <div className={styles.readOnlyNotice}>{actionMessage || "INCIDENT CLOSED / HISTORY IS READ-ONLY"}</div>}
      </aside>
    </div>

    <section className={styles.recordFooter}>
      <RecordCard
        label="DUTY AUTHORITY"
        value={account.displayName}
        detail={isManager ? "Operations Manager / Acknowledge & Resolve" : "UAV Operator / View & Acknowledge"}
      />
      <RecordCard label="MISSION & AIRFRAME" value={incident.missionName || incident.missionId} detail={`${incident.uavCode ?? "Unassigned UAV"} / ${incident.uavName ?? "Airframe unavailable"}`} />
      <RecordCard label="AUDIT INTEGRITY" value="APPEND-ONLY INCIDENT LOG" detail={`Record created ${formatDate(incident.createdAt)}`} />
    </section>
  </div>;
}

function PanelHeader({ label, value }: { label: string; value: string }) {
  return <header className={styles.panelHeader}><span>{label}</span><b>{value}</b></header>;
}

function MetricCard({ label, value, subValue, tone }: { label: string; value: string; subValue?: string; tone: "cyan" | "green" | "danger" | "violet" | "amber" }) {
  return <article className={styles.metricCard}><span>{label}</span><strong className={styles[tone]}>{value}</strong>{subValue && <small>{subValue}</small>}</article>;
}

function TimelineItem({ time, label, title, text, done }: { time: string | null; label: string; title: string; text: string; done: boolean }) {
  return <article className={`${styles.timelineItem} ${done ? styles.timelineDone : ""}`}><i /><div><header><time>{formatDate(time)}</time><b>{label}</b></header><strong>{title}</strong><p>{text}</p></div></article>;
}

function RecordCard({ label, value, detail }: { label: string; value: string; detail: string }) {
  return <article className={styles.recordCard}><span>{label}</span><strong>{value}</strong><small>{detail}</small></article>;
}

function DetailState({ title, description, loading = false, action }: { title: string; description: string; loading?: boolean; action?: React.ReactNode }) {
  return <section className={styles.detailState}>{loading && <i />}<h1>{title}</h1><p>{description}</p>{action}</section>;
}
