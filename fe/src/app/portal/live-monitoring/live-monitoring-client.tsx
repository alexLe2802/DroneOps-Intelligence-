"use client";

import Link from "next/link";
import { api, ApiError } from "@/lib/auth/client";
import { formatVietnamDateTime, formatVietnamTime } from "@/lib/portal/vietnam-time";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getAssignedUav, getManagedUav, getLatestMissionTelemetry, getLiveMissions, getMission, getMissionIncidents, liveMissionStreamUrl } from "@/lib/portal/client";
import type { AssignedUav, IncidentItem, LiveMission, MissionDetail, MissionTelemetry } from "@/lib/portal/types";
import { hasTelemetryPosition } from "@/lib/portal/telemetry-position";
import { armingDisplay } from "@/lib/portal/arming-state";
import DetectionNotice from "./detection-notice";
import LiveMap from "./live-map";
import FlightPreparationPanel from "./flight-preparation-panel";
import MissionPlannerTools from "../missions/mission-planner-tools";
import styles from "./live-monitoring.module.css";

type StreamState = "connecting" | "live" | "reconnecting" | "closed";
type DroneConnectionSummary = {
  id: string;
  uavId: string;
  missionId: string | null;
  state: string;
  pairedAt: string | null;
  revokedAt: string | null;
};
type ExecutionMeta = {
  automatic?: boolean;
  droneConnected?: boolean;
  manualStarted?: boolean;
  canManualStart?: boolean;
  canEndMission?: boolean;
  stage?: string;
  message?: string;
  armed: boolean | null;
  landedState?: number | null;
  navigationReady?: boolean | null;
  preArmReady?: boolean | null;
  homeLatitudeDegrees?: number | null;
  homeLongitudeDegrees?: number | null;
  homeAltitudeMslMeters?: number | null;
  actualStartedAt?: string | null;
};

const valueOr = (value: number | null | undefined, suffix = "", digits = 1) => Number.isFinite(value) ? `${Number(value).toFixed(digits)}${suffix}` : "Unavailable";
const shortDate = (value: string | null | undefined) => value ? formatVietnamDateTime(value) : "No packet received";
const statusKey = (value: string | null | undefined) => (value || "offline").toLowerCase().replaceAll(" ", "");
const compassLabel = (deg: number | null | undefined) => {
  if (deg == null || !Number.isFinite(deg)) return "Unavailable";
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return `${Math.round(deg)}° ${dirs[Math.round(((deg % 360) + 360) % 360 / 45) % 8]}`;
};
const landedStateLabel = (code: number | null | undefined) =>
  code === 1 ? "On Ground" : code === 2 ? "In Air" : code === 3 ? "Takeoff" : code === 4 ? "Landing" : "Unavailable";
const distanceMeters = (lat1: number, lon1: number, lat2: number, lon2: number) => {
  const toRad = (v: number) => (v * Math.PI) / 180;
  const a = Math.sin(toRad(lat2 - lat1) / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lon2 - lon1) / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, a))));
};
const formatElapsed = (ms: number) => {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s` : `${m}m ${String(s).padStart(2, "0")}s`;
};

function telemetryFromMission(mission: LiveMission): MissionTelemetry {
  return {
    missionId: mission.missionId, missionStatus: mission.missionStatus, uavId: mission.uavId, uavCode: mission.uavCode, uavName: mission.uavName, sourceId: null,
    latitude: mission.latitude, longitude: mission.longitude, altitudeMeters: mission.altitudeMeters, altitudeReference: "Relative",
    groundSpeedMetersPerSecond: mission.groundSpeedMetersPerSecond, batteryPercent: mission.batteryPercent, flightMode: mission.flightMode,
    armed: mission.armed, missionSequence: mission.missionSequence, sourceTimestamp: mission.lastSeen, receivedAt: mission.lastSeen,
    connectivityStatus: mission.connectivityStatus, dataAgeSeconds: mission.dataAgeSeconds, isStale: statusKey(mission.connectivityStatus) !== "online",
    isValid: mission.latitude !== null && mission.longitude !== null, snapshotKind: mission.lastSeen ? "Latest" : "Missing",
    waypointTotal: mission.waypointTotal, progressPercent: mission.progressPercent,
  };
}

export default function LiveMonitoringClient({ initialMissionId = "", canPrepare = false }: { initialMissionId?: string; canPrepare?: boolean }) {
  const router = useRouter();
  const [missions, setMissions] = useState<LiveMission[] | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [mission, setMission] = useState<MissionDetail | null>(null);
  const [aircraft, setAircraft] = useState<AssignedUav | null>(null);
  const [telemetry, setTelemetry] = useState<MissionTelemetry | null>(null);
  const [connections, setConnections] = useState<DroneConnectionSummary[]>([]);
  const [execMeta, setExecMeta] = useState<ExecutionMeta | null>(null);
  const [connectingMission, setConnectingMission] = useState(false);
  const [manualBusy, setManualBusy] = useState(false);
  const [manualNotice, setManualNotice] = useState("");
  const [manualError, setManualError] = useState("");
  const browserReceiptTimes = useRef(new Map<string, string>());
  const [incidents, setIncidents] = useState<IncidentItem[]>([]);
  const [loadingMission, setLoadingMission] = useState(false);
  const [error, setError] = useState("");
  const [streamState, setStreamState] = useState<StreamState>("closed");
  const [recenterToken, setRecenterToken] = useState(0);
  const [clock, setClock] = useState(() => Date.now());

  const loadMissions = useCallback(async () => {
    setError("");
    try {
      const result = await getLiveMissions();
      setMissions(result);
      setSelectedId(current => result.some(item => item.missionId === current) ? current : result[0]?.missionId ?? "");
    } catch (reason) {
      setMissions([]);
      setError(reason instanceof Error ? reason.message : "Unable to load live missions.");
    }
  }, []);

  useEffect(() => {
    let active = true;
    void getLiveMissions().then(result => {
      if (!active) return;
      setMissions(result);
      setSelectedId(result.find(item => item.missionId === initialMissionId)?.missionId ?? result[0]?.missionId ?? "");
    }).catch(reason => {
      if (!active) return;
      setMissions([]);
      setError(reason instanceof Error ? reason.message : "Unable to load live missions.");
    });
    return () => { active = false; };
  }, [initialMissionId]);
  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const loadConnections = useCallback(async () => {
    if (!canPrepare) return [];
    try {
      const list = await api<DroneConnectionSummary[]>("/drone-connections");
      setConnections(list);
      return list;
    } catch {
      return [];
    }
  }, [canPrepare]);

  useEffect(() => {
    if (!canPrepare) return;
    let active = true;
    const refresh = () => {
      void api<DroneConnectionSummary[]>("/drone-connections")
        .then(list => { if (active) setConnections(list); })
        .catch(() => {});
    };
    refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => { active = false; window.clearInterval(timer); };
  }, [canPrepare]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setExecMeta(null);
      setManualNotice("");
      setManualError("");
    }, 0);
    return () => window.clearTimeout(timer);
  }, [selectedId]);

  useEffect(() => {
    if (!canPrepare || !selectedId || !mission || mission.id !== selectedId || mission.automaticFlightRequested) return;
    let active = true;
    async function pollManualExecution() {
      try {
        const result = await api<ExecutionMeta>(`/missions/${selectedId}/automation/execution`, { method: "POST" });
        if (active) setExecMeta(result);
      } catch {
        // Ignore if mission is not eligible yet.
      }
    }
    void pollManualExecution();
    const timer = window.setInterval(() => void pollManualExecution(), 4000);
    return () => { active = false; window.clearInterval(timer); };
  }, [canPrepare, selectedId, mission]);

  const selected = useMemo(() => missions?.find(item => item.missionId === selectedId) ?? null, [missions, selectedId]);
  useEffect(() => {
    if (!selected?.uavId) return;
    let active = true;
    const request = canPrepare ? getAssignedUav(selected.uavId) : getManagedUav(selected.uavId);
    void request.then(value => { if (active) setAircraft(value); }).catch(() => { if (active) setAircraft(null); });
    return () => { active = false; };
  }, [selected?.uavId, canPrepare]);

  const loadSelected = useCallback(async () => {
    if (!selectedId || !selected) return;
    setLoadingMission(true);
    setError("");
    setMission(null);
    setTelemetry(telemetryFromMission(selected));
    const [missionResult, telemetryResult, incidentResult] = await Promise.allSettled([
      getMission(selectedId),
      getLatestMissionTelemetry(selectedId),
      getMissionIncidents(selectedId),
    ]);
    if (missionResult.status === "fulfilled") setMission(missionResult.value);
    if (telemetryResult.status === "fulfilled") setTelemetry(telemetryResult.value);
    if (incidentResult.status === "fulfilled") setIncidents(incidentResult.value.items);
    else setIncidents([]);
    const failures = [missionResult, telemetryResult].filter(result => result.status === "rejected");
    if (failures.length === 2) setError("Mission route and telemetry snapshot are currently unavailable. Live stream reconnection will continue.");
    setLoadingMission(false);
  }, [selected, selectedId]);

  useEffect(() => {
    if (!selectedId || !selected) return;
    let active = true;
    void Promise.allSettled([
      getMission(selectedId),
      getLatestMissionTelemetry(selectedId),
      getMissionIncidents(selectedId),
    ]).then(([missionResult, telemetryResult, incidentResult]) => {
      if (!active) return;
      setTelemetry(telemetryResult.status === "fulfilled" ? telemetryResult.value : telemetryFromMission(selected));
      setMission(missionResult.status === "fulfilled" ? missionResult.value : null);
      setIncidents(incidentResult.status === "fulfilled" ? incidentResult.value.items : []);
      if (missionResult.status === "rejected" && telemetryResult.status === "rejected") {
        setError("Mission route and telemetry snapshot are currently unavailable. Live stream reconnection will continue.");
      }
    });
    return () => { active = false; };
  }, [selected, selectedId]);

  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    const source = new EventSource(liveMissionStreamUrl(selectedId));
    queueMicrotask(() => { if (active) setStreamState("connecting"); });
    source.onopen = () => { if (active) setStreamState("live"); };
    source.onerror = () => {
      if (!active) return;
      setStreamState("reconnecting");
      void getLatestMissionTelemetry(selectedId).then(snapshot => { if (active) setTelemetry(snapshot); }).catch(reason => {
        if (!active) return;
        if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) {
          source.close(); setStreamState("closed");
          setError(reason.status === 401 ? "Session expired. Sign in again to resume monitoring." : "This mission is unavailable or access has changed.");
        }
      });
    };
    const updateTelemetry = (event: MessageEvent<string>) => {
      try {
        const next = JSON.parse(event.data) as MissionTelemetry;
        if (!active || next.missionId !== selectedId) return;
        if (next.sourceTimestamp) browserReceiptTimes.current.set(next.sourceTimestamp, new Date().toISOString());
        setTelemetry(next); setStreamState("live");
        if (next.missionStatus) {
          const liveStatus = next.missionStatus;
          setMission(current => current && current.id === next.missionId && current.status !== liveStatus ? { ...current, status: liveStatus as MissionDetail["status"] } : current);
          setMissions(current => current?.some(item => item.missionId === next.missionId && item.missionStatus !== liveStatus)
            ? current.map(item => item.missionId === next.missionId ? { ...item, missionStatus: liveStatus } : item)
            : current);
        }
      }
      catch { setError("A telemetry packet could not be decoded."); }
    };
    const updateIncident = (event: MessageEvent<string>) => {
      try {
        const item = JSON.parse(event.data) as IncidentItem;
        if (!active || item.missionId !== selectedId) return;
        setIncidents(current => [item, ...current.filter(existing => existing.id !== item.id)].slice(0, 8));
      } catch { setError("An incident event could not be decoded."); }
    };
    source.addEventListener("telemetryUpdated", updateTelemetry as EventListener);
    source.addEventListener("incidentRaised", updateIncident as EventListener);
    source.addEventListener("incidentUpdated", updateIncident as EventListener);
    return () => { active = false; source.close(); };
  }, [selectedId]);

  const packetAge = useMemo(() => {
    if (!telemetry) return null;
    const timestamp = telemetry.sourceTimestamp ?? telemetry.receivedAt;
    const sourceTime = timestamp ? new Date(timestamp).getTime() : null;
    if (sourceTime && Number.isFinite(sourceTime)) return Math.max(0, (clock - sourceTime) / 1000);
    return telemetry.dataAgeSeconds;
  }, [clock, telemetry]);
  const staleAfter = telemetry?.staleAfterSeconds ?? 10;
  const offlineAfter = telemetry?.offlineAfterSeconds ?? 30;
  const connection = packetAge == null ? "offline" : packetAge > offlineAfter ? "offline" : packetAge > staleAfter ? "stale" : streamState === "live" ? "online" : "unknown";
  const isStandaloneSnapshot = Boolean(telemetry?.snapshotKind?.startsWith("Assigned UAV"));
  const boundConnectionActive = Boolean(mission?.id === selectedId && mission.uavId && connections.some(
    c => c.uavId === mission.uavId && c.missionId === selectedId && !c.revokedAt && ["ReceivingTelemetry", "GatewayConnected"].includes(c.state),
  ));
  const missionBoundOnline = Boolean(
    mission?.id === selectedId && mission.uavId && (
      boundConnectionActive
      || (connection === "online" && telemetry?.missionId === selectedId && telemetry.uavId === mission.uavId && !isStandaloneSnapshot)
    ),
  );
  const batteryTelemetry = telemetry?.missionId === selectedId ? telemetry : null;
  const packCapacityMah = aircraft?.id === selected?.uavId ? aircraft?.batteryCapacityMah : null;
  const consumedMah = batteryTelemetry?.uavId === selected?.uavId ? batteryTelemetry?.batteryConsumedMah : null;
  const remainingChargeMah = packCapacityMah != null && Number.isFinite(packCapacityMah) && packCapacityMah > 0
    && consumedMah != null && Number.isFinite(consumedMah) && consumedMah >= 0
    ? Math.max(0, packCapacityMah - consumedMah) : null;
  const arming = armingDisplay(telemetry, selectedId, streamState === "live",
    telemetry?.sourceTimestamp || telemetry?.receivedAt ? packetAge : null);
  const missionEnded = mission?.id === selectedId && (Boolean(mission.endTime && new Date(mission.endTime).getTime() <= clock)
    || ["completed", "cancelled", "aborted", "failed"].includes(statusKey(mission.status)));
  const currentStatusKey = statusKey(telemetry?.missionStatus ?? mission?.status ?? selected?.missionStatus);
  const canConnectDroneToMission = Boolean(
    canPrepare && mission?.id === selectedId && mission.uavId && !missionEnded && !missionBoundOnline
    && ["approved", "inprogress"].includes(currentStatusKey),
  );

  async function handleConnectDroneWithMission() {
    if (!mission?.uavId || !selectedId || connectingMission) return;
    setConnectingMission(true);
    setError("");
    try {
      const latestConnections = await loadConnections();
      const isPairedNow = latestConnections.some(
        c => c.uavId === mission.uavId && !c.revokedAt && Boolean(c.pairedAt) && ["ReceivingTelemetry", "GatewayConnected"].includes(c.state),
      );
      if (!isPairedNow) {
        router.push("/portal/drone-connection");
        return;
      }
      await api("/drone-connections", {
        method: "POST",
        body: JSON.stringify({ uavId: mission.uavId, missionId: selectedId }),
      });
      await loadConnections();
      window.dispatchEvent(new Event("droneops:automation-refresh"));
      window.setTimeout(() => {
        void loadConnections();
        void loadSelected();
      }, 2500);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to connect drone with this mission.");
    } finally {
      setConnectingMission(false);
    }
  }

  async function handleManualStart() {
    if (!selectedId || manualBusy) return;
    setManualBusy(true);
    setManualError("");
    setManualNotice("");
    try {
      await api(`/missions/${selectedId}/automation/manual-start`, { method: "POST" });
      setManualNotice("Manual mission started. Fly safely and disarm on the ground when finished.");
      await Promise.allSettled([loadMissions(), loadSelected()]);
    } catch (reason) {
      setManualError(reason instanceof Error ? reason.message : "Unable to start manual mission.");
    } finally {
      setManualBusy(false);
    }
  }

  async function handleManualEnd() {
    if (!selectedId || manualBusy) return;
    const armedNow = execMeta?.armed === true || (connection === "online" && telemetry?.armed === true);
    if (armedNow) {
      setManualError("Drone is currently ARMED (may still be in flight). Please land and disarm the drone first, then click End Mission again.");
      return;
    }
    setManualBusy(true);
    setManualError("");
    setManualNotice("");
    try {
      await api(`/missions/${selectedId}/automation/end`, { method: "POST", body: JSON.stringify({ operationId: crypto.randomUUID() }) });
      setManualNotice("Manual mission completed and recorded.");
      await Promise.allSettled([loadMissions(), loadSelected()]);
    } catch (reason) {
      setManualError(reason instanceof Error ? reason.message : "Unable to end manual mission.");
    } finally {
      setManualBusy(false);
    }
  }

  const actualStartedAt = telemetry?.executionStartedAt ?? execMeta?.actualStartedAt ?? null;
  const elapsedFlightLabel = useMemo(() => {
    if (!actualStartedAt || currentStatusKey !== "inprogress") return "Unavailable";
    const startedMs = Date.parse(actualStartedAt);
    return Number.isFinite(startedMs) ? formatElapsed(clock - startedMs) : "Unavailable";
  }, [actualStartedAt, currentStatusKey, clock]);
  const distanceToHomeLabel = useMemo(() => {
    if (!hasTelemetryPosition(telemetry) || execMeta?.homeLatitudeDegrees == null || execMeta?.homeLongitudeDegrees == null) return "Unavailable";
    return `${distanceMeters(telemetry.latitude, telemetry.longitude, execMeta.homeLatitudeDegrees, execMeta.homeLongitudeDegrees).toFixed(1)} m`;
  }, [telemetry, execMeta]);
  const cellVoltagesLabel = useMemo(() => {
    const cells = batteryTelemetry?.batteryCellVoltagesVolts;
    if (!cells || cells.length === 0) return "Unavailable";
    return cells.map(v => `${Number(v).toFixed(2)}V`).join(" / ");
  }, [batteryTelemetry]);
  const sequence = telemetry?.missionSequence ?? selected?.missionSequence ?? null;
  const waypointTotal = Math.max(0, telemetry?.waypointTotal ?? selected?.waypointTotal ?? mission?.waypoints.length ?? 0);
  const progress = telemetry ? telemetry.progressPercent : selected?.progressPercent;
  const progressLabel = progress == null ? "Unavailable" : `${Math.min(100, Math.max(0, progress)).toFixed(1)}%`;
  const activeIncidents = incidents.filter(item => statusKey(item.status) !== "resolved");
  const latestIncident = activeIncidents[0];

  // QA performance hook: requestAnimationFrame runs after React commits the
  // telemetry state, so browser automation can distinguish SSE receipt from a
  // frame that was actually ready to paint. No telemetry is sent anywhere;
  // consumers must explicitly listen for this local browser event.
  useEffect(() => {
    if (!telemetry?.missionId || !telemetry.sourceTimestamp) return;
    const sourceTimestamp = telemetry.sourceTimestamp;
    const frame = window.requestAnimationFrame(timestamp => {
      window.dispatchEvent(new CustomEvent("droneops:telemetry-rendered", { detail: {
        missionId: telemetry.missionId,
        sourceTimestamp,
        browserReceivedAt: browserReceiptTimes.current.get(sourceTimestamp) ?? null,
        renderedAt: new Date().toISOString(),
        frameTimestamp: timestamp,
      }}));
    });
    return () => window.cancelAnimationFrame(frame);
  }, [telemetry]);

  if (missions === null) return <section className={styles.state}><div className={styles.spinner} /><p>ESTABLISHING LIVE OPERATIONS LINK</p></section>;

  return <div className={styles.monitor}>
    {canConnectDroneToMission && (
      <section className={styles.missionConnectWidget} aria-label="Connect drone with mission">
        <div>
          <span className={styles.eyebrow}>MISSION DRONE LINK</span>
          <h2>Connect Drone with Mission</h2>
          <p>Attach the connected UAV ({mission?.uavCode ?? selected?.uavCode ?? "Assigned UAV"}) to this mission to enable live mission tracking and flight controls. If the drone is not paired yet, you will be redirected to Connect Drone.</p>
        </div>
        <button type="button" className="module-primary" disabled={connectingMission} onClick={() => void handleConnectDroneWithMission()}>
          {connectingMission ? "CONNECTING DRONE…" : "CONNECT DRONE WITH MISSION"}
        </button>
      </section>
    )}
    {canPrepare && mission?.id === selectedId && mission.uavId && mission.automaticFlightRequested
      && (missionBoundOnline || currentStatusKey === "inprogress")
      && ["approved", "inprogress"].includes(currentStatusKey) && (
      <FlightPreparationPanel key={selectedId} missionId={selectedId} onExecutionUpdate={setExecMeta} />
    )}
    {canPrepare && mission?.id === selectedId && mission.uavId && !mission.automaticFlightRequested
      && (missionBoundOnline || currentStatusKey === "inprogress")
      && ["approved", "inprogress"].includes(currentStatusKey) && (
      <section className={styles.manualControlWidget} aria-label="Manual flight controls">
        <div className={styles.manualControlHeader}>
          <div>
            <span className={styles.eyebrow}>MANUAL MISSION CONTROLS</span>
            <h2>{currentStatusKey === "inprogress" ? "Manual Mission In Progress" : "Ready to Start Manual Mission"}</h2>
            <p>
              {currentStatusKey === "inprogress"
                ? "Mission is active. Complete your manual flight and disarm the drone on the ground — the mission will complete automatically, or click End Mission after disarming."
                : "Drone is connected to this mission. Click Start Mission whenever you are ready (early or after scheduled start). Connecting the drone alone does not start the mission."}
            </p>
          </div>
          <div className={styles.manualControlActions}>
            {currentStatusKey === "approved" && (
              <button type="button" className="module-primary" disabled={manualBusy || !missionBoundOnline} onClick={() => void handleManualStart()}>
                {manualBusy ? "STARTING…" : "START MISSION"}
              </button>
            )}
            {currentStatusKey === "inprogress" && (
              <button type="button" className="module-danger" disabled={manualBusy} onClick={() => void handleManualEnd()}>
                {manualBusy ? "ENDING…" : "END MISSION"}
              </button>
            )}
          </div>
        </div>
        {manualError && <p className={styles.manualAlertError} role="alert">{manualError}</p>}
        {manualNotice && <p className={styles.manualAlertOk} role="status">{manualNotice}</p>}
      </section>
    )}
    <header className={styles.commandHeader}>
        <div className={styles.missionIdentity}>
        <span className={styles.eyebrow}>LIVE OPERATIONS / MISSION CHANNEL</span>
        {missions.length ? <select aria-label="Active mission" value={selectedId} onChange={event => setSelectedId(event.target.value)}>{missions.map(item => <option key={item.missionId} value={item.missionId}>{item.missionName} / {item.uavCode ?? "Unassigned UAV"}</option>)}</select> : <h1>No active mission</h1>}
        <p>{selected ? `${selected.uavCode ?? "UNASSIGNED"} / PIC: ${selected.pilotName ?? "Unavailable"}` : "Live tracking begins when an active mission publishes telemetry."}</p>
        {mission?.id === selectedId && mission.waypoints.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <MissionPlannerTools
              missionId={mission.id}
              missionName={mission.name}
              altitudeReference={mission.altitudeReference}
              averageSpeedMetersPerSecond={mission.averageSpeedMetersPerSecond}
              waypoints={mission.waypoints}
            />
          </div>
        )}
      </div>
      <div className={styles.commandTools}>
        <div className={`${styles.streamState} ${styles[streamState]}`}><i /> STREAM {streamState.toUpperCase()}</div>
        <div className={styles.freshness}>FRESHNESS <b>{packetAge === null ? "--" : packetAge < 1 ? "<1s" : `${Math.round(packetAge)}s`}</b></div>
        <button type="button" onClick={() => setRecenterToken(value => value + 1)} disabled={!selectedId}>CENTER UAV</button>
        <button type="button" onClick={() => { void loadMissions(); void loadSelected(); }}>REFRESH</button>
        {selectedId && <Link href={`/portal/ai-assessment?missionId=${encodeURIComponent(selectedId)}`}>AI ASSESSMENT</Link>}
      </div>
    </header>

    {error && <div className={styles.errorBanner} role="alert"><span>{error}</span><button type="button" onClick={() => setError("")}>DISMISS</button></div>}

    {!missions.length ? <section className={styles.emptyState}><span>NO LIVE CHANNEL</span><h2>No active missions</h2><p>The backend returned no missions currently eligible for live tracking.</p><button type="button" onClick={() => void loadMissions()}>RETRY CONNECTION</button></section> : <>
      {arming.remindToArm && !missionEnded && !(canPrepare && mission?.automaticFlightRequested && mission.status === "Approved") && <div className={styles.armReminder} role="status" aria-live="polite">
        <strong>DRONE DISARMED — NOT ARMED</strong>
        <p>Complete pre-flight checks and verify the flight area is clear, then ARM via the remote controller or GCS when ready. This reminder clears automatically once telemetry confirms the aircraft is ARMED.</p>
      </div>}
      <DetectionNotice messages={telemetry?.missionId === selectedId ? telemetry.detectionDiagnostics : undefined} />
      <section className={styles.signalStrip}>
        <div className={connection === "online" ? styles.good : connection === "stale" ? styles.warning : styles.danger}><b>TELEMETRY LINK</b><span>{connection.toUpperCase()} / {telemetry?.snapshotKind?.toUpperCase() ?? "SNAPSHOT"}</span></div>
        <div className={latestIncident ? styles.danger : styles.good}><b>{latestIncident ? `${latestIncident.severity} INCIDENT` : "INCIDENT CHANNEL"}</b><span>{latestIncident?.title ?? "No open incident received for this mission."}</span></div>
      </section>

      <div className={styles.operationsGrid} aria-busy={loadingMission}>
        <section className={styles.mapPanel}>
          <header><div><span>SPATIAL TELEMETRY</span><h2>{selected?.missionName}</h2></div><div><b>{telemetry?.flightMode ?? "MODE UNAVAILABLE"}</b><small className={styles[`arm${arming.state}`]}>{arming.label}</small></div></header>
          <LiveMap key={selectedId} missionId={selectedId} telemetry={telemetry?.missionId === selectedId ? telemetry : null} waypoints={mission?.id === selectedId ? mission.waypoints : []} sequence={0} recenterToken={recenterToken} streamLive={streamState === "live"} />
          <footer><span>LAST PACKET <b>{shortDate(telemetry?.sourceTimestamp ?? selected?.lastSeen)}</b></span><span>{connection === "online" && !telemetry?.isStale && streamState === "live" ? "POSITION" : "LAST KNOWN POSITION"} <b>{hasTelemetryPosition(telemetry) ? `${Number(telemetry.latitude).toFixed(5)}, ${Number(telemetry.longitude).toFixed(5)}` : "UNAVAILABLE"}</b></span></footer>
        </section>

        <aside className={styles.liveRail}>
          <section className={styles.linkPanel}>
            <header><span>LIVE LINK & FLIGHT STATE</span><b className={styles[connection]}>{connection.toUpperCase()}</b></header>
            <div className={styles.linkReadout}><strong>{telemetry?.uavCode ?? selected?.uavCode ?? "UAV"}</strong><span>{telemetry?.uavName ?? selected?.uavName ?? "Platform name unavailable"}</span></div>
            <dl><div><dt>ARM STATE</dt><dd className={styles[`arm${arming.state}`]}>{arming.label}</dd></div><div><dt>SOURCE</dt><dd>{telemetry?.sourceId ?? "Unavailable"}</dd></div><div><dt>FLIGHT MODE</dt><dd>{telemetry?.flightMode ?? "Unavailable"}</dd></div><div><dt>PACKET AGE</dt><dd>{packetAge === null ? "Unavailable" : `${packetAge.toFixed(1)} s`}</dd></div><div><dt>STREAM</dt><dd>{streamState}</dd></div></dl>
          </section>

          <section className={styles.progressPanel}>
            <header><span>FLIGHT CORRIDOR PROGRESSION</span><b>COMMAND {sequence ?? "Unavailable"} / {waypointTotal} PLANNED WAYPOINTS</b></header>
            <div className={styles.progressValue}><strong>{progressLabel}</strong><span>Overall completion</span></div>
            <div className={styles.progressTrack}><i style={{ width: `${progress ?? 0}%` }} /></div>
            <div className={styles.progressMeta}><span>NEXT WAYPOINT<b>{progress == null || sequence == null ? "Unavailable" : Math.min(sequence + 1, waypointTotal)}</b></span><span>MISSION STATUS<b>{telemetry?.missionStatus ?? mission?.status ?? selected?.missionStatus ?? "Unavailable"}</b></span></div>
          </section>

          <section className={styles.incidentPanel}>
            <header><span>LIVE INCIDENT FEED</span><b>{activeIncidents.length} OPEN</b></header>
            <div className={styles.incidentList}>{incidents.length ? incidents.slice(0, 5).map(item => <article key={item.id}><div><b className={styles[`severity${statusKey(item.severity)}`]}>{item.severity}</b><time>{formatVietnamTime(item.createdAt)}</time></div><h3>{item.title}</h3><p>{item.description ?? `${item.type} event`}</p><small>{item.status.toUpperCase()}</small></article>) : <div className={styles.incidentEmpty}><b>CHANNEL CLEAR</b><span>No incidents recorded for this mission.</span></div>}</div>
          </section>
        </aside>
      </div>

      <section className={styles.telemetrySection}>
        <header><div><span>CORE UAV TELEMETRY</span><h2>Telemetric Matrix</h2></div><b>MAVLINK DATA / {streamState.toUpperCase()}</b></header>
        <div className={styles.telemetryGrid}>
          <article className={styles.telemetryCard}>
            <span>01. GEOLOCATION &amp; GPS</span>
            {hasTelemetryPosition(telemetry) ? <dl className={styles.coordinates}>
              <div><dt>Latitude <span>WGS84</span></dt><dd>{telemetry.latitude.toFixed(6)}°</dd></div>
              <div><dt>Longitude <span>WGS84</span></dt><dd>{telemetry.longitude.toFixed(6)}°</dd></div>
            </dl> : <strong>Position unavailable</strong>}
            <div>
              <small>Distance to Home: {distanceToHomeLabel}</small>
              <small>Snapshot: {telemetry?.snapshotKind ?? "Missing"}</small>
            </div>
          </article>
          <TelemetryCard index="02" label="ALTITUDE" value={valueOr(telemetry?.altitudeMeters, telemetry?.altitudeReference === "AGL" ? " m AGL" : telemetry?.altitudeReference === "MSL" ? " m MSL" : " m")} lines={[
            `Altitude MSL: ${valueOr(telemetry?.altitudeMslMeters, " m MSL")}`,
            `Reference: ${telemetry?.altitudeReference === "Relative" ? "Relative to Home" : telemetry?.altitudeReference ?? "Unavailable"}`,
            `Validity: ${telemetry?.isValid ? "Valid" : "Unavailable"}`,
          ]} />
          <TelemetryCard index="03" label="VELOCITY & HEADING" value={valueOr(telemetry?.groundSpeedMetersPerSecond, " m/s")} lines={[
            telemetry?.groundSpeedMetersPerSecond == null ? "Ground speed unavailable" : `${(Number(telemetry.groundSpeedMetersPerSecond) * 3.6).toFixed(1)} km/h`,
            `Heading: ${compassLabel(telemetry?.headingDegrees)}`,
            `Landed state: ${landedStateLabel(execMeta?.landedState)}`,
          ]} />
          <TelemetryCard index="04" label="POWER & CELLS" value={valueOr(batteryTelemetry?.batteryPercent, "%", 0)} tone={batteryTelemetry?.batteryPercent != null && batteryTelemetry.batteryPercent < 25 ? "danger" : "good"} lines={[
            `Pack voltage: ${valueOr(batteryTelemetry?.batteryVoltageVolts, " V", 2)}`,
            `Current: ${valueOr(batteryTelemetry?.batteryCurrentAmps, " A", 2)}`,
            `Consumed / Est. rem: ${valueOr(batteryTelemetry?.batteryConsumedMah, " mAh", 0)} / ${valueOr(remainingChargeMah, " mAh", 0)}`,
            `Cells: ${cellVoltagesLabel}`,
          ]} />
          <TelemetryCard index="05" label="THERMAL & FC HEALTH" value={valueOr(batteryTelemetry?.batteryTemperatureCelsius, " °C", 1)} lines={[
            `FC board temp: ${valueOr(telemetry?.boardTemperatureCelsius, " °C", 1)}`,
            `Pre-arm checks: ${execMeta?.preArmReady == null ? "Unavailable" : execMeta.preArmReady ? "Pass" : "Not ready"}`,
            `Navigation ready: ${execMeta?.navigationReady == null ? "Unavailable" : execMeta.navigationReady ? "Ready" : "Pending"}`,
            `Arm state: ${arming.label}`,
          ]} />
          <TelemetryCard index="06" label="FLIGHT NAVIGATION" value={sequence == null ? "Unavailable" : `Command ${sequence}`} lines={[
            `Flight mode: ${telemetry?.flightMode ?? "Unavailable"}`,
            `Progress: ${progressLabel}`,
            `Waypoints: ${waypointTotal}`,
          ]} />
          <TelemetryCard index="07" label="LINK & TELEMETRY" value={connection.toUpperCase()} tone={connection === "online" ? "good" : connection === "stale" ? "warning" : "danger"} lines={[
            `Packet age: ${packetAge === null ? "Unavailable" : `${packetAge.toFixed(1)} s`}`,
            `Stream: ${streamState}`,
            `Source: ${telemetry?.sourceId ?? "Unavailable"}`,
          ]} />
          <TelemetryCard index="08" label="MISSION TIMING & HOME" value={elapsedFlightLabel} lines={[
            `Operation: ${mission?.automaticFlightRequested ? "Automatic" : "Manual"}`,
            `Planned: ${mission?.startTime ? formatVietnamTime(mission.startTime) : "--"} – ${mission?.endTime ? formatVietnamTime(mission.endTime) : "--"}`,
            `FC Home: ${execMeta?.homeLatitudeDegrees != null && execMeta?.homeLongitudeDegrees != null ? `${execMeta.homeLatitudeDegrees.toFixed(5)}, ${execMeta.homeLongitudeDegrees.toFixed(5)}` : "Unavailable"}`,
          ]} />
        </div>
      </section>

      <section className={styles.rawPanel}>
        <header><span>RAW TELEMETRY SNAPSHOT</span><b>{telemetry?.sourceTimestamp ? new Date(telemetry.sourceTimestamp).toISOString() : "NO SOURCE TIMESTAMP"}</b></header>
        <div><code>MISSION_ID: {selectedId}</code><code>UAV_ID: {telemetry?.uavId ?? "UNAVAILABLE"}</code><code>RECEIVED_AT: {telemetry?.receivedAt ?? "UNAVAILABLE"}</code><code>VALID: {String(telemetry?.isValid ?? false).toUpperCase()}</code></div>
      </section>
    </>}
  </div>;
}

function TelemetryCard({ index, label, value, lines, tone = "default" }: { index: string; label: string; value: string; lines: string[]; tone?: "default" | "good" | "warning" | "danger" }) {
  return <article className={styles.telemetryCard}><span>{index}. {label}</span><strong className={tone === "default" ? undefined : styles[tone]}>{value}</strong><div>{lines.map(line => <small key={line}>{line}</small>)}</div></article>;
}
