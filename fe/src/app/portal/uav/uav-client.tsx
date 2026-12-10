"use client";

import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getAssignedUavs } from "@/lib/portal/client";
import {
  getDroneBindings,
  getDroneConnections,
  type DroneBinding,
  type DroneConnection,
} from "@/lib/portal/drone-connections";
import type { AssignedUav } from "@/lib/portal/types";
import { ModuleEmpty, ModuleError, ModuleLoading } from "../module-state";
import {
  resolveUavConnectionStatus,
  uavConnectionTooltip,
} from "./uav-connection-status";
import UavMutationActions from "./uav-mutation-actions";

function approvalLabel(status: string) {
  const value = status.toLowerCase();
  if (value === "active") return "ADMIN APPROVED";
  if (value === "pending") return "AWAITING APPROVAL";
  if (value === "rejected") return "REGISTRATION REJECTED";
  return "NOT OPERATIONAL";
}

export default function UavClient() {
  const [aircraft, setAircraft] = useState<AssignedUav[] | null>(null);
  const [bindings, setBindings] = useState<DroneBinding[]>([]);
  const [connections, setConnections] = useState<DroneConnection[]>([]);
  const [connectionStatusAvailable, setConnectionStatusAvailable] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [query, setQuery] = useState("");
  const [message, setMessage] = useState("");

  const loadAll = useCallback(async () => {
    const [uavResult, bindingsResult, connectionsResult] = await Promise.allSettled([
      getAssignedUavs(),
      getDroneBindings(),
      getDroneConnections(),
    ]);
    if (uavResult.status === "rejected") {
      throw uavResult.reason;
    }
    return {
      aircraft: uavResult.value,
      bindings: bindingsResult.status === "fulfilled" ? bindingsResult.value : null,
      connections: connectionsResult.status === "fulfilled" ? connectionsResult.value : null,
    };
  }, []);

  const load = useCallback(() => {
    setAircraft(null);
    setError(null);
    setConnectionStatusAvailable(false);
    void loadAll()
      .then(data => {
        setAircraft(data.aircraft);
        if (data.bindings && data.connections) {
          setBindings(data.bindings);
          setConnections(data.connections);
          setConnectionStatusAvailable(true);
        } else {
          setConnectionStatusAvailable(false);
        }
      })
      .catch(setError);
  }, [loadAll]);

  useEffect(() => {
    let active = true;
    void loadAll()
      .then(data => {
        if (!active) return;
        setAircraft(data.aircraft);
        if (data.bindings && data.connections) {
          setBindings(data.bindings);
          setConnections(data.connections);
          setConnectionStatusAvailable(true);
        } else {
          setConnectionStatusAvailable(false);
        }
      })
      .catch(reason => {
        if (active) setError(reason);
      });
    return () => { active = false; };
  }, [loadAll]);

  useEffect(() => {
    if (!aircraft) return;
    let active = true;
    let pending = false;
    let nextBindingsRefresh = connectionStatusAvailable ? Date.now() + 30_000 : 0;

    async function refreshConnectionStatus() {
      if (!active || pending || document.visibilityState !== "visible" || !navigator.onLine) return;
      pending = true;
      const shouldRefreshBindings = Date.now() >= nextBindingsRefresh;
      try {
        const [sessionsResult, bindingsResult] = await Promise.allSettled([
          getDroneConnections(),
          shouldRefreshBindings ? getDroneBindings() : Promise.resolve(null),
        ]);
        if (!active) return;
        if (sessionsResult.status === "fulfilled") {
          setConnections(sessionsResult.value);
        }
        if (bindingsResult.status === "fulfilled" && bindingsResult.value) {
          setBindings(bindingsResult.value);
          nextBindingsRefresh = Date.now() + 30_000;
        }
        if (
          sessionsResult.status === "fulfilled" &&
          (!shouldRefreshBindings || bindingsResult.status === "fulfilled")
        ) {
          setConnectionStatusAvailable(true);
        }
      } finally {
        pending = false;
      }
    }

    const resume = () => {
      nextBindingsRefresh = 0;
      void refreshConnectionStatus();
    };
    const timer = window.setInterval(() => void refreshConnectionStatus(), 5000);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", resume);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", resume);
    };
  }, [aircraft, connectionStatusAvailable]);

  const connectionByUavId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof resolveUavConnectionStatus>>();
    if (!aircraft || !connectionStatusAvailable) return map;
    for (const item of aircraft) {
      map.set(item.id, resolveUavConnectionStatus(item.id, bindings, connections));
    }
    return map;
  }, [aircraft, bindings, connections, connectionStatusAvailable]);

  const filtered = useMemo(() => aircraft?.filter(item => {
    const connectionLabel = connectionByUavId.get(item.id)?.label ?? "";
    return `${item.code} ${item.name} ${item.manufacturer ?? ""} ${item.model ?? ""} ${item.status} ${connectionLabel}`
      .toLowerCase()
      .includes(query.toLowerCase());
  }) ?? [], [aircraft, connectionByUavId, query]);

  if (error) return <ModuleError error={error} retry={load} />;
  if (!aircraft) return <ModuleLoading label="Loading your UAVs" />;

  return <>
    <header className="module-heading"><div><p className="module-kicker">PILOT / UAV REGISTRY</p><h1>My UAVs</h1><p>Manage your registered aircraft and submit UAV information for Manager approval.</p></div><div className="heading-actions"><Link className="module-secondary module-link" href="/portal/drone-connection">CONNECT A DRONE →</Link><Link className="module-primary module-link" href="/portal/uav/new">+ ADD UAV</Link></div></header>
    {message && <p className="module-success" role="status">{message}</p>}
    <section className="module-toolbar"><label>SEARCH UAV<input value={query} onChange={event => setQuery(event.target.value)} placeholder="Code, name, manufacturer, model or status" /></label><span>{filtered.length} / {aircraft.length} AIRCRAFT</span></section>
    {filtered.length === 0
      ? <ModuleEmpty title="No UAV found" message={aircraft.length ? "Try a different search term." : "You have not registered any UAVs yet."} />
      : <section className="uav-grid">{filtered.map(uav => {
        const connection = connectionByUavId.get(uav.id);
        return <article className="uav-card" key={uav.id}>
          <div className={`uav-visual${uav.imageUrl ? " has-image" : ""}`}>
            {uav.imageUrl ? <Image src={uav.imageUrl} alt={`${uav.name} UAV`} width={640} height={420} unoptimized /> : <><span>UAV</span><b>{uav.code}</b></>}
          </div>
          <div><header><div className="uav-status-badges"><span className={`status status-${uav.status.toLowerCase()}`}>{uav.status}</span>{connection
            ? <span className={`uav-connection-badge uav-connection-${connection.state}`} title={uavConnectionTooltip(connection)}><span className="uav-connection-dot" aria-hidden="true" />{connection.label}</span>
            : <span className="uav-connection-badge uav-connection-unavailable" title="Drone connection status is temporarily unavailable"><span className="uav-connection-dot" aria-hidden="true" />Status unavailable</span>}</div><small className={uav.status.toLowerCase() === "active" ? "approval-approved" : "approval-pending"}>{approvalLabel(uav.status)}</small></header>
            <h2>{uav.name}</h2><p>{[uav.manufacturer, uav.model].filter(Boolean).join(" · ") || "Model not specified"}</p>
            <div className="uav-metrics"><div><span>PILOT</span><strong>{uav.pilotName || "Current pilot"}</strong></div><div><span>CREATED</span><strong>{uav.createdAt.slice(0, 10)}</strong></div><div><span>STATE</span><strong>{uav.status.toUpperCase()}</strong></div></div>
            <div className="uav-actions"><Link className="module-secondary module-link" href={`/portal/uav/${uav.id}`}>VIEW DETAILS →</Link><UavMutationActions aircraft={uav} onDeleted={() => { setAircraft(current => current?.filter(item => item.id !== uav.id) ?? []); setMessage(`${uav.code} deleted successfully.`); }} /></div>
          </div>
        </article>;
      })}</section>}
  </>;
}
