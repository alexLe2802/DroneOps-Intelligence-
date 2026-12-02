"use client";

import { formatVietnamDateTime } from "@/lib/portal/vietnam-time";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/auth/client";
import styles from "../flight-preparation.module.css";
import FlightControls from "./flight-controls";

type Preparation = {
  missionId: string; planHash: string; serverNow: string; scheduledAt: string; endsAt: string;
  confirmationOpen: boolean; gatewayConnected: boolean; droneConnected: boolean; operatorOnline: boolean;
  preArmReady: boolean; preflightReady: boolean; confirmationRecorded: boolean; readinessConfirmed: boolean;
  actualEndedAt: string | null; dispatchEnabled: boolean; blockingReasons: string[];
};

export default function FlightPreparationPanel({ missionId, onExecutionUpdate }: {
  missionId: string;
  onExecutionUpdate?: (execution: {
    armed: boolean | null;
    landedState?: number | null;
    navigationReady?: boolean | null;
    preArmReady?: boolean | null;
    homeLatitudeDegrees?: number | null;
    homeLongitudeDegrees?: number | null;
    homeAltitudeMslMeters?: number | null;
    actualStartedAt?: string | null;
  } | null) => void;
}) {
  const [state, setState] = useState<Preparation | null>(null);
  const [error, setError] = useState("");
  const [elapsed, setElapsed] = useState(0);
  const receivedAt = useRef(0);
  const sequence = useRef(0);
  useEffect(() => {
    let active = true, pending = false;
    async function poll() {
      if (!active || pending || document.visibilityState !== "visible" || !navigator.onLine) return;
      pending = true;
      const request = ++sequence.current;
      try {
        const result = await api<Preparation>(`/missions/${missionId}/automation`);
        if (active && sequence.current === request) {
          receivedAt.current = performance.now(); setElapsed(0); setState(result); setError("");
        }
      } catch (reason) {
        if (active && sequence.current === request) { setState(null); setError(reason instanceof Error ? reason.message : "Preparation is unavailable."); }
      } finally { pending = false; }
    }
    const refresh = () => { void poll(); };
    void poll();
    const timer = window.setInterval(refresh, 10_000);
    const clock = window.setInterval(() => setElapsed(performance.now() - receivedAt.current), 1000);
    document.addEventListener("visibilitychange", refresh); window.addEventListener("online", refresh); window.addEventListener("droneops:automation-refresh", refresh);
    return () => { active = false; clearInterval(timer); clearInterval(clock); document.removeEventListener("visibilitychange", refresh); window.removeEventListener("online", refresh); window.removeEventListener("droneops:automation-refresh", refresh); };
  }, [missionId]);
  const windowOpen = elapsed < 15000 && state?.confirmationOpen && new Date(state.serverNow).getTime() + elapsed < new Date(state.endsAt).getTime();
  return <section className={styles.panel} aria-label="Automatic flight readiness and controls">
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
      <h2>Automatic flight readiness &amp; controls</h2>
      <Link className="module-secondary module-link" href={`/portal/missions/${missionId}`} target="_blank" rel="noopener noreferrer">REVIEW MISSION</Link>
    </div>
    {error && <p role="alert">{error}</p>}
    {!state && !error && <p>Checking the mission, drone and preflight data…</p>}
    {state && <>
      <p>Scheduled start: {formatVietnamDateTime(state.scheduledAt)} · {state.actualEndedAt ? "Actual mission end" : "Planned flight window ends"}: {formatVietnamDateTime(state.actualEndedAt ?? state.endsAt)}</p>
      <div className={styles.statusStrip} role="group" aria-label="Core preflight connection and readiness status">
        <div className={styles.statusCard} data-ready={state.gatewayConnected}>
          <span className={styles.statusLabel}>GATEWAY</span>
          <strong className={styles.statusValue}><i aria-hidden="true" />{state.gatewayConnected ? "Connected" : "Not connected"}</strong>
        </div>
        <div className={styles.statusCard} data-ready={state.droneConnected}>
          <span className={styles.statusLabel}>TELEMETRY</span>
          <strong className={styles.statusValue}><i aria-hidden="true" />{state.droneConnected ? "Fresh" : "Waiting"}</strong>
        </div>
        <div className={styles.statusCard} data-ready={state.preflightReady}>
          <span className={styles.statusLabel}>PREFLIGHT</span>
          <strong className={styles.statusValue}><i aria-hidden="true" />{state.preflightReady ? "Pass" : "Not ready"}</strong>
        </div>
        <div className={styles.statusCard} data-ready={state.preArmReady}>
          <span className={styles.statusLabel}>FC LAUNCH READINESS</span>
          <strong className={styles.statusValue}><i aria-hidden="true" />{state.preArmReady ? "Pass" : "Waiting for readiness"}</strong>
        </div>
      </div>
      <p role="status">{state.actualEndedAt ? "The flight has ended; landing and disarm were confirmed by the bound flight controller." : elapsed >= 15000 ? "Waiting for an updated preparation status." : !windowOpen ? "The planned flight window has ended." : !state.droneConnected || !state.preArmReady ? "See the flight readiness checks below for connection, pre-arm and mission read-back status." : "Ready to launch. Click ARM & START MISSION below whenever you are ready before the planned end time."}</p>
      <FlightControls missionId={missionId} planHash={state.planHash} confirmed={state.confirmationRecorded} onExecutionUpdate={onExecutionUpdate} />
    </>}
  </section>;
}
