"use client";

import { apiInstant } from "@/lib/portal/vietnam-time";
import IncidentDescription from "../../incident-description";
import {
  asEvidenceRecord,
  describeIncidentTransition,
  describeInitialIncidentTimeline,
  evidenceNumber,
  evidenceText,
  explainIncidentTrigger,
  extractIncidentHighlight,
  formatCoordinatePair,
  formatIncidentTypeLabel,
  formatSupplementaryTelemetryEntries,
  parsePreflightEvidence,
  resolutionNoteTemplatesForType,
  resolveSpatialIncidentContext,
  type IncidentTimelineTone,
} from "@/lib/portal/incident-display";

import Link from "next/link";
import { ArrowLeft, AlertTriangle, ChevronDown, MapPinOff, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Account } from "@/lib/auth/types";
import { acknowledgeIncident, getIncident, getIncidentHistory, resolveIncident, type IncidentTransition } from "@/lib/portal/client";
import { isPreflightIncidentType } from "@/lib/portal/incident-display";
import {
  buildIncidentDeviationOverlay,
  EMPTY_INCIDENT_FLIGHT_CONTEXT,
  fetchIncidentFlightContext,
  type IncidentFlightSpatialContext,
} from "@/lib/portal/incident-spatial";
import type { IncidentDetail } from "@/lib/portal/types";
import IncidentMap from "../incident-map";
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
  if (value === null) return "Not captured";
  const rounded = Number(value.toFixed(digits));
  return `${rounded}${suffix}`;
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
  const [flightSpatialState, setFlightSpatialState] = useState<{
    incidentId: string;
    status: "loading" | "ready";
    data: IncidentFlightSpatialContext;
  }>({
    incidentId: "",
    status: "loading",
    data: EMPTY_INCIDENT_FLIGHT_CONTEXT,
  });

  useEffect(() => {
    if (incident?.status?.replace(/\s+/g, "").toLowerCase() === "resolved") return;
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [incident?.status]);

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
  const isPreflightIncident = incident ? (Boolean(preflight) || isPreflightIncidentType(incident.type)) : false;

  useEffect(() => {
    if (!incident) return;
    const controller = new AbortController();
    const targetIncidentId = incident.id;
    const task = window.setTimeout(() => {
      setFlightSpatialState({
        incidentId: targetIncidentId,
        status: "loading",
        data: EMPTY_INCIDENT_FLIGHT_CONTEXT,
      });
      void fetchIncidentFlightContext(incident.missionId, {
        isPreflight: isPreflightIncident,
        evidence: incident.evidence,
        signal: controller.signal,
      }).then(result => {
        if (controller.signal.aborted) return;
        setFlightSpatialState({
          incidentId: targetIncidentId,
          status: "ready",
          data: result,
        });
      }).catch(() => {
        if (controller.signal.aborted) return;
        setFlightSpatialState({
          incidentId: targetIncidentId,
          status: "ready",
          data: EMPTY_INCIDENT_FLIGHT_CONTEXT,
        });
      });
    }, 0);
    return () => {
      window.clearTimeout(task);
      controller.abort();
    };
  }, [incident, isPreflightIncident]);
  const highlight = useMemo(
    () => (incident ? extractIncidentHighlight(incident.type, incident.description, preflight) : null),
    [incident, preflight],
  );
  const supplementaryEntries = useMemo(
    () => (preflight ? [] : formatSupplementaryTelemetryEntries(evidence, formatDate).filter(
      ([label]) => !["Altitude Reference", "Altitude (MSL)", "Detected At"].includes(label),
    )),
    [evidence, preflight],
  );
  const noteTemplates = useMemo(
    () => resolutionNoteTemplatesForType(incident?.type),
    [incident?.type],
  );
  const spatialContext = useMemo(
    () => (incident ? resolveSpatialIncidentContext({
      type: incident.type,
      description: incident.description,
      evidence: incident.evidence,
      preflight,
      latitude: incident.latitude,
      longitude: incident.longitude,
      sourceTimestamp: incident.sourceTimestamp,
      receivedAt: incident.receivedAt,
    }) : null),
    [incident, preflight],
  );
  const activeFlightSpatial = incident && flightSpatialState.incidentId === incident.id
    ? flightSpatialState.data
    : EMPTY_INCIDENT_FLIGHT_CONTEXT;
  const deviationOverlay = useMemo(
    () => (incident ? buildIncidentDeviationOverlay({
      type: incident.type,
      evidence: incident.evidence,
      threshold: incident.threshold,
      latitude: spatialContext?.kind === "telemetry" ? spatialContext.latitude : null,
      longitude: spatialContext?.kind === "telemetry" ? spatialContext.longitude : null,
      plannedRoute: activeFlightSpatial.plannedRoute,
      plannedRouteSource: activeFlightSpatial.plannedRouteSource,
    }) : { isRouteDeviation: false, corridorRadiusMeters: null, deviationOffset: null }),
    [activeFlightSpatial.plannedRoute, activeFlightSpatial.plannedRouteSource, incident, spatialContext],
  );

  if (loading) return <DetailState title="RETRIEVING INCIDENT RECORD" description="Loading telemetry evidence and handling history." loading />;
  if (error || !incident || !spatialContext) return <DetailState title="INCIDENT RECORD UNAVAILABLE" description={error || "The backend returned no incident record."} action={<button type="button" onClick={() => setRefreshToken(value => value + 1)}>RETRY REQUEST</button>} />;

  const severity = keyOf(incident.severity);
  const status = keyOf(incident.status);
  const typeLabel = formatIncidentTypeLabel(incident.type);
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
  const evidenceSnapshotId = evidenceText(evidence, "id");
  const evidenceDetails: Array<readonly [string, string]> = [];
  if (spatialContext.kind === "telemetry" || spatialContext.kind === "planned") {
    evidenceDetails.push(["Coordinate reference", "WGS84"]);
  }
  if (sourceId) evidenceDetails.push(["Gateway / Source ID", sourceId]);
  if (altitudeRef && !preflight) evidenceDetails.push(["Altitude reference", altitudeRef === "Relative" ? "Relative to Home" : altitudeRef]);
  if (detectedAt && !preflight) evidenceDetails.push(["Detector timestamp", formatDate(detectedAt)]);
  if (!preflight && incident.appliedRule) evidenceDetails.push(["Detector rule", incident.appliedRule]);
  if (preflight?.weather?.provider) evidenceDetails.push(["Weather provider", preflight.weather.provider]);
  if (evidenceSnapshotId) evidenceDetails.push(["Evidence snapshot ID", evidenceSnapshotId]);
  const triggerExplanation = explainIncidentTrigger(incident.type, evidence, incident.appliedRule, incident.threshold);
  const telemetryMetricItems: Array<{ label: string; value: string; subValue?: string; tone: "cyan" | "green" | "danger" | "violet" | "amber"; highlighted?: boolean }> = [];
  if (speed !== null) {
    telemetryMetricItems.push({ label: "Ground speed", value: metric(speed, " m/s", 2), tone: "green", highlighted: highlight?.focusMetricKey === "speed" });
  }
  if (altitude !== null) {
    telemetryMetricItems.push({
      label: "Altitude",
      value: metric(altitude, altitudeSuffix(altitudeRef)),
      subValue: altitudeMsl !== null && altitudeRef !== "MSL" ? `${altitudeMsl.toFixed(1)} m MSL` : undefined,
      tone: "cyan",
      highlighted: highlight?.focusMetricKey === "altitude",
    });
  }
  if (battery !== null) {
    telemetryMetricItems.push({
      label: "Battery",
      value: metric(battery, "%", 0),
      subValue: voltage === null ? undefined : `${voltage.toFixed(1)}V`,
      tone: battery <= 20 ? "danger" : "green",
      highlighted: highlight?.focusMetricKey === "battery",
    });
  }
  if (heading !== null) telemetryMetricItems.push({ label: "Heading", value: metric(heading, "°", 0), tone: "violet" });
  if (temperature !== null) telemetryMetricItems.push({ label: "Board temperature", value: metric(temperature, " °C"), tone: "amber" });
  if (flightMode !== null) telemetryMetricItems.push({ label: "Flight mode", value: flightMode, tone: "cyan" });
  const hasAnyTelemetryMetric = telemetryMetricItems.length > 0;

  const handlingState = status === "open"
    ? (isManager ? "Awaiting operator or manager acknowledgement" : "Awaiting acknowledgement")
    : status === "acknowledged"
      ? "Acknowledged and under review"
      : "Resolved and closed";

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

  const spotlightBadge = preflight ? `${preflight.stage} · ${preflightOutcomeLabel}` : typeLabel;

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
      // Send the status and version shown on screen so the server can check for newer changes.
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
      // Save the manager's note and reload the timeline after closing the incident.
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

  const hasSpatialMap = spatialContext.kind === "telemetry" || spatialContext.kind === "planned";
  const detailLayout = !hasSpatialMap
    ? (isManager && status !== "resolved" ? "no-map-manager" : "no-map-compact")
    : (isManager && status !== "resolved" ? "band-below" : "stacked-left");

  return <div className={styles.detailPage}>
    <nav className={styles.detailNavigation} aria-label="Incident detail navigation">
      <Link href="/portal/incidents"><ArrowLeft size={15} aria-hidden="true" /> Back to Incidents</Link>
      <div className={styles.navActions}>
        <span className={styles.recordRef} title={incident.id}>#{incident.id.slice(0, 8).toUpperCase()}</span>
        <span className={styles.elapsedChip}><b>{elapsedLabel}:</b> {elapsedValue}</span>
        <button type="button" className={styles.refreshAction} onClick={() => setRefreshToken(value => value + 1)}>
          <RefreshCw size={15} aria-hidden="true" /> Refresh
        </button>
      </div>
    </nav>

    <section className={`${styles.incidentHero} ${styles[`hero${severity}`] ?? ""}`} aria-label="Primary incident finding">
      <div className={styles.heroTop}>
        <div className={styles.heroBadges}>
          <span className={`${styles.severityBadge} ${styles[`severity${severity}`] ?? ""}`}>{incident.severity}</span>
          <span className={`${styles.statusPill} ${styles[`status${status}`] ?? ""}`}>{incident.status}</span>
          <span className={styles.typePill}>{spotlightBadge}</span>
        </div>
        <span className={styles.heroHandling}>{handlingState}</span>
      </div>

      <div className={styles.heroTitleRow}>
        <h1>{incident.title}</h1>
        <div className={styles.metaInline}>
          <span>Mission: <b>{incident.missionName || incident.missionId}</b></span>
          <span>UAV: <b>{incident.uavCode ? `${incident.uavCode}${incident.uavName ? ` (${incident.uavName})` : ""}` : "Unassigned"}</b></span>
        </div>
      </div>

      <div className={styles.findingCallout}>
        <div className={styles.findingLabel}>
          <AlertTriangle size={16} aria-hidden="true" />
          <span>PRIMARY FINDING</span>
        </div>
        <p className={styles.spotlightHeadline}>{highlight?.headline ?? incident.title}</p>
        {triggerExplanation && <p className={styles.spotlightExplanation}>{triggerExplanation}</p>}
        {highlight && highlight.secondaryItems.length > 0 && (
          <ul className={styles.spotlightList}>
            {highlight.secondaryItems.map(item => <li key={item}>{item}</li>)}
          </ul>
        )}
        {!highlight && incident.description && (
          <IncidentDescription value={incident.description} fallback="No additional details recorded." />
        )}
        {highlight?.footnote && <small className={styles.spotlightFootnote}>{highlight.footnote}</small>}
      </div>
    </section>

    <div
      className={styles.investigationGrid}
      data-spatial-kind={spatialContext.kind}
      data-has-map={hasSpatialMap}
      data-layout={detailLayout}
    >
      {preflight ? (
        <section className={styles.telemetryPanel}>
          <PanelHeader label="Pre-flight validation" value={preflightOutcomeLabel} />
          <div className={styles.metricGrid}>
            <MetricCard label="Readiness" value={preflightOutcomeLabel} tone={preflightOutcomeTone} />
            <MetricCard
              label="Blocking issues"
              value={`${preflight.issues.length} issue${preflight.issues.length === 1 ? "" : "s"}`}
              tone={preflight.issues.length > 0 ? "danger" : "green"}
            />
            <MetricCard
              label="Weather risk"
              value={preflight.weather ? preflight.weather.overallRisk : "Unavailable"}
              subValue={preflight.weather && preflight.weather.maxWind !== null
                ? `Wind ${preflight.weather.maxWind} m/s${preflight.weather.maxGust !== null ? ` · gust ${preflight.weather.maxGust} m/s` : ""}`
                : preflight.weather?.provider ?? undefined}
              tone={preflight.weather?.thunderstorm || preflight.weather?.overallRisk.toLowerCase() === "high" ? "danger" : "amber"}
            />
            <MetricCard
              label="Battery estimate"
              value={preflight.battery?.requiredPercent !== null && preflight.battery?.requiredPercent !== undefined
                ? `${preflight.battery.requiredPercent.toFixed(1)}% needed`
                : "Unavailable"}
              subValue={preflight.battery?.estimatedMinutes !== null && preflight.battery?.estimatedMinutes !== undefined
                ? `${preflight.battery.estimatedMinutes.toFixed(1)} min · ${preflight.battery.riskLevel}`
                : preflight.battery?.riskLevel}
              tone={preflight.battery?.riskLevel.toLowerCase() === "high" ? "danger" : "green"}
            />
          </div>
          <div className={styles.panelTimestampRow}>
            <span>CHECKED AT</span>
            <b>{formatDate(preflight.checkedAt ?? incident.createdAt)}</b>
          </div>
        </section>
      ) : (
        <section className={styles.telemetryPanel}>
          <PanelHeader label="Telemetry at trigger" value={flightMode ?? (hasAnyTelemetryMetric ? "Captured" : "No sample")} />
          {!hasAnyTelemetryMetric ? (
            <div className={styles.emptyTelemetryNotice}>
              No telemetry sample was received from the UAV before this alert was triggered.
            </div>
          ) : (
            <div className={styles.metricGrid}>
              {telemetryMetricItems.map(item => (
                <MetricCard
                  key={item.label}
                  label={item.label}
                  value={item.value}
                  subValue={item.subValue}
                  tone={item.tone}
                  highlighted={item.highlighted}
                />
              ))}
            </div>
          )}
          {spatialContext.kind === "unavailable" && (sourceTimestamp || detectedAt) && (
            <div className={styles.panelTimestampRow}>
              <span>{sourceTimestamp ? "SAMPLE TIMESTAMP" : "DETECTED AT"}</span>
              <b>{formatDate(sourceTimestamp ?? detectedAt)}</b>
            </div>
          )}
          {supplementaryEntries.length > 0 && (
            <div className={styles.streamPanel}>
              <header><span>Additional context</span><b>{supplementaryEntries.length}</b></header>
              <div>
                {supplementaryEntries.map(([label, value]) => <p key={label}><span>{label}</span><code>{value}</code></p>)}
              </div>
            </div>
          )}
        </section>
      )}

      <section className={styles.spatialPanel} aria-label="Spatial Incident Context">
        <PanelHeader
          label="Spatial incident context"
          value={
            spatialContext.kind === "telemetry"
              ? (spatialContext.isCommunicationLoss
                ? "LAST KNOWN UAV POSITION"
                : (deviationOverlay.isRouteDeviation || activeFlightSpatial.flightTrackSegments.length > 0)
                  ? "INCIDENT TRIGGER POSITION"
                  : "RECORDED UAV POSITION")
              : spatialContext.kind === "planned"
                ? "PLANNED LOCATION"
                : "LOCATION UNAVAILABLE"
          }
        />
        {spatialContext.kind === "telemetry" ? (
          <>
            <IncidentMap
              latitude={spatialContext.latitude}
              longitude={spatialContext.longitude}
              uavCode={incident.uavCode}
              size="detail"
              markerKind={spatialContext.isCommunicationLoss ? "uav-last-known" : "uav-recorded"}
              markerBadge={incident.uavCode ? "UAV" : "!"}
              positionLabel={spatialContext.label}
              sampleTimestamp={spatialContext.sampleTimestamp ? formatDate(spatialContext.sampleTimestamp) : null}
              plannedRoute={activeFlightSpatial.plannedRoute}
              plannedRouteLabel={activeFlightSpatial.plannedRouteLabel}
              flightTrackSegments={activeFlightSpatial.flightTrackSegments}
              corridorRadiusMeters={deviationOverlay.corridorRadiusMeters}
              deviationOffset={deviationOverlay.deviationOffset}
              isActiveIncident={status !== "resolved"}
              showHud={false}
            />
            <div className={`${styles.coordinateSummary} ${highlight?.focusMetricKey === "fix" ? styles.metricSpotlight : ""}`}>
              <span className={spatialContext.isCommunicationLoss ? styles.legendLastKnown : styles.legendRecorded}>
                <i />
                {spatialContext.label}
              </span>
              <code className={styles.singleCoordinateLine}>
                {formatCoordinatePair(spatialContext.latitude, spatialContext.longitude)}
              </code>
            </div>
            {(spatialContext.sampleTimestamp || spatialContext.receivedAt) && (
              <div className={styles.spatialTimestamps}>
                {spatialContext.sampleTimestamp && (
                  <div>
                    <span>GPS SAMPLE TIME</span>
                    <b>{formatDate(spatialContext.sampleTimestamp)}</b>
                  </div>
                )}
                {spatialContext.receivedAt && (
                  <div>
                    <span>RECEIVED BY SYSTEM</span>
                    <b>{formatDate(spatialContext.receivedAt)}</b>
                  </div>
                )}
              </div>
            )}
          </>
        ) : spatialContext.kind === "planned" ? (
          <>
            <IncidentMap
              latitude={spatialContext.latitude}
              longitude={spatialContext.longitude}
              uavCode={incident.uavCode}
              size="detail"
              markerKind="planned-waypoint"
              markerBadge={spatialContext.markerBadge}
              positionLabel={spatialContext.label}
              plannedRoute={activeFlightSpatial.plannedRoute}
              plannedRouteLabel={activeFlightSpatial.plannedRouteLabel}
              showHud={false}
            />
            <div className={styles.coordinateSummary}>
              <span className={styles.legendPlanned}>
                <i />
                {spatialContext.label}
              </span>
              <code className={styles.singleCoordinateLine}>
                {formatCoordinatePair(spatialContext.latitude, spatialContext.longitude)}
              </code>
            </div>
            <div className={styles.spatialTimestamps}>
              <div><span>PLANNED POINT</span><b>{spatialContext.pointLabel}</b></div>
              {(spatialContext.forecastTime || spatialContext.estimatedArrivalTime) ? (
                <div>
                  <span>{spatialContext.forecastTime ? "FORECAST TIME" : "ESTIMATED ARRIVAL"}</span>
                  <b>{formatDate(spatialContext.forecastTime ?? spatialContext.estimatedArrivalTime)}</b>
                </div>
              ) : (
                <div>
                  <span>PLANNED ALTITUDE</span>
                  <b>{spatialContext.altitudeMeters !== null ? `${spatialContext.altitudeMeters.toFixed(1)} m` : "Unavailable"}</b>
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            <div className={styles.spatialUnavailable}>
              <div className={styles.spatialUnavailableBadge}>
                <MapPinOff size={18} aria-hidden="true" />
                <span>{spatialContext.isPreflight ? "PRE-FLIGHT EVIDENCE" : "TELEMETRY POSITION"}</span>
              </div>
              <strong>{spatialContext.label}</strong>
              <p>{spatialContext.reason}</p>
            </div>
            {!spatialContext.isPreflight && (sourceTimestamp || receivedAt) && (
              <div className={styles.spatialTimestamps}>
                {sourceTimestamp && (
                  <div><span>GPS SAMPLE TIME</span><b>{formatDate(sourceTimestamp)}</b></div>
                )}
                {receivedAt && (
                  <div><span>RECEIVED BY SYSTEM</span><b>{formatDate(receivedAt)}</b></div>
                )}
              </div>
            )}
          </>
        )}
        {evidenceDetails.length > 0 && (
          <details className={styles.evidenceDisclosure}>
            <summary>
              <span>Evidence details</span>
              <b>{evidenceDetails.length} FIELD{evidenceDetails.length === 1 ? "" : "S"} <ChevronDown size={14} aria-hidden="true" className={styles.disclosureChevron} /></b>
            </summary>
            <dl>
              {evidenceDetails.map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </details>
        )}
      </section>

      <aside className={styles.actionPanel} data-status={status}>
        <PanelHeader label="Resolution & timeline" value={status === "resolved" ? "Closed" : incident.status} />
        <div className={styles.timeline}>
          <h2>TIMELINE</h2>
          {history.length ? history.map(event => {
            const transition = describeIncidentTransition(event);
            return (
              <TimelineItem
                key={event.id}
                time={event.createdAt}
                label={transition.badgeLabel}
                title={transition.title}
                text={transition.summary}
                tone={transition.tone}
              />
            );
          }) : (() => {
            const fallback = describeInitialIncidentTimeline(incident.status, incident.acknowledgedByName);
            return (
              <TimelineItem
                time={incident.createdAt}
                label={fallback.badgeLabel}
                title={fallback.title}
                text={fallback.summary}
                tone={fallback.tone}
              />
            );
          })()}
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
            <label htmlFor="incident-resolution-notes">Operational notes / resolution reason <b>*</b></label>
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
                  ? "Required before closing this incident."
                  : "Saved permanently when resolved."}
              </small>
              <b id="incident-resolution-count">{resolutionDraft.length}/{NOTE_LIMIT}</b>
            </div>
            <div className={styles.noteTemplates} aria-label="Resolution note templates">
              <span>Quick note templates</span>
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
        ) : null}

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
                ? "Acknowledge receipt to confirm you have reviewed this finding. Only an Operations Manager may close the incident."
                : "Acknowledgement recorded. Only an Operations Manager may close the incident.")}
          </p>
        </div> : <div className={styles.readOnlyNotice}>{actionMessage || "Incident closed / history is read-only"}</div>}
      </aside>
    </div>
  </div>;
}

function PanelHeader({ label, value }: { label: string; value: string }) {
  return <header className={styles.panelHeader}><span>{label}</span><b>{value}</b></header>;
}

function MetricCard({ label, value, subValue, tone, highlighted = false }: {
  label: string; value: string; subValue?: string; tone: "cyan" | "green" | "danger" | "violet" | "amber"; highlighted?: boolean;
}) {
  return <article className={`${styles.metricCard} ${highlighted ? styles.metricCardHighlight : ""}`}>
    <span>{label}</span>
    <strong className={styles[tone]}>{value}</strong>
    {subValue && <small>{subValue}</small>}
  </article>;
}

function TimelineItem({
  time,
  label,
  title,
  text,
  tone,
}: {
  time: string | null;
  label: string;
  title: string;
  text: string;
  tone: IncidentTimelineTone;
}) {
  return (
    <article className={`${styles.timelineItem} ${styles[`timeline_${tone}`] ?? ""}`}>
      <i aria-hidden="true" />
      <div>
        <header><time>{formatDate(time)}</time><b>{label}</b></header>
        <strong>{title}</strong>
        <p>{text}</p>
      </div>
    </article>
  );
}

function DetailState({ title, description, loading = false, action }: { title: string; description: string; loading?: boolean; action?: React.ReactNode }) {
  return <section className={styles.detailState}>{loading && <i />}<h1>{title}</h1><p>{description}</p>{action}</section>;
}
