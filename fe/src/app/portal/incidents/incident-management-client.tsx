"use client";

import { apiInstant } from "@/lib/portal/vietnam-time";
import {
  asEvidenceRecord,
  evidenceNumber,
  evidenceText,
  explainIncidentTrigger,
  extractIncidentHighlight,
  formatIncidentTypeLabel,
  incidentDescription,
  isPreflightIncidentType,
  parsePreflightEvidence,
} from "@/lib/portal/incident-display";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { AlertTriangle, RefreshCw } from "lucide-react";
import type { Account } from "@/lib/auth/types";
import { getIncident, getIncidents, getMission } from "@/lib/portal/client";
import type { IncidentDetail, IncidentItem, PagedIncidents } from "@/lib/portal/types";
import MonitoringSettings from "./monitoring-settings";
import IncidentMap, { hasCoordinates } from "./incident-map";
import styles from "./incident-management.module.css";

const PAGE_SIZE = 6;
const EMPTY_PAGE: PagedIncidents = { items: [], totalCount: 0, pageNumber: 1, pageSize: PAGE_SIZE, totalPages: 0 };
const SEVERITIES = ["", "Critical", "High", "Warning", "Medium", "Low"];
const STATUSES = ["", "Open", "Acknowledged", "Resolved"];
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

  const altitude = evidenceNumber(snapshot, "altitude");
  const altitudeRef = evidenceText(snapshot, "altitudeReference");
  const speed = evidenceNumber(snapshot, "speed");
  const battery = evidenceNumber(snapshot, "batteryPercent");
  const heading = evidenceNumber(snapshot, "headingDegrees");
  const flightMode = evidenceText(snapshot, "flightMode");
  const sourceId = evidenceText(snapshot, "sourceId");
  const triggerExplanation = selected
    ? explainIncidentTrigger(selected.type, snapshot, detail?.appliedRule, detail?.threshold)
    : null;

  const selectedLat = evidenceNumber(snapshot, "latitude") ?? selected?.latitude ?? null;
  const selectedLon = evidenceNumber(snapshot, "longitude") ?? selected?.longitude ?? null;
  const selectedHasFix = hasCoordinates(selectedLat, selectedLon);

  const telemetryHighlights: Array<readonly [string, string]> = [];
  if (sourceId) telemetryHighlights.push(["Source", sourceId]);
  if (flightMode) telemetryHighlights.push(["Flight Mode", flightMode]);
  const voltage = evidenceNumber(snapshot, "batteryVoltageVolts");
  if (voltage !== null) telemetryHighlights.push(["Voltage", `${voltage.toFixed(1)} V`]);
  const temp = evidenceNumber(snapshot, "boardTemperatureCelsius");
  if (temp !== null) telemetryHighlights.push(["Board Temp", `${temp.toFixed(1)} C`]);
  const visibleTelemetryHighlights = telemetryHighlights.slice(0, 4);

  const roleTitle = isManager ? "MANAGER SCOPE / ALL MISSIONS" : "PILOT SCOPE / OWN MISSIONS";
  const priorityIncident = data.items.find(item => keyOf(item.status) === "open" && ["critical", "high"].includes(keyOf(item.severity))) ?? null;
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

  const [plannedCoord, setPlannedCoord] = useState<{ missionId: string; lat: number; lon: number } | null>(null);
  const selectedMissionId = selected?.missionId ?? null;
  useEffect(() => {
    if (!selectedMissionId || selectedHasFix) return;
    let active = true;
    void getMission(selectedMissionId).then(mission => {
      if (!active) return;
      const first = mission.waypoints?.find(wp => Number.isFinite(wp.latitude) && Number.isFinite(wp.longitude));
      if (first) setPlannedCoord({ missionId: selectedMissionId, lat: first.latitude, lon: first.longitude });
    }).catch(() => {});
    return () => { active = false; };
  }, [selectedMissionId, selectedHasFix]);

  const activePlannedCoord = selected && plannedCoord?.missionId === selected.missionId ? plannedCoord : null;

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
            ? "Fleet-wide anomaly detection, spatial evidence, detector rules, and incident resolution."
            : "Incident reports, safety alerts, and pre-flight advisories for your assigned missions."}
        </p>
      </div>
      <div className={styles.headingTools}>
        <span><i /> API LINK ACTIVE</span>
        <b>{roleTitle}</b>
        <button type="button" onClick={() => setRefreshToken(value => value + 1)} disabled={loading}>
          <RefreshCw size={15} aria-hidden="true" /> Refresh
        </button>
      </div>
    </header>

    {priorityIncident && priorityIncident.id !== dismissedPriorityId && <section className={styles.priorityBanner} aria-label="Priority incident alert">
      <div className={styles.prioritySignal}><i /><span>PRIORITY INCIDENT</span></div>
      <div className={styles.priorityMessage}><b>{priorityIncident.title}</b></div>
      <StatusBadge value={priorityIncident.severity} />
      <Link className={styles.inspectPriority} href={`/portal/incidents/${encodeURIComponent(priorityIncident.id)}`}>INSPECT RECORD</Link>
      <button type="button" className={styles.dismissPriority} aria-label="Dismiss priority incident alert" title="Dismiss alert" onClick={() => setDismissedPriorityId(priorityIncident.id)}>&times;</button>
    </section>}

    <MonitoringSettings manager={isManager} />

    {error && <div className={styles.errorBanner} role="alert"><span>{error}</span><button type="button" onClick={() => setRefreshToken(value => value + 1)}>RETRY</button></div>}

    <section className={styles.summaryGrid} aria-label="Incident summary">
      <SummaryCard eyebrow="REGISTRY VOLUME" label="Total Recorded" value={summary.total} tone="cyan" icon="registry" note="ACCESS SCOPE" active={!status} onSelect={() => selectStatus("")} />
      <SummaryCard eyebrow="REQUIRES ACTION" label="Active / Unresolved" value={summary.open} tone="danger" icon="alert" note="ACTION REQUIRED" active={status === "Open"} onSelect={() => selectStatus("Open")} />
      <SummaryCard eyebrow="OPERATOR HANDLED" label="Acknowledged" value={summary.acknowledged} tone="violet" icon="acknowledged" note="TRIAGE ACTIVE" active={status === "Acknowledged"} onSelect={() => selectStatus("Acknowledged")} />
      <SummaryCard eyebrow="MISSION SAFE" label="Resolved / Closed" value={summary.resolved} tone="green" icon="resolved" note="MITIGATION RECORDED" active={status === "Resolved"} onSelect={() => selectStatus("Resolved")} />
    </section>

    <section className={styles.focusGrid} aria-label="Selected incident telemetry overview">
      <article className={styles.telemetryFocus}>
        <header>
          <div>
            <span>{selectedIsPreflight ? "PRE-FLIGHT CHECK SUMMARY" : "ACTIVE TELEMETRY SNAPSHOT"}</span>
            <b>{selected ? `// ${selected.id.slice(0, 8).toUpperCase()}` : "// NO RECORD"}</b>
          </div>
          {selected && <Link href={`/portal/incidents/${selected.id}`}>OPEN INVESTIGATION</Link>}
        </header>
        {detailLoading ? (
          <RegistryState title="READING INCIDENT SNAPSHOT" description="Retrieving immutable evidence for the selected incident." compact />
        ) : detailError ? (
          <div className={styles.focusError}>{detailError}</div>
        ) : selected ? (
          selectedIsPreflight && preflight ? (
            <>
              <div className={styles.focusIncidentTitle}>
                <div><StatusBadge value={selected.severity} /><h2>{selected.title}</h2></div>
                <span>{formatIncidentTypeLabel(selected.type).toUpperCase()}</span>
              </div>
              {selectedHighlight && (
                <div className={styles.focusHeadline}>
                  <AlertTriangle size={16} aria-hidden="true" />
                  <div>
                    <strong>{selectedHighlight.headline}</strong>
                    {selectedHighlight.secondaryItems.length > 0 && (
                      <small>{selectedHighlight.secondaryItems[0]}</small>
                    )}
                  </div>
                </div>
              )}
              <div className={styles.focusMetrics}>
                <FocusMetric
                  label="OUTCOME"
                  value={preflightOutcome}
                  tone={!preflight.isValid ? "danger" : preflight.warnings.length > 0 ? "amber" : "green"}
                />
                <FocusMetric
                  label="BLOCKING ISSUES"
                  value={`${preflight.issues.length}`}
                  tone={preflight.issues.length > 0 ? "danger" : "green"}
                />
                <FocusMetric
                  label="WEATHER RISK"
                  value={preflight.weather?.overallRisk ?? "UNAVAILABLE"}
                  tone={preflight.weather?.overallRisk.toLowerCase() === "high" ? "danger" : "amber"}
                />
                <FocusMetric
                  label="BATTERY ESTIMATE"
                  value={preflight.battery?.requiredPercent !== null && preflight.battery?.requiredPercent !== undefined
                    ? `${preflight.battery.requiredPercent.toFixed(1)}%`
                    : "UNAVAILABLE"}
                  tone="violet"
                />
              </div>
              <footer>
                <span>MISSION <b>{selected.missionName || selected.missionId}</b></span>
                <span>UAV <b>{selected.uavCode ?? "UNASSIGNED"}</b></span>
                <span>STAGE <b>{preflight.stage}</b></span>
                <span>CHECKED <b>{formatDate(preflight.checkedAt ?? selected.createdAt)}</b></span>
              </footer>
            </>
          ) : (
            <>
              <div className={styles.focusIncidentTitle}>
                <div><StatusBadge value={selected.severity} /><h2>{selected.title}</h2></div>
                <span>{formatIncidentTypeLabel(selected.type).toUpperCase()}</span>
              </div>
              {selectedHighlight && (
                <div className={styles.focusHeadline}>
                  <AlertTriangle size={16} aria-hidden="true" />
                  <div>
                    <strong>{selectedHighlight.headline}</strong>
                    {triggerExplanation && <small>{triggerExplanation}</small>}
                  </div>
                </div>
              )}
              <div className={styles.focusMetrics}>
                <FocusMetric
                  label={altitudeRef ? `ALTITUDE (${altitudeRef.toUpperCase()})` : "ALTITUDE"}
                  value={altitude === null ? "NOT CAPTURED" : `${altitude.toFixed(1)} m`}
                  tone="cyan"
                />
                <FocusMetric label="GROUND SPEED" value={speed === null ? "NOT CAPTURED" : `${speed.toFixed(1)} m/s`} tone="green" />
                <FocusMetric label="BATTERY" value={battery === null ? "NOT CAPTURED" : `${battery.toFixed(0)}%`} tone={battery !== null && battery <= 20 ? "danger" : "violet"} />
                <FocusMetric label="HEADING" value={heading === null ? "NOT CAPTURED" : `${heading.toFixed(0)} deg`} tone="amber" />
              </div>
              <div className={styles.focusEvidence}>
                {visibleTelemetryHighlights.length ? visibleTelemetryHighlights.map(([label, value]) => (
                  <div key={label}><span>{label}</span><code>{value}</code></div>
                )) : (
                  <p>{incidentDescription(selected.description) || "No supplementary telemetry metadata recorded."}</p>
                )}
              </div>
              <footer>
                <span>MISSION <b>{selected.missionName || selected.missionId}</b></span>
                <span>UAV <b>{selected.uavCode ?? "UNASSIGNED"}</b></span>
                <span>MODE <b>{flightMode ?? "NOT CAPTURED"}</b></span>
                <span>DETECTED <b>{formatDate(selected.createdAt)}</b></span>
              </footer>
            </>
          )
        ) : (
          <RegistryState title="NO INCIDENT SELECTED" description="Select an incident record below to inspect its snapshot." compact />
        )}
      </article>

      <article className={styles.lastFixPanel}>
        <header>
          <div>
            <span>{selectedIsPreflight ? "PRE-FLIGHT CONTEXT" : "LAST KNOWN FIX"}</span>
            <b>{selected?.uavCode ?? "NO UAV"}</b>
          </div>
          <small>{selectedHasFix ? "POSITION RECORDED" : activePlannedCoord ? "PLANNED AREA" : selectedIsPreflight ? "PRE-FLIGHT" : "NO GPS FIX"}</small>
        </header>
        {selected && selectedHasFix ? (
          <IncidentMap latitude={selectedLat} longitude={selectedLon} uavCode={selected.uavCode} compact />
        ) : selected && activePlannedCoord ? (
          <IncidentMap latitude={activePlannedCoord.lat} longitude={activePlannedCoord.lon} uavCode={selected.uavCode} compact />
        ) : (
          <div className={styles.noFixPanel}>
            <b>{selectedIsPreflight ? "Pre-flight advisory — no flight GPS" : "No GPS coordinates captured"}</b>
            <p>
              {selectedIsPreflight
                ? (preflight?.weather && preflight.weather.maxWind !== null
                  ? `Forecast max wind ${preflight.weather.maxWind} m/s${preflight.weather.maxGust !== null ? ` · gust ${preflight.weather.maxGust} m/s` : ""}.`
                  : "Evaluated before takeoff.")
                : "No valid latitude or longitude was present in this incident snapshot."}
            </p>
          </div>
        )}
        <footer>
          <span>AIRFRAME <b>{selected?.uavName ?? "Unavailable"}</b></span>
          <span>STATUS <b>{selected?.status ?? "No record"}</b></span>
        </footer>
      </article>
    </section>

    <section className={styles.filterPanel} aria-label="Incident filters">
      <div className={styles.filterPrimary}>
        <form onSubmit={applySearch} className={styles.searchForm}>
          <label><span>SEARCH REGISTRY</span><input value={searchInput} onChange={event => setSearchInput(event.target.value)} placeholder="Incident title or description" /></label>
          <button type="submit">SEARCH</button>
        </form>
        <label className={styles.typeFilter}>
          <span>ANOMALY TYPE</span>
          <select value={type} onChange={event => { setType(event.target.value); setPage(1); }}>
            {TYPES.map(item => <option key={item || "all"} value={item}>{item ? formatIncidentTypeLabel(item) : "All incident types"}</option>)}
          </select>
        </label>
        <div className={styles.dateRange}>
          <label><span>FROM</span><input type="date" value={fromDate} max={toDate || undefined} onChange={event => { setFromDate(event.target.value); setPage(1); }} /></label>
          <label><span>TO</span><input type="date" value={toDate} min={fromDate || undefined} onChange={event => { setToDate(event.target.value); setPage(1); }} /></label>
        </div>
      </div>
      <div className={styles.filterMatrix}>
        <FilterGroup label="SEVERITY" value={severity} options={SEVERITIES} allLabel="ALL" onChange={next => { setSeverity(next); setPage(1); }} />
        <FilterGroup label="STATE" value={status} options={STATUSES} allLabel="ALL" onChange={selectStatus} />
        <div className={styles.filterActions}><span><b>{activeFilterCount}</b> ACTIVE FILTER{activeFilterCount === 1 ? "" : "S"}</span><button type="button" onClick={resetFilters} disabled={!activeFilterCount}>CLEAR FILTERS</button></div>
      </div>
    </section>

    <section className={styles.tablePanel} aria-busy={loading}>
      <header className={styles.tableHeader}>
        <div><span>ACTIVE INCIDENT REGISTRY</span><b>{data.totalCount} RECORD{data.totalCount === 1 ? "" : "S"}</b></div>
        <small>SELECT A RECORD TO INSPECT EVIDENCE AND HANDLING STATUS</small>
      </header>
      <div className={styles.columnHeader}><span>INCIDENT / SEVERITY</span><span>ASSET &amp; MISSION</span><span>TRIGGER SNAPSHOT</span><span>TIMESTAMP</span><span>STATUS</span><span>ACTION</span></div>
      {loading ? <RegistryState title="LOADING INCIDENT CHANNEL" description="Retrieving scoped incident records from the backend." /> : data.items.length ? <div className={styles.incidentRows}>
        {data.items.map(item => <IncidentRow key={item.id} item={item} selected={item.id === selectedId} onSelect={() => setSelectedId(item.id)} />)}
      </div> : <RegistryState title={activeFilterCount ? "NO MATCHING INCIDENTS" : "INCIDENT REGISTRY CLEAR"} description={activeFilterCount ? "No records match the current search and filter combination." : "No incidents have been recorded in your current access scope."} />}
      <footer className={styles.pagination}>
        <span>SHOWING <b>{data.items.length ? (data.pageNumber - 1) * data.pageSize + 1 : 0}-{Math.min(data.pageNumber * data.pageSize, data.totalCount)}</b> OF <b>{data.totalCount}</b></span>
        <div><button type="button" onClick={() => setPage(value => Math.max(1, value - 1))} disabled={page <= 1 || loading} aria-label="Previous page">&#8249;</button><b>PAGE {data.pageNumber || 1} / {Math.max(1, data.totalPages)}</b><button type="button" onClick={() => setPage(value => value + 1)} disabled={page >= data.totalPages || loading} aria-label="Next page">&#8250;</button></div>
      </footer>
    </section>
  </div>;
}

function SummaryCard({ eyebrow, label, value, tone, icon, note, active, onSelect }: { eyebrow: string; label: string; value: number; tone: "cyan" | "danger" | "violet" | "green"; icon: "registry" | "alert" | "acknowledged" | "resolved"; note: string; active: boolean; onSelect: () => void }) {
  const iconLabel = icon === "registry" ? "Incident registry" : icon === "alert" ? "Requires action" : icon === "acknowledged" ? "Acknowledged incidents" : "Resolved incidents";
  return <button type="button" className={`${styles.summaryCard} ${styles[tone]} ${active ? styles.summaryActive : ""}`} aria-pressed={active} onClick={onSelect}>
    <span className={styles.summaryTop}>
      <span className={styles.summaryHeading}><small>{eyebrow}</small><b>{label}</b></span>
      <span className={`${styles.summaryIcon} ${styles[`summaryIcon${icon}`]}`} role="img" aria-label={iconLabel}><i /></span>
    </span>
    <span className={styles.summaryValue}><strong>{String(value).padStart(2, "0")}</strong><small>{note}</small></span>
    <span className={styles.summaryRail} aria-hidden="true"><i /></span>
  </button>;
}

function FilterGroup({ label, value, options, allLabel, onChange }: { label: string; value: string; options: string[]; allLabel: string; onChange: (value: string) => void }) {
  return <div className={styles.filterGroup}><span>{label}</span><div>{options.map(option => <button key={option || "all"} type="button" className={value === option ? styles.filterActive : ""} aria-pressed={value === option} onClick={() => onChange(option)}>{option || allLabel}</button>)}</div></div>;
}

function StatusBadge({ value }: { value: string }) {
  return <span className={`${styles.statusBadge} ${styles[`status${keyOf(value)}`] ?? ""}`}>{value.toUpperCase()}</span>;
}

function FocusMetric({ label, value, tone }: { label: string; value: string; tone: "cyan" | "green" | "danger" | "violet" | "amber" }) {
  return <div className={styles.focusMetric}><span>{label}</span><b className={styles[tone]}>{value}</b><i /></div>;
}

function IncidentRow({ item, selected, onSelect }: { item: IncidentItem; selected: boolean; onSelect: () => void }) {
  const severityKey = keyOf(item.severity);
  const preflightRow = isPreflightIncidentType(item.type);
  const rowSummary = extractIncidentHighlight(item.type, item.description, null).headline;
  return <article className={`${styles.incidentRow} ${selected ? styles.selected : ""}`} role="button" tabIndex={0} aria-pressed={selected} onClick={onSelect} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onSelect(); } }}>
    <div className={styles.incidentIdentity}><span className={`${styles.severityLine} ${styles[`severity${severityKey}`] ?? ""}`} /><div><small>{item.id.slice(0, 8).toUpperCase()}</small><h3>{item.title}</h3><b className={styles[`severity${severityKey}`]}>{item.severity.toUpperCase()}</b></div></div>
    <div className={styles.assetCell}><strong>{item.uavCode ?? "UNASSIGNED"}</strong><span>{item.uavName ?? "UAV name unavailable"}</span><small>MISSION: {item.missionName || item.missionId.slice(0, 8)}</small></div>
    <div className={styles.triggerCell}>
      <b>{formatIncidentTypeLabel(item.type)}</b>
      <span>{rowSummary || "No description supplied"}</span>
      <small>
        {item.latitude !== null && item.longitude !== null
          ? `${item.latitude.toFixed(4)}, ${item.longitude.toFixed(4)}`
          : preflightRow
            ? "Pre-flight check (no GPS)"
            : "No GPS fix recorded"}
      </small>
    </div>
    <div className={styles.timeCell}><strong>{formatDate(item.createdAt)}</strong><span>{relativeAge(item.createdAt)}</span></div>
    <div className={styles.statusCell}><StatusBadge value={item.status} /><small>{item.resolvedAt ? `CLOSED ${formatDate(item.resolvedAt, false)}` : item.acknowledgedAt ? `ACK ${formatDate(item.acknowledgedAt, false)}` : "UNACKNOWLEDGED"}</small></div>
    <div className={styles.rowAction}><Link href={`/portal/incidents/${item.id}`} onClick={event => event.stopPropagation()}>VIEW DETAILS</Link></div>
  </article>;
}

function RegistryState({ title, description, compact = false }: { title: string; description: string; compact?: boolean }) {
  const loading = title.startsWith("LOADING") || title.startsWith("READING");
  return <div className={`${styles.registryState} ${compact ? styles.compact : ""}`}>{loading && <i />}<b>{title}</b><span>{description}</span></div>;
}
