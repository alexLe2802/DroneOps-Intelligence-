"use client";

import { apiInstant } from "@/lib/portal/vietnam-time";
import {
  asEvidenceRecord,
  evidenceNumber,
  evidenceText,
  explainIncidentTrigger,
  extractIncidentHighlight,
  formatCoordinatePair,
  formatIncidentTypeLabel,
  isPreflightIncidentType,
  parsePreflightEvidence,
  resolveSpatialIncidentContext,
} from "@/lib/portal/incident-display";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { AlertTriangle, MapPinOff, RefreshCw } from "lucide-react";
import type { Account } from "@/lib/auth/types";
import { getIncident, getIncidents } from "@/lib/portal/client";
import {
  buildIncidentDeviationOverlay,
  EMPTY_INCIDENT_FLIGHT_CONTEXT,
  fetchIncidentFlightContext,
  type IncidentFlightSpatialContext,
} from "@/lib/portal/incident-spatial";
import type { IncidentDetail, IncidentItem, PagedIncidents } from "@/lib/portal/types";
import MonitoringSettings from "./monitoring-settings";
import IncidentMap from "./incident-map";
import styles from "./incident-management.module.css";

const PAGE_SIZE = 6;
const EMPTY_PAGE: PagedIncidents = { items: [], totalCount: 0, pageNumber: 1, pageSize: PAGE_SIZE, totalPages: 0 };
const SEVERITIES = ["", "Critical", "High", "Warning", "Medium", "Low"];
const TYPES = ["", "LowBattery", "AltitudeExceeded", "SpeedExceeded", "GeofenceBreach", "RouteDeviation", "CommunicationLoss", "PreflightValidation"];

type Summary = { total: number; open: number; acknowledged: number; resolved: number };

const keyOf = (value: string | null | undefined) => (value ?? "unknown").replace(/\s+/g, "").toLowerCase();
const apiDate = (value: string, endOfDay = false) => value ? new Date(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}+07:00`).toISOString() : undefined;

function formatDate(value: string | null | undefined, includeTime = true) {
  if (!value) return "Unavailable";
  const date = apiInstant(value);
  if (Number.isNaN(date.getTime())) return "Unavailable";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Ho_Chi_Minh",
    day: "2-digit", month: "short", year: "numeric",
    ...(includeTime ? { hour: "2-digit", minute: "2-digit", second: "2-digit" } : {}),
  }).format(date);
}

function relativeAge(value: string) {
  const elapsed = Date.now() - new Date(value).getTime();
  if (!Number.isFinite(elapsed) || elapsed < 0) return "just now";
  const minutes = Math.floor(elapsed / 60000);
  if (minutes < 1) return "less than a minute ago";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function compactMetric(value: number, suffix: string, digits = 1) {
  return `${Number(value.toFixed(digits))}${suffix}`;
}

export default function IncidentManagementClient({ account }: { account: Account }) {
  const [data, setData] = useState<PagedIncidents>(EMPTY_PAGE);
  const [summary, setSummary] = useState<Summary>({ total: 0, open: 0, acknowledged: 0, resolved: 0 });
  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [severity, setSeverity] = useState("");
  const [status, setStatus] = useState("");
  const [type, setType] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [detail, setDetail] = useState<IncidentDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [refreshToken, setRefreshToken] = useState(0);
  const [dismissedPriorityId, setDismissedPriorityId] = useState("");
  const [inspectorSpatialState, setInspectorSpatialState] = useState<{
    incidentId: string;
    data: IncidentFlightSpatialContext;
  }>({
    incidentId: "",
    data: EMPTY_INCIDENT_FLIGHT_CONTEXT,
  });
  const missionSpatialCacheRef = useRef<Map<string, IncidentFlightSpatialContext>>(new Map());

  const isManager = account.role === "operation_manager";

  const loadSummary = useCallback(async () => {
    const [all, open, acknowledged, resolved] = await Promise.all([
      getIncidents({ pageSize: 1 }),
      getIncidents({ pageSize: 1, status: "Open" }),
      getIncidents({ pageSize: 1, status: "Acknowledged" }),
      getIncidents({ pageSize: 1, status: "Resolved" }),
    ]);
    setSummary({ total: all.totalCount, open: open.totalCount, acknowledged: acknowledged.totalCount, resolved: resolved.totalCount });
  }, []);

  const loadList = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await getIncidents({
        pageNumber: page,
        pageSize: PAGE_SIZE,
        search,
        severity,
        status,
        type,
        fromDate: apiDate(fromDate),
        toDate: apiDate(toDate, true),
      });
      setData(result);
      // Keep the selected row after filtering when it still appears on the page.
      setSelectedId(current => result.items.some(item => item.id === current) ? current : result.items[0]?.id ?? "");
    } catch (reason) {
      setData({ ...EMPTY_PAGE, pageNumber: page });
      setSelectedId("");
      setError(reason instanceof Error ? reason.message : "Unable to load incident registry.");
    } finally {
      setLoading(false);
    }
  }, [fromDate, page, search, severity, status, toDate, type]);

  useEffect(() => {
    const task = window.setTimeout(() => { void loadList(); }, 0);
    return () => window.clearTimeout(task);
  }, [loadList, refreshToken]);

  useEffect(() => {
    const task = window.setTimeout(() => {
      void loadSummary().catch(reason => setError(reason instanceof Error ? reason.message : "Unable to load incident summary."));
    }, 0);
    return () => window.clearTimeout(task);
  }, [loadSummary, refreshToken]);

  useEffect(() => {
    let active = true;
    const task = window.setTimeout(() => {
      if (!selectedId) {
        setDetail(null);
        setDetailError("");
        return;
      }
      setDetailLoading(true);
      setDetailError("");
      // Load the full evidence for the row shown in the Quick Inspector.
      void getIncident(selectedId).then(result => {
        if (active) setDetail(result);
      }).catch(reason => {
        if (!active) return;
        setDetail(null);
        setDetailError(reason instanceof Error ? reason.message : "Unable to load incident evidence.");
      }).finally(() => { if (active) setDetailLoading(false); });
    }, 0);
    return () => { active = false; window.clearTimeout(task); };
  }, [selectedId, refreshToken]);

  const selectedItem = useMemo(() => data.items.find(item => item.id === selectedId) ?? null, [data.items, selectedId]);
  const selected = detail ?? selectedItem;
  const loadedDetail = detail && detail.id === selectedId ? detail : null;
  const snapshot = useMemo(() => asEvidenceRecord(detail?.evidence), [detail?.evidence]);
  const preflight = useMemo(
    () => (selected ? parsePreflightEvidence(selected.type, detail?.evidence) : null),
    [detail?.evidence, selected],
  );
  const selectedHighlight = useMemo(
    () => (selected ? extractIncidentHighlight(selected.type, selected.description, preflight) : null),
    [preflight, selected],
  );
  const selectedIsPreflight = selected ? (Boolean(preflight) || isPreflightIncidentType(selected.type)) : false;

  useEffect(() => {
    missionSpatialCacheRef.current.clear();
  }, [refreshToken]);

  useEffect(() => {
    if (!loadedDetail) return;
    const isPreflight = Boolean(parsePreflightEvidence(loadedDetail.type, loadedDetail.evidence)) || isPreflightIncidentType(loadedDetail.type);
    const controller = new AbortController();
    const targetId = loadedDetail.id;
    const cacheKey = loadedDetail.missionId;

    const task = window.setTimeout(() => {
      if (!isPreflight) {
        const cached = missionSpatialCacheRef.current.get(cacheKey);
        if (cached) {
          setInspectorSpatialState({ incidentId: targetId, data: cached });
          return;
        }
      }
      setInspectorSpatialState({ incidentId: targetId, data: EMPTY_INCIDENT_FLIGHT_CONTEXT });
      void fetchIncidentFlightContext(loadedDetail.missionId, {
        isPreflight,
        evidence: loadedDetail.evidence,
        signal: controller.signal,
      }).then(result => {
        if (controller.signal.aborted) return;
        if (!isPreflight) {
          missionSpatialCacheRef.current.set(cacheKey, result);
        }
        setInspectorSpatialState({ incidentId: targetId, data: result });
      }).catch(() => {
        if (controller.signal.aborted) return;
        setInspectorSpatialState({ incidentId: targetId, data: EMPTY_INCIDENT_FLIGHT_CONTEXT });
      });
    }, 0);

    return () => {
      window.clearTimeout(task);
      controller.abort();
    };
  }, [loadedDetail]);

  const activeInspectorFlightSpatial = selected && inspectorSpatialState.incidentId === selected.id
    ? inspectorSpatialState.data
    : EMPTY_INCIDENT_FLIGHT_CONTEXT;
  const selectedSpatial = useMemo(
    () => (selected ? resolveSpatialIncidentContext({
      type: selected.type,
      description: selected.description,
      evidence: detail?.evidence,
      preflight,
      latitude: selected.latitude,
      longitude: selected.longitude,
      sourceTimestamp: detail?.sourceTimestamp,
      receivedAt: detail?.receivedAt,
    }) : null),
    [detail?.evidence, detail?.receivedAt, detail?.sourceTimestamp, preflight, selected],
  );
  const inspectorDeviationOverlay = useMemo(
    () => (selected ? buildIncidentDeviationOverlay({
      type: selected.type,
      evidence: detail?.evidence,
      threshold: detail?.threshold,
      latitude: selectedSpatial?.kind === "telemetry" ? selectedSpatial.latitude : null,
      longitude: selectedSpatial?.kind === "telemetry" ? selectedSpatial.longitude : null,
      plannedRoute: activeInspectorFlightSpatial.plannedRoute,
      plannedRouteSource: activeInspectorFlightSpatial.plannedRouteSource,
    }) : { isRouteDeviation: false, corridorRadiusMeters: null, deviationOffset: null }),
    [activeInspectorFlightSpatial.plannedRoute, activeInspectorFlightSpatial.plannedRouteSource, detail?.evidence, detail?.threshold, selected, selectedSpatial],
  );

  const altitude = evidenceNumber(snapshot, "altitude");
  const altitudeRef = evidenceText(snapshot, "altitudeReference");
  const speed = evidenceNumber(snapshot, "speed");
  const battery = evidenceNumber(snapshot, "batteryPercent");
  const heading = evidenceNumber(snapshot, "headingDegrees");
  const flightMode = evidenceText(snapshot, "flightMode");
  const triggerExplanation = selected
    ? explainIncidentTrigger(selected.type, snapshot, detail?.appliedRule, detail?.threshold)
    : null;

  const telemetryMetrics: Array<{ label: string; value: string; tone: "cyan" | "green" | "danger" | "violet" | "amber" }> = [];
  if (speed !== null) telemetryMetrics.push({ label: "Speed", value: compactMetric(speed, " m/s", 2), tone: "green" });
  if (altitude !== null) telemetryMetrics.push({ label: altitudeRef ? `Alt (${altitudeRef})` : "Altitude", value: compactMetric(altitude, " m"), tone: "cyan" });
  if (battery !== null) telemetryMetrics.push({ label: "Battery", value: compactMetric(battery, "%", 0), tone: battery <= 20 ? "danger" : "violet" });
  if (heading !== null && telemetryMetrics.length < 4) telemetryMetrics.push({ label: "Heading", value: compactMetric(heading, "°", 0), tone: "amber" });

  const priorityIncident = data.items.find(item => keyOf(item.status) === "open" && ["critical", "high"].includes(keyOf(item.severity))) ?? null;
  const priorityFinding = priorityIncident ? extractIncidentHighlight(priorityIncident.type, priorityIncident.description, null).headline : "";
  const activeFilterCount = [search, severity, status, type, fromDate, toDate].filter(Boolean).length;

  function applySearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPage(1);
    setSearch(searchInput.trim());
  }

  function resetFilters() {
    setSearchInput("");
    setSearch("");
    setSeverity("");
    setStatus("");
    setType("");
    setFromDate("");
    setToDate("");
    setPage(1);
  }

  function selectStatus(nextStatus: string) {
    setStatus(nextStatus);
    setPage(1);
  }

  const preflightOutcome = preflight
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
    : "Unavailable";

  return <div className={styles.registry}>
    <header className={styles.heading}>
      <div>
        <h1>{isManager ? "Incident Management" : "My Incidents"}</h1>
        <p>
          {isManager
            ? "Monitor operational incidents, verify locations, and close resolved cases."
            : "Review safety alerts, pre-flight warnings, and recorded UAV positions."}
        </p>
      </div>
      <div className={styles.headingTools}>
        <button type="button" onClick={() => setRefreshToken(value => value + 1)} disabled={loading}>
          <RefreshCw size={15} aria-hidden="true" /> Refresh
        </button>
      </div>
    </header>

    {priorityIncident && priorityIncident.id !== dismissedPriorityId && <section className={styles.priorityBanner} aria-label="Priority incident alert">
      <div className={styles.prioritySignal}><i /><span>{priorityIncident.severity.toUpperCase()}</span></div>
      <div className={styles.priorityMessage}>
        <b>{priorityIncident.title}</b>
        {priorityFinding && <span>{priorityFinding}</span>}
      </div>
      <Link className={styles.inspectPriority} href={`/portal/incidents/${encodeURIComponent(priorityIncident.id)}`}>Inspect</Link>
      <button type="button" className={styles.dismissPriority} aria-label="Dismiss priority incident alert" title="Dismiss alert" onClick={() => setDismissedPriorityId(priorityIncident.id)}>&times;</button>
    </section>}

    <MonitoringSettings manager={isManager} />

    {error && <div className={styles.errorBanner} role="alert"><span>{error}</span><button type="button" onClick={() => setRefreshToken(value => value + 1)}>Retry</button></div>}

    <section className={styles.summaryGrid} aria-label="Incident summary">
      <SummaryCard label="All incidents" value={summary.total} tone="cyan" active={!status} onSelect={() => selectStatus("")} />
      <SummaryCard label="Open" value={summary.open} tone="danger" active={status === "Open"} onSelect={() => selectStatus("Open")} />
      <SummaryCard label="Acknowledged" value={summary.acknowledged} tone="violet" active={status === "Acknowledged"} onSelect={() => selectStatus("Acknowledged")} />
      <SummaryCard label="Resolved" value={summary.resolved} tone="green" active={status === "Resolved"} onSelect={() => selectStatus("Resolved")} />
    </section>

    <section className={styles.filterPanel} aria-label="Incident filters">
      <div className={styles.filterRow}>
        <form onSubmit={applySearch} className={styles.searchForm}>
          <input value={searchInput} onChange={event => setSearchInput(event.target.value)} aria-label="Search incidents" placeholder="Search title, UAV, or finding..." />
          <button type="submit">Search</button>
        </form>
        <select aria-label="Filter by incident type" value={type} onChange={event => { setType(event.target.value); setPage(1); }}>
          {TYPES.map(item => <option key={item || "all"} value={item}>{item ? formatIncidentTypeLabel(item) : "All types"}</option>)}
        </select>
        <select aria-label="Filter by severity" value={severity} onChange={event => { setSeverity(event.target.value); setPage(1); }}>
          {SEVERITIES.map(item => <option key={item || "all"} value={item}>{item || "All severities"}</option>)}
        </select>
        <details className={styles.dateToggle}>
          <summary>{fromDate || toDate ? `${fromDate || "…"} → ${toDate || "…"}` : "Date range"}</summary>
          <div className={styles.datePopover}>
            <label><span>From</span><input type="date" value={fromDate} max={toDate || undefined} onChange={event => { setFromDate(event.target.value); setPage(1); }} /></label>
            <label><span>To</span><input type="date" value={toDate} min={fromDate || undefined} onChange={event => { setToDate(event.target.value); setPage(1); }} /></label>
          </div>
        </details>
        {activeFilterCount > 0 && (
          <button type="button" className={styles.clearFiltersButton} onClick={resetFilters}>
            Clear ({activeFilterCount})
          </button>
        )}
      </div>
    </section>

    <div className={styles.triageWorkspace}>
      <section className={styles.tablePanel} aria-busy={loading}>
        <header className={styles.tableHeader}>
          <div><span>Incident queue</span><b>{data.totalCount} record{data.totalCount === 1 ? "" : "s"}</b></div>
          <small>Select a row to preview, or open full details</small>
        </header>
        {loading ? (
          <RegistryState title="Loading incidents" description="Retrieving incident records." />
        ) : data.items.length ? (
          <div className={styles.incidentRows}>
            {data.items.map(item => (
              <IncidentRow key={item.id} item={item} selected={item.id === selectedId} onSelect={() => setSelectedId(item.id)} />
            ))}
          </div>
        ) : (
          <RegistryState
            title={activeFilterCount ? "No matching incidents" : "No incidents recorded"}
            description={activeFilterCount ? "Adjust your search or filters to see other records." : "No incidents have been recorded in your access scope."}
          />
        )}
        <footer className={styles.pagination}>
          <span>Showing <b>{data.items.length ? (data.pageNumber - 1) * data.pageSize + 1 : 0}–{Math.min(data.pageNumber * data.pageSize, data.totalCount)}</b> of <b>{data.totalCount}</b></span>
          <div>
            <button type="button" onClick={() => setPage(value => Math.max(1, value - 1))} disabled={page <= 1 || loading} aria-label="Previous page">&#8249;</button>
            <b>Page {data.pageNumber || 1} / {Math.max(1, data.totalPages)}</b>
            <button type="button" onClick={() => setPage(value => value + 1)} disabled={page >= data.totalPages || loading} aria-label="Next page">&#8250;</button>
          </div>
        </footer>
      </section>

      <aside className={styles.inspectorPanel} aria-label="Selected incident snapshot">
        {detailLoading ? (
          <RegistryState title="Loading snapshot" description="Retrieving recorded evidence." compact />
        ) : detailError ? (
          <div className={styles.focusError}>{detailError}</div>
        ) : selected ? (
          <>
            <header className={styles.inspectorHeader}>
              <div>
                <div className={styles.inspectorBadges}>
                  <StatusBadge value={selected.severity} />
                  <StatusBadge value={selected.status} />
                </div>
                <h2>{selected.title}</h2>
                <small>{formatIncidentTypeLabel(selected.type)} · {selected.uavCode ?? "Unassigned UAV"}</small>
              </div>
              <Link href={`/portal/incidents/${selected.id}`}>Open record</Link>
            </header>

            {selectedHighlight && (
              <div className={styles.focusHeadline}>
                <AlertTriangle size={16} aria-hidden="true" />
                <div>
                  <strong>{selectedHighlight.headline}</strong>
                  {triggerExplanation && <small>{triggerExplanation}</small>}
                  {!triggerExplanation && selectedHighlight.secondaryItems.length > 0 && (
                    <small>{selectedHighlight.secondaryItems[0]}</small>
                  )}
                </div>
              </div>
            )}

            {selectedIsPreflight && preflight ? (
              <div className={styles.focusMetrics}>
                <FocusMetric label="Readiness" value={preflightOutcome} tone={!preflight.isValid ? "danger" : preflight.warnings.length > 0 ? "amber" : "green"} />
                <FocusMetric label="Blocking" value={`${preflight.issues.length}`} tone={preflight.issues.length > 0 ? "danger" : "green"} />
                <FocusMetric label="Weather" value={preflight.weather?.overallRisk ?? "Unavailable"} tone={preflight.weather?.overallRisk.toLowerCase() === "high" ? "danger" : "amber"} />
                <FocusMetric
                  label="Battery"
                  value={preflight.battery?.requiredPercent !== null && preflight.battery?.requiredPercent !== undefined
                    ? `${preflight.battery.requiredPercent.toFixed(1)}%`
                    : "Unavailable"}
                  tone="violet"
                />
              </div>
            ) : telemetryMetrics.length > 0 ? (
              <div className={styles.focusMetrics}>
                {telemetryMetrics.map(item => (
                  <FocusMetric key={item.label} label={item.label} value={item.value} tone={item.tone} />
                ))}
              </div>
            ) : null}

            {selectedSpatial && (selectedSpatial.kind === "telemetry" || selectedSpatial.kind === "planned") ? (
              <div className={styles.inspectorSpatial}>
                <IncidentMap
                  latitude={selectedSpatial.latitude}
                  longitude={selectedSpatial.longitude}
                  uavCode={selected.uavCode}
                  compact
                  showHud={false}
                  markerKind={selectedSpatial.kind === "planned"
                    ? "planned-waypoint"
                    : selectedSpatial.isCommunicationLoss
                      ? "uav-last-known"
                      : "uav-recorded"}
                  markerBadge={selectedSpatial.kind === "planned" ? selectedSpatial.markerBadge : undefined}
                  positionLabel={selectedSpatial.label}
                  sampleTimestamp={selectedSpatial.kind === "telemetry" && selectedSpatial.sampleTimestamp ? formatDate(selectedSpatial.sampleTimestamp) : null}
                  plannedRoute={activeInspectorFlightSpatial.plannedRoute}
                  plannedRouteLabel={activeInspectorFlightSpatial.plannedRouteLabel}
                  flightTrackSegments={activeInspectorFlightSpatial.flightTrackSegments}
                  corridorRadiusMeters={inspectorDeviationOverlay.corridorRadiusMeters}
                  deviationOffset={inspectorDeviationOverlay.deviationOffset}
                  isActiveIncident={keyOf(selected.status) !== "resolved"}
                />
                <div className={styles.inspectorCoordRow}>
                  <span>{selectedSpatial.label}</span>
                  <code>{formatCoordinatePair(selectedSpatial.latitude, selectedSpatial.longitude)}</code>
                </div>
              </div>
            ) : selectedSpatial ? (
              <div className={styles.inspectorLocationUnavailable}>
                <MapPinOff size={15} aria-hidden="true" />
                <div>
                  <b>{selectedSpatial.label}</b>
                  <span>{selectedSpatial.reason}</span>
                </div>
              </div>
            ) : null}

            <footer className={styles.inspectorFooter}>
              <span>Mission: <b>{selected.missionName || selected.missionId}</b></span>
              {flightMode && !selectedIsPreflight && <span>Mode: <b>{flightMode}</b></span>}
              <span>Recorded: <b>{formatDate(selected.createdAt)}</b></span>
            </footer>
          </>
        ) : (
          <RegistryState title="No incident selected" description="Select a record from the queue to inspect its details." compact />
        )}
      </aside>
    </div>
  </div>;
}

function SummaryCard({ label, value, tone, active, onSelect }: {
  label: string; value: number; tone: "cyan" | "danger" | "violet" | "green"; active: boolean; onSelect: () => void;
}) {
  return <button type="button" className={`${styles.summaryCard} ${styles[tone]} ${active ? styles.summaryActive : ""}`} aria-pressed={active} onClick={onSelect}>
    <span className={styles.summaryLabel}><i />{label}</span>
    <strong className={styles.summaryCount}>{String(value).padStart(2, "0")}</strong>
  </button>;
}

function StatusBadge({ value }: { value: string }) {
  return <span className={`${styles.statusBadge} ${styles[`status${keyOf(value)}`] ?? ""}`}>{value}</span>;
}

function FocusMetric({ label, value, tone }: { label: string; value: string; tone: "cyan" | "green" | "danger" | "violet" | "amber" }) {
  return <div className={styles.focusMetric}><span>{label}</span><b className={styles[tone]}>{value}</b></div>;
}

function IncidentRow({ item, selected, onSelect }: { item: IncidentItem; selected: boolean; onSelect: () => void }) {
  const severityKey = keyOf(item.severity);
  const rowSummary = extractIncidentHighlight(item.type, item.description, null).headline;
  return <article className={`${styles.incidentRow} ${selected ? styles.selected : ""}`} role="button" tabIndex={0} aria-pressed={selected} onClick={onSelect} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onSelect(); } }}>
    <span className={`${styles.severityLine} ${styles[`severity${severityKey}`] ?? ""}`} aria-hidden="true" />
    <div className={styles.rowMain}>
      <div className={styles.rowTitleLine}>
        <h3>{item.title}</h3>
        <div className={styles.rowBadges}>
          <StatusBadge value={item.severity} />
          <StatusBadge value={item.status} />
        </div>
      </div>
      <p className={styles.rowProblem}>{rowSummary || "No details recorded"}</p>
      <div className={styles.rowMeta}>
        <span><b>{item.uavCode ?? "Unassigned UAV"}</b> · {item.missionName || item.missionId.slice(0, 8)}</span>
        <span>{formatIncidentTypeLabel(item.type)}</span>
        <span title={formatDate(item.createdAt)}>{relativeAge(item.createdAt)}</span>
      </div>
    </div>
    <div className={styles.rowAction}><Link href={`/portal/incidents/${item.id}`} onClick={event => event.stopPropagation()}>Inspect</Link></div>
  </article>;
}

function RegistryState({ title, description, compact = false }: { title: string; description: string; compact?: boolean }) {
  const loading = title.toLowerCase().startsWith("loading");
  return <div className={`${styles.registryState} ${compact ? styles.compact : ""}`}>{loading && <i />}<b>{title}</b><span>{description}</span></div>;
}
