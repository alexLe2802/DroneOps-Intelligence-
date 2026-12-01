"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "@/lib/auth/client";
import type { AccountRole } from "@/lib/auth/types";
import { formatAutomaticLimits } from "@/lib/portal/automatic-flight-limits";
import {
  createAiAssessment,
  getAiAssessments,
  getMission,
  getValidationMissionOptions,
  validateMission,
  type ValidationMissionOption,
} from "@/lib/portal/client";
import type { AiAssessment, AiRisk, MissionDetail } from "@/lib/portal/types";
import { missionActions } from "@/lib/portal/mission-review";
import { assessmentReadiness } from "@/lib/portal/assessment-readiness";
import { formatVietnamDateTime } from "@/lib/portal/vietnam-time";
import { ModuleEmpty, ModuleError, ModuleLoading } from "../module-state";
import ComparisonMap from "./comparison-map";
import LiveBattery from "./live-battery";
import {
  AlertTriangle,
  ArrowUpRight,
  BatteryMedium,
  ChevronRight,
  Database,
  GitCompare,
  History,
  RefreshCw,
  Route,
  Search,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import styles from "./assessment.module.css";

type AssessmentTab = "overview" | "similar" | "history";

const metric = (value: number | null | undefined, unit: string) =>
  value == null ? "Unavailable" : `${value.toFixed(1)} ${unit}`;

const featureLabels: Record<string, { label: string; unit?: string }> = {
  durationMinutes: { label: "Flight duration", unit: "min" },
  meanAltitudeMeters: { label: "Mean altitude", unit: "m" },
  orderedRouteShape: { label: "Ordered flight path" },
  uavMatch: { label: "Same UAV" },
};

const comparedFeatureKeys = ["durationMinutes", "meanAltitudeMeters"] as const;
const MAX_VISIBLE_INCIDENTS = 6;

function featureValue(key: string, value: number | null | undefined) {
  if (value == null) return "Unavailable";
  const unit = featureLabels[key]?.unit ?? "";
  return `${value.toFixed(1)}${unit ? ` ${unit}` : ""}`;
}

function readableIdentifier(value: string) {
  return value
    .replaceAll(/[-_]+/g, " ")
    .replace(/\bv(\d+)\b/gi, "v$1")
    .replace(/\b\w/g, character => character.toUpperCase());
}

function formatScore(value: number | null | undefined) {
  return value == null ? "Unavailable" : `${(value * 100).toFixed(1)}%`;
}

function riskKey(risk: AiRisk) {
  return `${risk.severity}|${risk.title}|${risk.evidence}`;
}

function formatIncidentType(rawTitle: string) {
  return rawTitle
    .replace(/^Historical pattern:\s*/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
}

export default function AiAssessmentClient({
  role,
  actorId,
  initialMission,
  initialProposal,
}: {
  role: AccountRole;
  actorId: string;
  initialMission: string;
  initialProposal: string;
}) {
  const isManager = role === "operation_manager";
  const [missions, setMissions] = useState<ValidationMissionOption[] | null>(null);
  const [missionQuery, setMissionQuery] = useState("");
  const [missionId, setMissionId] = useState(initialMission);
  const [context, setContext] = useState<MissionDetail | null>(null);
  const [items, setItems] = useState<AiAssessment[] | null>(null);
  const [activeAssessmentId, setActiveAssessmentId] = useState("");
  const [activeTab, setActiveTab] = useState<AssessmentTab>("overview");
  const [error, setError] = useState<unknown>(null);
  const [failureKind, setFailureKind] = useState<"load" | "generate" | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [busy, setBusy] = useState(false);
  const [validating, setValidating] = useState(false);
  const [validationStatus, setValidationStatus] = useState<{ text: string; refreshed: boolean } | null>(null);
  const [chooseMission, setChooseMission] = useState(!initialMission);
  const [energyLiveOpen, setEnergyLiveOpen] = useState(false);
  const [expandedFlights, setExpandedFlights] = useState<Record<string, boolean>>({});
  const [expandedIncidentLists, setExpandedIncidentLists] = useState<Record<string, boolean>>({});
  const [comparePrevious, setComparePrevious] = useState(false);
  const [proposalSelection, setProposalSelection] = useState(initialProposal);
  const generating = useRef(false);

  const selectedMission = missions?.find(item => item.id === missionId);
  const pending = context?.id === missionId ? context.pendingUpdate : null;
  const proposal = pending && proposalSelection === pending.id ? pending : null;
  const proposalUnavailable = Boolean(proposalSelection && !proposal && context?.id === missionId);
  const readiness = assessmentReadiness(proposal?.proposedPlan ?? (context?.id === missionId ? context : null));

  const syncUrl = useCallback((nextMissionId: string, nextProposalId: string) => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams();
    if (nextMissionId) params.set("missionId", nextMissionId);
    if (nextProposalId) params.set("updateRequestId", nextProposalId);
    const search = params.toString();
    const nextUrl = search ? `/portal/ai-assessment?${search}` : "/portal/ai-assessment";
    window.history.replaceState(null, "", nextUrl);
  }, []);

  const loadMissions = useCallback(async () => {
    setError(null);
    setFailureKind(null);
    try {
      const options = await getValidationMissionOptions(role);
      setMissions(options);
      setMissionId(current =>
        options.some(item => item.id === current)
          ? current
          : initialMission ? "" : options.find(item => item.status === "Approved")?.id ?? options[0]?.id ?? "",
      );
    } catch (reason) {
      setError(reason);
      setFailureKind("load");
    }
  }, [role, initialMission]);

  useEffect(() => {
    const timer = window.setTimeout(() => void loadMissions(), 0);
    return () => window.clearTimeout(timer);
  }, [loadMissions]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      if (!missionId) {
        setItems([]);
        setContext(null);
        setActiveAssessmentId("");
        return;
      }

      setItems(null);
      setContext(null);
      setError(null);
      setFailureKind(null);
      setValidationStatus(null);
      setExpandedFlights({});
      setExpandedIncidentLists({});
      setComparePrevious(false);
      void Promise.all([getMission(missionId, controller.signal), getAiAssessments(missionId, controller.signal)])
        .then(([mission, history]) => {
          if (!active || controller.signal.aborted) return;
          setContext(mission);
          setItems(history);
          setActiveAssessmentId(history[0]?.id ?? "");
        })
        .catch(reason => {
          if (!active || controller.signal.aborted || (reason instanceof DOMException && reason.name === "AbortError")) return;
          setError(reason);
          setFailureKind("load");
        });
    }, 0);

    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [missionId, reloadToken]);

  const filteredMissions = useMemo(() => {
    if (!missions) return [];
    const term = missionQuery.trim().toLowerCase();
    if (!term) return missions;
    return missions.filter(item =>
      item.name.toLowerCase().includes(term)
      || item.status.toLowerCase().includes(term)
      || (item.pilotName?.toLowerCase().includes(term) ?? false),
    );
  }, [missions, missionQuery]);

  function selectMission(nextId: string) {
    setProposalSelection("");
    setMissionId(nextId);
    setChooseMission(false);
    setEnergyLiveOpen(false);
    setActiveTab("overview");
    setValidationStatus(null);
    syncUrl(nextId, "");
  }

  function selectProposal(nextProposalId: string) {
    setProposalSelection(nextProposalId);
    setEnergyLiveOpen(false);
    setComparePrevious(false);
    syncUrl(missionId, nextProposalId);
  }

  async function generate() {
    if (!selectedMission || proposalUnavailable || !readiness.ready || generating.current) return;
    generating.current = true;
    setBusy(true);
    setError(null);
    setFailureKind(null);
    setValidationStatus(null);
    try {
      const created = await createAiAssessment({ missionRef: selectedMission.id, missionVersion: 1, updateRequestId: proposal?.id });
      setItems(current => [created, ...(current ?? []).filter(item => item.id !== created.id)]);
      setActiveAssessmentId(created.id);
      setActiveTab("overview");
    } catch (reason) {
      setError(reason instanceof Error ? reason : new Error("Assessment provider is unavailable."));
      setFailureKind("generate");
    } finally {
      generating.current = false;
      setBusy(false);
    }
  }

  async function runQuickValidation() {
    if (!context || validating || busy) return;
    setValidating(true);
    setValidationStatus(null);
    try {
      await validateMission(context, proposal?.id);
      setValidationStatus({
        text: "Validation refreshed. Run a new assessment to include updated airspace and weather evidence.",
        refreshed: true,
      });
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 401) {
        setError(reason);
        setFailureKind("load");
      } else {
        setValidationStatus({
          text: reason instanceof Error ? reason.message : "Unable to run mission validation.",
          refreshed: false,
        });
      }
    } finally {
      setValidating(false);
    }
  }

  if (error && !missions) return <ModuleError error={error} retry={() => void loadMissions()} />;
  if (!missions) return <ModuleLoading label="Loading missions for assessment" />;

  const planHistory = !proposalUnavailable && context?.id === missionId
    ? items?.filter(item => (item.updateRequestId ?? "") === (proposal?.id ?? ""))
    : [];
  const activeAssessment = planHistory?.find(item => item.id === activeAssessmentId) ?? planHistory?.[0];
  const activeIndex = activeAssessment && planHistory ? planHistory.findIndex(item => item.id === activeAssessment.id) : -1;
  const previousAssessment = activeIndex >= 0 && planHistory ? planHistory[activeIndex + 1] : undefined;

  const actions = context?.id === missionId ? missionActions(context, role, actorId) : null;
  const canEdit = !isManager && actions?.edit;
  const missionHref = "/portal/missions/" + encodeURIComponent(missionId);
  const actionHref = actions?.review
    ? "/portal/mission-approvals?missionId=" + encodeURIComponent(missionId)
    : canEdit ? missionHref + "/edit" : missionHref;
  const actionLabel = actions?.review ? "Open mission review" : canEdit ? "Edit mission plan" : "View mission";

  const result = activeAssessment?.result;
  const battery = result?.battery;
  const recoveryPolicy = result?.recoveryPolicy;
  const historicalFlights = result?.historicalFlights ?? [];
  const isHistorical = (risk: AiRisk) => risk.category === "Historical" || risk.title.startsWith("Historical");
  const severityOrder = { Critical: 0, High: 1, Moderate: 2, Low: 3 };
  const currentRisks = (result?.risks ?? [])
    .filter(risk => !isHistorical(risk))
    .sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);
  const urgentRisks = currentRisks.filter(risk => risk.severity === "Critical" || risk.severity === "High");
  const lowerRisks = currentRisks.filter(risk => risk.severity !== "Critical" && risk.severity !== "High");
  const primaryDisplayRisks = urgentRisks.length > 0 ? urgentRisks : currentRisks.slice(0, 2);
  const secondaryDisplayRisks = urgentRisks.length > 0 ? lowerRisks : currentRisks.slice(2);
  const historicalRisks = (result?.risks ?? []).filter(isHistorical);
  const incidentTypeById = new Map<string, string>();
  for (const risk of historicalRisks) {
    const label = formatIncidentType(risk.title);
    if (!label) continue;
    for (const id of risk.sourceIncidentIds ?? []) {
      if (!incidentTypeById.has(id)) {
        incidentTypeById.set(id, label);
      }
    }
  }
  const linkedHistoricalIncidentCount = new Set(historicalFlights.flatMap(flight => flight.incidentIds)).size;
  const outdated = Boolean(activeAssessment?.isOutdated || activeAssessment?.status === "Outdated");
  const needsValidationRefresh = Boolean(result?.missingData.some(item => /validation|weather|forecast/i.test(item)));
  const missionStatusKey = (context?.status ?? selectedMission?.status ?? "").toLowerCase().replaceAll(" ", "");
  const isTerminalMission = ["completed", "cancelled", "canceled", "aborted", "failed"].includes(missionStatusKey);
  const canQuickValidate = needsValidationRefresh && Boolean(actions?.validate);
  const isSessionExpired = error instanceof ApiError && error.status === 401;

  const reviewLabel = outdated
    ? "Outdated"
    : !result ? "Awaiting run"
      : urgentRisks.length ? "Action required"
        : currentRisks.length || result.missingData.length ? "Review needed" : "Clear";

  const verdictTone: "danger" | "warning" | "ok" | "neutral" = outdated
    ? "warning"
    : urgentRisks.length ? "danger"
      : currentRisks.length || (result?.missingData.length ?? 0) > 0 ? "warning"
        : result ? "ok" : "neutral";

  const batteryOverLimit = (battery?.requiredBatteryPercent ?? 0) > 100 || battery?.meetsEstimatedRequirement === false;
  const batteryTone: "danger" | "warning" | "ok" | "neutral" = battery?.requiredBatteryPercent == null
    ? "neutral"
    : batteryOverLimit ? "danger" : "ok";

  const diffSummary = (() => {
    if (!comparePrevious || !activeAssessment?.result || !previousAssessment?.result) return null;
    const prevCurrent = previousAssessment.result.risks.filter(risk => !isHistorical(risk));
    const prevKeys = new Set(prevCurrent.map(riskKey));
    const currKeys = new Set(currentRisks.map(riskKey));
    const added = currentRisks.filter(risk => !prevKeys.has(riskKey(risk)));
    const resolved = prevCurrent.filter(risk => !currKeys.has(riskKey(risk)));
    const currBattery = activeAssessment.result.battery?.requiredBatteryPercent ?? null;
    const prevBattery = previousAssessment.result.battery?.requiredBatteryPercent ?? null;
    const batteryDelta = currBattery != null && prevBattery != null ? currBattery - prevBattery : null;
    const gapDelta = activeAssessment.result.missingData.length - previousAssessment.result.missingData.length;
    const matchDelta = historicalFlights.length - (previousAssessment.result.historicalFlights?.length ?? 0);
    return { added, resolved, batteryDelta, gapDelta, matchDelta };
  })();

  const demandWidth = battery?.requiredBatteryPercent == null ? 0 : Math.min(100, Math.max(0, battery.requiredBatteryPercent));
  const assessedPlanName = proposal?.proposedPlan.name ?? selectedMission?.name ?? "Selected mission";
  const assessedUavLabel = proposal && proposal.proposedPlan.uavId !== context?.uavId
    ? "Proposed UAV"
    : context?.uavCode ?? "Unassigned UAV";

  return (
    <div className={styles.page} data-workspace={isManager ? "manager" : "pilot"}>
      <header className={styles.heading}>
        <div>
          <p className={styles.eyebrow}>{isManager ? "MANAGER / MISSION REVIEW" : "PILOT / FLIGHT PLANNING"}</p>
          <h1>{isManager ? "Mission Risk Review" : "AI Risk Assessment"}</h1>
          <p className={styles.headingSub}>
            {isManager ? "Review route risks, historical evidence and battery estimates." : "Check route risks, battery demand and past flights before flying."}
          </p>
        </div>
        {missions.length > 0 && (
          <div className={styles.headingActions}>
            {selectedMission && context?.id === missionId && (
              <Link className={styles.secondaryButton} href={actionHref}>
                {actionLabel} <ArrowUpRight size={14} aria-hidden="true" />
              </Link>
            )}
            <button
              type="button"
              className={styles.primaryButton}
              disabled={busy || proposalUnavailable || !selectedMission || context?.id !== missionId || !readiness.ready}
              onClick={() => void generate()}
            >
              <RefreshCw size={14} aria-hidden="true" />
              {busy ? "Assessing..." : planHistory?.length ? "Run new assessment" : "Run assessment"}
            </button>
          </div>
        )}
      </header>

      <section className={styles.setup} aria-label="Assessment setup">
        {missions.length === 0 ? (
          <ModuleEmpty title="No mission available" message="Create a mission before requesting an assessment." />
        ) : (
          <>
            <div className={styles.setupRow}>
              <div className={styles.missionBar}>
                {(chooseMission || !selectedMission) ? (
                  <>
                    {missions.length > 5 && (
                      <div className={styles.missionSearchWrap}>
                        <Search size={14} aria-hidden="true" />
                        <input
                          id="assessment-mission-search"
                          type="search"
                          aria-label="Filter missions"
                          value={missionQuery}
                          onChange={event => setMissionQuery(event.target.value)}
                          placeholder={isManager ? "Filter name, status or pilot" : "Filter name or status"}
                        />
                      </div>
                    )}
                    <div className={styles.missionPicker}>
                      <select
                        id="assessment-mission"
                        aria-label="Select mission"
                        value={missionId}
                        disabled={busy}
                        onChange={event => selectMission(event.target.value)}
                      >
                        {!missionId && <option value="">Select an accessible mission</option>}
                        {filteredMissions.length === 0 && <option value="" disabled>No missions match filter</option>}
                        {filteredMissions.map(mission => (
                          <option key={mission.id} value={mission.id}>
                            {mission.name} · {mission.status}{isManager && mission.pilotName ? ` · ${mission.pilotName}` : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                  </>
                ) : (
                  <div className={styles.missionSelected}>
                    <strong className={styles.missionName}>{selectedMission.name}</strong>
                    <button
                      type="button"
                      className={styles.ghostButton}
                      disabled={busy}
                      onClick={() => setChooseMission(true)}
                    >
                      Change mission
                    </button>
                  </div>
                )}
              </div>

              {selectedMission && (
                <div className={styles.missionMeta}>
                  <span>{selectedMission.status}</span>
                  {isManager && selectedMission.pilotName && <span>Pilot: {selectedMission.pilotName}</span>}
                  <span>{(proposal?.proposedPlan ?? context)?.waypoints.length ?? "—"} waypoints</span>
                  <span>{proposal && proposal.proposedPlan.uavId !== context?.uavId ? "Proposed UAV change" : context?.uavCode ?? "No UAV"}</span>
                </div>
              )}
            </div>

            {context?.id === missionId && (pending || proposalUnavailable || !readiness.ready) && (
              <div className={styles.contextBar}>
                {(pending || proposalUnavailable) && (
                  <div className={styles.contextRadios} role="radiogroup" aria-label="Plan version">
                    <label>
                      <input
                        type="radio"
                        name="assessment-plan"
                        checked={!proposalSelection}
                        disabled={busy}
                        onChange={() => selectProposal("")}
                      />
                      Current saved mission
                    </label>
                    {pending && (
                      <label>
                        <input
                          type="radio"
                          name="assessment-plan"
                          checked={!!proposal}
                          disabled={busy}
                          onChange={() => selectProposal(pending.id)}
                        />
                        Pending proposal · {pending.proposedPlan.name}
                      </label>
                    )}
                  </div>
                )}
                {proposalUnavailable && (
                  <p role="status" className={styles.notice}>This proposal is no longer pending. Select a plan to continue.</p>
                )}
                {!readiness.ready && (
                  <div className={styles.readiness} id="assessment-readiness" role="status">
                    <b>Complete the mission before assessment</b>
                    <ul>{readiness.blockers.map(item => <li key={item}>{item}</li>)}</ul>
                    {canEdit && (
                      <Link className={styles.textLink} href={actionHref}>
                        Edit mission <ArrowUpRight size={14} aria-hidden="true" />
                      </Link>
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </section>

      {Boolean(error) && missions && (
        <section className={styles.error} role="alert">
          <div>
            <b>{isSessionExpired ? "SESSION EXPIRED" : failureKind === "generate" ? "ASSESSMENT UNAVAILABLE" : "EVIDENCE LOAD FAILED"}</b>
            <p>{isSessionExpired ? "Your session has expired. Please sign in again." : error instanceof Error ? error.message : "Request failed."}</p>
            <small>
              {isSessionExpired
                ? "Sign in again to reload assessment evidence."
                : items?.length ? "Previously loaded evidence remains available below." : "Manual review is still available."}
            </small>
          </div>
          {isSessionExpired ? (
            <Link className={styles.primaryButton} href="/login">
              Sign in again
            </Link>
          ) : (
            <button
              type="button"
              className={styles.secondaryButton}
              disabled={busy}
              onClick={() => failureKind === "generate" ? void generate() : setReloadToken(value => value + 1)}
            >
              {failureKind === "generate" ? "RETRY ASSESSMENT" : "RETRY LOAD"}
            </button>
          )}
        </section>
      )}

      {selectedMission && !items && !error && <ModuleLoading label="Loading assessment history" />}

      {selectedMission && context?.id === missionId && !proposalUnavailable && items && (
        <>
          {!activeAssessment ? (
            <section className={styles.emptyStateCard}>
              <p className={styles.eyebrow}>READY FOR ASSESSMENT</p>
              <h2>No assessment recorded for this plan yet</h2>
              <p>
                Run an assessment to evaluate route validation findings, departure battery demand and similar completed flights within 10 km of takeoff.
              </p>
              <ul className={styles.emptyChecklist}>
                <li>Route &amp; weather validation</li>
                <li>Battery demand &amp; reserve</li>
                <li>Similar flights (10 km)</li>
                <li>Historical incident patterns</li>
              </ul>
              {readiness.ready && (
                <button type="button" className={styles.primaryButton} disabled={busy} onClick={() => void generate()}>
                  <RefreshCw size={14} aria-hidden="true" />
                  {busy ? "Assessing..." : "Run assessment"}
                </button>
              )}
            </section>
          ) : (
            <>
              {outdated && (
                <div className={styles.outdatedNotice} role="status">
                  <AlertTriangle size={15} aria-hidden="true" />
                  <span>
                    <strong>Outdated snapshot:</strong>{" "}
                    {activeAssessment.outdatedReason
                      ? /run a new assessment/i.test(activeAssessment.outdatedReason)
                        ? activeAssessment.outdatedReason
                        : `${activeAssessment.outdatedReason} Run a new assessment before using these findings.`
                      : "The assessed plan has changed. Run a new assessment before using these findings."}
                  </span>
                </div>
              )}

              <section className={styles.metricStrip} aria-label="Assessment summary">
                <button type="button" className={styles.metricCell} data-tone={verdictTone} onClick={() => setActiveTab("overview")}>
                  <span className={styles.metricLabel}><i className={styles.metricDot} aria-hidden="true" /> Risk status</span>
                  <strong className={styles.metricValue}>{reviewLabel}</strong>
                  <span className={styles.metricSub}>
                    {currentRisks.length === 0 ? "0 current-plan findings" : `${urgentRisks.length} high · ${lowerRisks.length} other`}
                  </span>
                </button>

                <button type="button" className={styles.metricCell} data-tone={batteryTone} onClick={() => setActiveTab("overview")}>
                  <span className={styles.metricLabel}><i className={styles.metricDot} aria-hidden="true" /> Battery demand</span>
                  <strong className={styles.metricValue}>
                    {battery?.requiredBatteryPercent == null ? "Unavailable" : `${battery.requiredBatteryPercent.toFixed(1)}%`}
                  </strong>
                  <span className={styles.metricSub}>
                    {battery?.requiredBatteryPercent == null
                      ? "Missing speed or endurance"
                      : battery.requiredBatteryPercent > 100
                        ? "Exceeds full pack"
                        : battery.safetyReservePercent != null
                          ? `Includes ${battery.safetyReservePercent}% reserve`
                          : "Planning estimate"}
                  </span>
                </button>

                <button type="button" className={styles.metricCell} data-tone={(result?.missingData.length ?? 0) > 0 ? "warning" : "ok"} onClick={() => setActiveTab("overview")}>
                  <span className={styles.metricLabel}><i className={styles.metricDot} aria-hidden="true" /> Evidence gaps</span>
                  <strong className={styles.metricValue}>{result ? `${result.missingData.length}` : "—"}</strong>
                  <span className={styles.metricSub}>
                    {needsValidationRefresh ? "Validation or weather needed" : (result?.missingData.length ?? 0) === 0 ? "All checked inputs present" : "Missing inputs to review"}
                  </span>
                </button>

                <button type="button" className={styles.metricCell} data-tone={linkedHistoricalIncidentCount > 0 ? "neutral" : "ok"} onClick={() => setActiveTab("similar")}>
                  <span className={styles.metricLabel}><i className={styles.metricDot} aria-hidden="true" /> Similar flights</span>
                  <strong className={styles.metricValue}>{historicalFlights.length}</strong>
                  <span className={styles.metricSub}>
                    {historicalFlights.length === 0 ? "None within 10 km" : `${linkedHistoricalIncidentCount} linked historical incident${linkedHistoricalIncidentCount === 1 ? "" : "s"}`}
                  </span>
                </button>
              </section>

              <div className={styles.tabBar}>
                <div className={styles.tabList} role="tablist" aria-label="Assessment sections">
                  <button type="button" role="tab" className={styles.tabButton} aria-selected={activeTab === "overview"} onClick={() => setActiveTab("overview")}>
                    Overview &amp; Risks
                    <span className={styles.tabCount}>{currentRisks.length + (result?.missingData.length ?? 0)}</span>
                  </button>
                  <button type="button" role="tab" className={styles.tabButton} aria-selected={activeTab === "similar"} onClick={() => setActiveTab("similar")}>
                    Similar Flights
                    <span className={styles.tabCount}>{historicalFlights.length}</span>
                  </button>
                  <button type="button" role="tab" className={styles.tabButton} aria-selected={activeTab === "history"} onClick={() => setActiveTab("history")}>
                    History &amp; Provenance
                    <span className={styles.tabCount}>{planHistory?.length ?? 0}</span>
                  </button>
                </div>
                <span className={styles.capturedStamp}>
                  Captured {formatVietnamDateTime(activeAssessment.completedAt ?? activeAssessment.createdAt)}
                </span>
              </div>

              {activeTab === "overview" && (
                <div className={styles.workspaceGrid}>
                  <div className={styles.mainCol}>
                    <section className={styles.panel}>
                      <header className={styles.panelHeader}>
                        <div>
                          <h2>Current Plan Findings</h2>
                          <p>Risks detected directly from this plan, validation and weather snapshot.</p>
                        </div>
                        <span className={styles.pill} data-severity={urgentRisks.length ? "high" : currentRisks.length ? "moderate" : "ok"}>
                          {currentRisks.length ? `${currentRisks.length} finding${currentRisks.length === 1 ? "" : "s"}` : "No findings"}
                        </span>
                      </header>

                      {primaryDisplayRisks.length > 0 ? (
                        <ol className={styles.riskList}>
                          {primaryDisplayRisks.map((risk, index) => (
                            <li className={styles.riskCard} key={`${risk.title}-${index}`} data-severity={risk.severity.toLowerCase()}>
                              <div className={styles.riskHeader}>
                                <h3>{risk.title}</h3>
                                <span className={styles.pill} data-severity={risk.severity.toLowerCase()}>{risk.severity}</span>
                              </div>
                              <p className={styles.riskEvidence}>{risk.evidence}</p>
                              <p className={styles.nextStep}><strong>Next step:</strong>{risk.precaution}</p>
                              {risk.sourceIncidentIds && risk.sourceIncidentIds.length > 0 && (
                                <div className={styles.links}>
                                  {risk.sourceIncidentIds.map((id, idx) => (
                                    <Link key={id} className={styles.textLink} href={"/portal/incidents/" + encodeURIComponent(id)}>
                                      View incident {idx + 1} <ArrowUpRight size={13} aria-hidden="true" />
                                    </Link>
                                  ))}
                                </div>
                              )}
                            </li>
                          ))}
                        </ol>
                      ) : (
                        <div className={styles.clearBanner}>
                          <ShieldCheck size={20} aria-hidden="true" />
                          <div>
                            <strong>{result ? "No current-plan finding reported" : "Assessment result unavailable"}</strong>
                            <p>
                              {result
                                ? "Absence of findings does not mean zero risk. Check the missing evidence checklist, battery estimate and similar flights before approval."
                                : (activeAssessment.errorCode ?? "Run a new assessment to capture findings.")}
                            </p>
                          </div>
                        </div>
                      )}

                      {secondaryDisplayRisks.length > 0 && (
                        <details className={styles.disclosure}>
                          <summary>Other findings ({secondaryDisplayRisks.length}) <ChevronRight size={15} aria-hidden="true" /></summary>
                          <ol className={styles.riskList} style={{ padding: "12px 0 4px" }}>
                            {secondaryDisplayRisks.map((risk, index) => (
                              <li className={styles.riskCard} key={`${risk.title}-${index}`} data-severity={risk.severity.toLowerCase()}>
                                <div className={styles.riskHeader}>
                                  <h3>{risk.title}</h3>
                                  <span className={styles.pill} data-severity={risk.severity.toLowerCase()}>{risk.severity}</span>
                                </div>
                                <p className={styles.riskEvidence}>{risk.evidence}</p>
                                <p className={styles.nextStep}><strong>Next step:</strong>{risk.precaution}</p>
                              </li>
                            ))}
                          </ol>
                        </details>
                      )}
                    </section>

                    {result && (
                      <section className={styles.panel}>
                        <header className={styles.panelHeader}>
                          <div>
                            <h2>Evidence Checklist</h2>
                            <p>{result.missingData.length ? `${result.missingData.length} missing input${result.missingData.length === 1 ? "" : "s"} at capture.` : "No missing inputs were reported at capture."}</p>
                          </div>
                          {canQuickValidate && (
                            <button
                              type="button"
                              className={styles.secondaryButton}
                              disabled={validating || busy}
                              onClick={() => void runQuickValidation()}
                            >
                              <RefreshCw size={13} aria-hidden="true" />
                              {validating ? "Validating..." : "Run validation"}
                            </button>
                          )}
                        </header>
                        {validationStatus && (
                          <div className={styles.validationBanner} data-refreshed={validationStatus.refreshed} role="status">
                            <span>{validationStatus.text}</span>
                            {validationStatus.refreshed && readiness.ready && !proposalUnavailable && (
                              <button
                                type="button"
                                className={styles.secondaryButton}
                                disabled={busy}
                                onClick={() => void generate()}
                              >
                                <RefreshCw size={13} aria-hidden="true" />
                                {busy ? "Assessing..." : "Run new assessment"}
                              </button>
                            )}
                          </div>
                        )}

                        {result.missingData.length > 0 ? (
                          <ul className={styles.checklist}>
                            {result.missingData.map((value, i) => (
                              <li key={value}>
                                <span className={styles.checkNum}>{i + 1}</span>
                                <span>{value}</span>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className={styles.bodyCopy}>Confirm the report is current and inspect live FC battery evidence before departure.</p>
                        )}

                        {result.precautions.length > 0 && (
                          <details className={styles.disclosure}>
                            <summary>Recommended precautions ({result.precautions.length}) <ChevronRight size={15} aria-hidden="true" /></summary>
                            <ul>{result.precautions.map(value => <li key={value}>{value}</li>)}</ul>
                          </details>
                        )}
                      </section>
                    )}
                  </div>

                  <aside className={styles.sideCol} aria-label="Battery and operating limits">
                    {result && (
                      <section className={styles.panel}>
                        <header className={styles.panelHeader}>
                          <div>
                            <h2>Battery &amp; Energy</h2>
                            <p>Estimated departure charge</p>
                          </div>
                          <BatteryMedium size={19} aria-hidden="true" />
                        </header>

                        <div className={styles.batteryHero}>
                          <div className={styles.batteryHeroTop}>
                            <strong data-danger={batteryOverLimit}>
                              {battery?.requiredBatteryPercent == null ? "—" : battery.requiredBatteryPercent.toFixed(1)}
                              {battery?.requiredBatteryPercent != null && <small>%</small>}
                            </strong>
                            <span>
                              {battery?.safetyReservePercent == null ? "Reserve not reported" : `Includes ${battery.safetyReservePercent}% reserve`}
                            </span>
                          </div>
                          <div className={styles.demandTrack} aria-hidden="true">
                            <span className={styles.demandFill} data-danger={batteryOverLimit} style={{ width: `${demandWidth}%` }} />
                          </div>
                        </div>

                        <dl className={styles.miniStats}>
                          <div><dt>Route distance</dt><dd>{metric(battery?.routeDistanceMeters, "m")}</dd></div>
                          <div><dt>Est. flight time</dt><dd>{metric(battery?.estimatedFlightMinutes, "min")}</dd></div>
                          <div><dt>Required charge</dt><dd>{metric(battery?.estimatedRequiredChargeMah, "mAh")}</dd></div>
                          <div><dt>Configured pack</dt><dd>{metric(battery?.configuredCapacityMah, "mAh")}</dd></div>
                        </dl>

                        {battery && (
                          <details className={styles.disclosure}>
                            <summary>Calculation breakdown <ChevronRight size={15} aria-hidden="true" /></summary>
                            <dl className={styles.factList}>
                              <div><dt>Base route</dt><dd>{metric(battery.baseBatteryPercent, "%")}</dd></div>
                              <div><dt>Weather adjustment</dt><dd>{metric(battery.weatherAdjustmentPercent, "%")}</dd></div>
                              <div><dt>Safety reserve</dt><dd>{metric(battery.safetyReservePercent, "%")}</dd></div>
                              <div><dt>Capacity source</dt><dd>{battery.capacitySource}</dd></div>
                              <div><dt>FC charge at capture</dt><dd>{metric(battery.currentBatteryPercent, "%")}</dd></div>
                            </dl>
                            {battery.reasons && battery.reasons.length > 0 && (
                              <ul>{battery.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
                            )}
                            {battery.warnings.length > 0 && (
                              <ul>{battery.warnings.map(value => <li key={value}>{value}</li>)}</ul>
                            )}
                          </details>
                        )}

                        {!proposalSelection && activeAssessment?.contextType !== "PendingProposal" && !isTerminalMission && (
                          <div className={styles.liveToggleBox}>
                            <button
                              type="button"
                              className={styles.secondaryButton}
                              aria-expanded={energyLiveOpen}
                              onClick={() => setEnergyLiveOpen(value => !value)}
                            >
                              <BatteryMedium size={15} aria-hidden="true" />
                              {energyLiveOpen ? "Hide live FC battery check" : "Check live FC battery"}
                            </button>
                            {energyLiveOpen && (
                              <LiveBattery key={missionId} missionId={missionId} uavId={context.uavId} assessment={activeAssessment} />
                            )}
                          </div>
                        )}
                      </section>
                    )}

                    {result && (result.automaticFlightLimits || recoveryPolicy) && (
                      <details className={styles.collapsiblePanel}>
                        <summary>
                          <Route size={15} aria-hidden="true" />
                          Automatic limits &amp; failsafe
                          <ChevronRight size={15} aria-hidden="true" />
                        </summary>
                        {result.automaticFlightLimits && <p>{formatAutomaticLimits(result.automaticFlightLimits)}</p>}
                        <dl className={styles.factList}>
                          <div><dt>Cruise / max speed</dt><dd>{metric(result.cruiseSpeedMetersPerSecond, "m/s")} / {metric(result.maxSpeedMetersPerSecond, "m/s")}</dd></div>
                          {recoveryPolicy && (
                            <>
                              <div><dt>Low / critical battery</dt><dd>{recoveryPolicy.lowBatteryPercent}% / {recoveryPolicy.criticalBatteryPercent}%</dd></div>
                              <div><dt>Landing reserve</dt><dd>{recoveryPolicy.landingReservePercent}%</dd></div>
                              <div><dt>Speed / altitude tolerance</dt><dd>±{recoveryPolicy.horizontalSpeedToleranceMetersPerSecond.toFixed(1)} m/s · ±{recoveryPolicy.altitudeToleranceMeters} m</dd></div>
                              <div><dt>Breach dwell</dt><dd>{recoveryPolicy.breachDwellSeconds} s</dd></div>
                            </>
                          )}
                        </dl>
                      </details>
                    )}
                  </aside>
                </div>
              )}

              {activeTab === "similar" && result && (
                <section className={styles.panel}>
                  <header className={styles.panelHeader}>
                    <div>
                      <p className={styles.eyebrow}>RECORDED HISTORICAL EVIDENCE</p>
                      <h2>{isManager ? "Flight evidence for review" : "Similar past flights"}</h2>
                      <p>Completed flights within 10 km of takeoff. Historical incidents are context, not detections on this mission.</p>
                    </div>
                    <span className={styles.pill}>{historicalFlights.length} matches</span>
                  </header>

                  {historicalFlights.length === 0 ? (
                    <div className={styles.empty}>
                      <Database size={24} aria-hidden="true" />
                      <h3>No historical evidence</h3>
                      <p>No authorized matching flight was returned. This does not mean zero risk; continue manual review.</p>
                    </div>
                  ) : (
                    <div className={styles.flightList}>
                      {historicalFlights.map((flight, flightIndex) => {
                        const flightKey = `${activeAssessment?.id ?? ""}:${flight.missionId}`;
                        const isFlightOpen = expandedFlights[flightKey] ?? (flightIndex === 0);
                        const typeTotals = new Map<string, number>();
                        for (const id of flight.incidentIds) {
                          const typeLabel = incidentTypeById.get(id);
                          if (typeLabel) typeTotals.set(typeLabel, (typeTotals.get(typeLabel) ?? 0) + 1);
                        }
                        const distinctTypes = Array.from(typeTotals.keys());
                        const typeSeen = new Map<string, number>();
                        const linkedIncidents = flight.incidentIds.map((incidentId, index) => {
                          const typeLabel = incidentTypeById.get(incidentId);
                          if (!typeLabel) {
                            return { id: incidentId, label: `Incident ${String(index + 1).padStart(2, "0")}` };
                          }
                          const nextCount = (typeSeen.get(typeLabel) ?? 0) + 1;
                          typeSeen.set(typeLabel, nextCount);
                          const total = typeTotals.get(typeLabel) ?? 1;
                          return {
                            id: incidentId,
                            label: total > 1 ? `${typeLabel} #${nextCount}` : typeLabel,
                          };
                        });
                        return (
                          <details
                            className={styles.flight}
                            key={flight.missionId}
                            open={flightIndex === 0}
                            onToggle={event => {
                              const open = event.currentTarget.open;
                              setExpandedFlights(current => current[flightKey] === open ? current : { ...current, [flightKey]: open });
                            }}
                          >
                            <summary>
                              <span className={styles.flightIcon}><Route size={16} aria-hidden="true" /></span>
                              <span className={styles.flightName}>
                                {flight.missionName}
                                <small>
                                  {flight.incidentIds.length} linked incident{flight.incidentIds.length === 1 ? "" : "s"}
                                  {distinctTypes.length > 0 ? ` · ${distinctTypes.join(", ")}` : ""}
                                </small>
                              </span>
                              <span className={styles.matchPill}>{(flight.similarityScore * 100).toFixed(1)}%</span>
                              <ChevronRight size={16} aria-hidden="true" />
                            </summary>
                            <div className={styles.flightDetail}>
                              {isFlightOpen && (
                                <ComparisonMap
                                  planned={flight.plannedRoute ?? []}
                                  recorded={flight.recordedRoute ?? []}
                                  plannedLabel={assessedPlanName}
                                  recordedLabel={flight.missionName}
                                  plannedMeta={`${flight.plannedRoute?.length ? `${flight.plannedRoute.length} planned waypoints` : "Route not captured"} · ${assessedUavLabel}`}
                                  recordedMeta={`${flight.recordedRoute?.length ? `${flight.recordedRoute.length} GPS samples` : "Route not captured"} · ${flight.incidentIds.length} incident${flight.incidentIds.length === 1 ? "" : "s"}`}
                                />
                              )}
                              <table className={styles.comparisonTable}>
                                <thead>
                                  <tr>
                                    <th>Criterion</th>
                                    <th>Selected mission<small>{assessedPlanName}</small></th>
                                    <th>Compared flight<small>{flight.missionName}</small></th>
                                    <th>Similarity</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  <tr>
                                    <th>Ordered flight path</th>
                                    <td>{flight.plannedRoute?.length ? `${flight.plannedRoute.length} waypoints` : "Unavailable"}</td>
                                    <td>{flight.recordedRoute?.length ? `${flight.recordedRoute.length} GPS samples` : "Unavailable"}</td>
                                    <td>{formatScore(flight.componentScores?.route)}</td>
                                  </tr>
                                  {comparedFeatureKeys.map(key => (
                                    <tr key={key}>
                                      <th>{featureLabels[key].label}</th>
                                      <td>{featureValue(key, result.retrieval?.targetFeatures?.[key])}</td>
                                      <td>{featureValue(key, flight.features[key])}</td>
                                      <td>{formatScore(flight.componentScores?.[key])}</td>
                                    </tr>
                                  ))}
                                  <tr>
                                    <th>Same UAV</th>
                                    <td>{assessedUavLabel}</td>
                                    <td>{flight.componentScores?.uav === 1 ? `${assessedUavLabel} (same)` : flight.componentScores?.uav === 0 ? "Different UAV" : "Unavailable"}</td>
                                    <td>{formatScore(flight.componentScores?.uav)}</td>
                                  </tr>
                                </tbody>
                              </table>
                              {Boolean(flight.usedFeatures?.length) && (
                                <p className={styles.provenanceHint}>
                                  Matched on {flight.usedFeatures!.length} captured dimensions (route path, flight features{flight.componentScores?.uav != null ? ", and aircraft match" : ""}).
                                </p>
                              )}
                              <div className={styles.links}>
                                <Link className={styles.textLink} href={`/portal/flight-history/${encodeURIComponent(flight.missionId)}`}>
                                  View flight evidence <ArrowUpRight size={14} aria-hidden="true" />
                                </Link>
                                {(expandedIncidentLists[flightKey] ? linkedIncidents : linkedIncidents.slice(0, MAX_VISIBLE_INCIDENTS)).map(incident => (
                                  <Link
                                    className={styles.incidentLink}
                                    key={incident.id}
                                    aria-label={`Open linked incident: ${incident.label}`}
                                    href={`/portal/incidents/${encodeURIComponent(incident.id)}`}
                                  >
                                    {incident.label} <ArrowUpRight size={13} aria-hidden="true" />
                                  </Link>
                                ))}
                                {linkedIncidents.length > MAX_VISIBLE_INCIDENTS && (
                                  <button
                                    type="button"
                                    className={styles.incidentToggle}
                                    aria-expanded={Boolean(expandedIncidentLists[flightKey])}
                                    onClick={() => setExpandedIncidentLists(current => ({ ...current, [flightKey]: !current[flightKey] }))}
                                  >
                                    {expandedIncidentLists[flightKey] ? "Show fewer" : `Show all (${linkedIncidents.length})`}
                                  </button>
                                )}
                              </div>
                            </div>
                          </details>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}

              {activeTab === "history" && (
                <div className={styles.historyGrid}>
                  <section className={styles.panel}>
                    <header className={styles.panelHeader}>
                      <div>
                        <h2>Assessment History</h2>
                        <p>{planHistory?.length ?? 0} saved run{(planHistory?.length ?? 0) === 1 ? "" : "s"} for this plan.</p>
                      </div>
                      {previousAssessment && (
                        <button
                          type="button"
                          className={styles.secondaryButton}
                          aria-pressed={comparePrevious}
                          onClick={() => setComparePrevious(value => !value)}
                        >
                          <GitCompare size={14} aria-hidden="true" />
                          {comparePrevious ? "Hide comparison" : "Compare with previous run"}
                        </button>
                      )}
                    </header>

                    {diffSummary && previousAssessment && (
                      <div className={styles.diffBox}>
                        <strong>Changes since {formatVietnamDateTime(previousAssessment.completedAt ?? previousAssessment.createdAt)}</strong>
                        <div>
                          Findings: <span className={styles.diffAdded}>+{diffSummary.added.length} new</span> ·{" "}
                          <span className={styles.diffResolved}>-{diffSummary.resolved.length} resolved</span>
                        </div>
                        <div>
                          Battery:{" "}
                          {diffSummary.batteryDelta == null
                            ? "Unavailable"
                            : `${diffSummary.batteryDelta >= 0 ? "+" : ""}${diffSummary.batteryDelta.toFixed(1)}%`}
                          {" · "}Gaps: {diffSummary.gapDelta >= 0 ? `+${diffSummary.gapDelta}` : diffSummary.gapDelta}
                          {" · "}Similar flights: {diffSummary.matchDelta >= 0 ? `+${diffSummary.matchDelta}` : diffSummary.matchDelta}
                        </div>
                        {diffSummary.added.length > 0 && (
                          <ul>{diffSummary.added.map((r, i) => <li key={`a-${i}`}>Added: {r.title}</li>)}</ul>
                        )}
                        {diffSummary.resolved.length > 0 && (
                          <ul>{diffSummary.resolved.map((r, i) => <li key={`r-${i}`}>Resolved: {r.title}</li>)}</ul>
                        )}
                      </div>
                    )}

                    <div className={styles.historyList}>
                      {planHistory?.map(item => (
                        <button
                          key={item.id}
                          type="button"
                          className={item.id === activeAssessment?.id ? styles.selectedRun : ""}
                          aria-pressed={item.id === activeAssessment?.id}
                          onClick={() => setActiveAssessmentId(item.id)}
                        >
                          <div>
                            <time>{formatVietnamDateTime(item.completedAt ?? item.createdAt)}</time>
                            <small>{item.id === planHistory[0]?.id ? "Latest snapshot" : "Earlier snapshot"}</small>
                          </div>
                          <span className={styles.pill} data-severity={item.isOutdated ? "moderate" : "ok"}>
                            {item.isOutdated ? "Outdated" : item.status}
                          </span>
                        </button>
                      ))}
                    </div>
                  </section>

                  <section className={styles.panel}>
                    <header className={styles.panelHeader}>
                      <div>
                        <h2>Provenance &amp; Methodology</h2>
                        <p>Immutable capture metadata for this snapshot.</p>
                      </div>
                      <History size={18} aria-hidden="true" />
                    </header>
                    <dl className={styles.factList}>
                      <div><dt>Assessed context</dt><dd>{activeAssessment.contextType === "PendingProposal" ? "Pending proposal" : "Saved mission"}</dd></div>
                      {activeAssessment.updateRequestId && <div><dt>Proposal reference</dt><dd>{activeAssessment.updateRequestId}</dd></div>}
                      <div><dt>Provider</dt><dd>{readableIdentifier(activeAssessment.provider)}</dd></div>
                      <div><dt>Method</dt><dd>{readableIdentifier(activeAssessment.model)}</dd></div>
                      <div><dt>Captured at</dt><dd>{formatVietnamDateTime(activeAssessment.completedAt ?? activeAssessment.createdAt)}</dd></div>
                    </dl>
                    <p className={styles.bodyCopy}>{result?.summary ?? activeAssessment.errorCode ?? "The selected assessment has no result payload."}</p>
                    <p className={styles.cardNote}>{result?.disclaimer ?? "AI assessment is advisory and cannot approve a mission."}</p>
                  </section>
                </div>
              )}
            </>
          )}

          <footer className={styles.pageFooter}>
            <ShieldAlert size={14} aria-hidden="true" />
            <span>Assessment reports capture the selected plan and its evidence. Operational approval remains a separate step.</span>
          </footer>
        </>
      )}
    </div>
  );
}
