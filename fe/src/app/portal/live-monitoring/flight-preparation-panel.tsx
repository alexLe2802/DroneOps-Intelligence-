"use client";

import { formatVietnamDateTime } from "@/lib/portal/vietnam-time";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/auth/client";
import DroneConnectionClient from "../drone-connection/drone-connection-client";
import styles from "../flight-preparation.module.css";
import FlightControls from "./flight-controls";

type Preparation = {
  missionId: string; planHash: string; serverNow: string; scheduledAt: string; endsAt: string;
  confirmationOpen: boolean; gatewayConnected: boolean; droneConnected: boolean; operatorOnline: boolean;
  preArmReady: boolean; preflightReady: boolean; confirmationRecorded: boolean; readinessConfirmed: boolean;
  actualEndedAt: string | null; dispatchEnabled: boolean; blockingReasons: string[];
};

export default function FlightPreparationPanel({ missionId, uavId }: { missionId: string; uavId: string }) {
  const [state, setState] = useState<Preparation | null>(null);
  const [error, setError] = useState("");
  const [connectionOpen, setConnectionOpen] = useState(false);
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
  const ended = state && new Date(state.serverNow).getTime() + elapsed >= new Date(state.endsAt).getTime();
  return <section className={styles.panel} aria-label="Automatic flight preparation">
    <h2>Automatic flight preparation</h2>
    {error && <p role="alert">{error}</p>}
    {!state && !error && <p>Checking the mission, drone and preflight data…</p>}
    {state && <>
      <p>Scheduled start: {formatVietnamDateTime(state.scheduledAt)} · {state.actualEndedAt ? "Actual mission end" : "Planned flight window ends"}: {formatVietnamDateTime(state.actualEndedAt ?? state.endsAt)}</p>
      <p>Gateway: <strong>{state.gatewayConnected ? "Connected" : "Not connected"}</strong> · Telemetry: <strong>{state.droneConnected ? "Fresh" : "Waiting"}</strong> · Preflight: <strong>{state.preflightReady ? "Pass" : "Not ready"}</strong> · FC pre-arm: <strong>{state.preArmReady ? "Pass" : "Waiting for verified readiness"}</strong></p>
      <p role="status">{state.actualEndedAt ? "The flight has ended; landing and disarm were confirmed by the bound flight controller." : !windowOpen ? "The planned flight window has ended." : !state.gatewayConnected ? "Connect the assigned drone to prepare automatic flight." : !state.droneConnected || !state.preArmReady ? "Waiting for fresh drone data and FC pre-arm readiness." : "Ready to launch. Click ARM & START MISSION below whenever you are ready before the planned end time."}</p>
      <div className={styles.actions}>
        <Link className="module-secondary module-link" href={`/portal/missions/${missionId}`} target="_blank" rel="noopener noreferrer">REVIEW MISSION</Link>
        <button className="module-secondary" disabled={Boolean(ended)} aria-expanded={connectionOpen} onClick={() => setConnectionOpen(value => !value)}>CONNECT DRONE / PAIRING</button>
      </div>
      <p>Actual mission end is recorded only after the route finishes, landing is confirmed and the FC is disarmed.</p>
      <FlightControls missionId={missionId} planHash={state.planHash} confirmed={state.confirmationRecorded} />
    </>}
    {connectionOpen && !ended && <DroneConnectionClient key={missionId} missionContext={{ id: missionId, uavId }} embedded />}
  </section>;
}
