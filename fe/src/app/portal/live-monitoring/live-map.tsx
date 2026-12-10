"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { addBasemap } from "@/lib/maps/basemap";
import { plannedRouteStyle } from "@/lib/maps/flight-route-style";
import type * as Leaflet from "leaflet";
import type { Geofence, MissionTelemetry, MissionWaypoint } from "@/lib/portal/types";

const PortalMap3D = dynamic(() => import("@/lib/maps/portal-map-3d"), { ssr: false });
import { hasTelemetryPosition } from "@/lib/portal/telemetry-position";
import { mapLinkState } from "@/lib/portal/map-link-state";
import { formatWeatherTime } from "@/lib/portal/weather-display";
import { getGeofences } from "@/lib/portal/client";
import { describeGeofence } from "@/lib/maps/geofences";
import styles from "./live-monitoring.module.css";

const hasPosition = hasTelemetryPosition;

export default function LiveMap({ missionId, telemetry, waypoints, sequence, recenterToken, streamLive }: {
  missionId: string;
  telemetry: MissionTelemetry | null;
  waypoints: MissionWaypoint[];
  sequence: number;
  recenterToken: number;
  streamLive: boolean;
}) {
  const linkState = mapLinkState(telemetry, streamLive);
  const livePosition = linkState === "online";
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<Leaflet.Map | null>(null);
  const aircraftRef = useRef<Leaflet.Marker | null>(null);
  const aircraftIconStateRef = useRef<typeof linkState | null>(null);
  const routeLayersRef = useRef<Leaflet.Polyline[]>([]);
  const waypointLayersRef = useRef<Leaflet.CircleMarker[]>([]);
  const centeredViewRef = useRef("");
  const [mode, setMode] = useState<"2d" | "3d">("2d");
  const [geofences, setGeofences] = useState<Geofence[]>([]);
  const [ready, setReady] = useState(false);
  const [airspaceState, setAirspaceState] = useState<"loading" | "loaded" | "empty" | "error">("loading");
  const [mapError, setMapError] = useState("");

  useEffect(() => {
    if (mode !== "2d" || !containerRef.current) return;
    let cancelled = false;
    let resizeObserver: ResizeObserver | undefined;
    void import("leaflet").then(({ default: L }) => {
      if (cancelled || !containerRef.current) return;
      const map = L.map(containerRef.current, {
        center: [10.7769, 106.7009],
        zoom: 12,
        // Slow wheel/trackpad zoom and allow small, controlled zoom steps.
        wheelPxPerZoomLevel: 240,
        wheelDebounceTime: 80,
        zoomSnap: 0.25,
        zoomControl: false,
        preferCanvas: false,
        zoomAnimation: false,
        fadeAnimation: false,
      });
      mapRef.current = map;
      L.control.zoom({ position: "bottomright" }).addTo(map);
      addBasemap(L, map, () => setMapError("Basemap tiles are temporarily unavailable. Telemetry values remain visible below."), () => setMapError(""), "topright");
      resizeObserver = new ResizeObserver(() => map.invalidateSize({ animate: false, pan: false }));
      resizeObserver.observe(containerRef.current);
      setReady(true);
    }).catch(error => {
      if (!cancelled) setMapError(error instanceof Error ? error.message : "Live map could not be loaded.");
    });
    return () => {
      cancelled = true;
      resizeObserver?.disconnect();
      aircraftRef.current = null;
      routeLayersRef.current = [];
      waypointLayersRef.current = [];
      mapRef.current?.stop();
      mapRef.current?.remove();
      mapRef.current = null;
      setReady(false);
    };
  }, [mode]);

  useEffect(() => {
    let active = true;
    void getGeofences().then(zones => { if (active) setGeofences(zones); }).catch(() => {});
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    let cancelled = false;
    let layer: Leaflet.LayerGroup | undefined;
    void Promise.all([import("leaflet"), getGeofences()]).then(([{ default: L }, zones]) => {
      if (cancelled || mapRef.current !== map) return;
      const pane = map.getPane("airspace") ?? map.createPane("airspace");
      pane.style.zIndex = "350";
      layer = L.layerGroup().addTo(map);
      let drawn = 0;
      for (const zone of zones) {
        const points = zone.coordinates;
        if (points.length < 3 || points.some(point => !Number.isFinite(point.latitude) || !Number.isFinite(point.longitude) || Math.abs(point.latitude) > 90 || Math.abs(point.longitude) > 180)) continue;
        const info = describeGeofence(zone);
        const popup = document.createElement("div");
        const title = document.createElement("strong"); title.textContent = zone.name;
        const detail = document.createElement("p"); detail.textContent = `${info.label} · ${info.limitLabel}`;
        popup.append(title, detail);
        L.polygon(points.map(point => [point.latitude, point.longitude] as Leaflet.LatLngTuple), {
          pane: "airspace", color: info.color, fillColor: info.color,
          weight: 1.2, fillOpacity: info.category === "prohibited" ? .34 : .25,
          fillRule: "evenodd", bubblingMouseEvents: false,
        }).bindPopup(popup).addTo(layer);
        drawn++;
      }
      setAirspaceState(drawn ? "loaded" : zones.length ? "error" : "empty");
    }).catch(() => { if (!cancelled) setAirspaceState("error"); });
    return () => { cancelled = true; layer?.remove(); };
  }, [ready]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    let cancelled = false;
    void import("leaflet").then(({ default: L }) => {
      if (cancelled || mapRef.current !== map) return;
      routeLayersRef.current.forEach(layer => layer.remove());
      waypointLayersRef.current.forEach(layer => layer.remove());
      routeLayersRef.current = [];
      waypointLayersRef.current = [];

      const validWaypoints = waypoints.filter(point => Number.isFinite(point.latitude) && Number.isFinite(point.longitude) && Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180);
      if (validWaypoints.length > 1) {
        const positions = validWaypoints.map(point => [point.latitude, point.longitude] as Leaflet.LatLngTuple);
        if (validWaypoints.at(-1)?.actionType === "Return") positions.push([validWaypoints[0].latitude, validWaypoints[0].longitude]);
        routeLayersRef.current.push(L.polyline(positions, plannedRouteStyle).addTo(map));
        const completed = positions.slice(0, Math.min(Math.max(sequence, 1), positions.length));
        if (completed.length > 1) routeLayersRef.current.push(L.polyline(completed, { color: "#16a34a", weight: 4, opacity: .95 }).addTo(map));
      }
      waypointLayersRef.current = validWaypoints.map((point, index) => {
        const completed = index < sequence;
        const active = index === Math.max(0, sequence - 1);
        return L.circleMarker([point.latitude, point.longitude], {
          radius: active ? 7 : 5,
          color: "#ffffff",
          fillColor: active ? "#1754a1" : completed ? "#16a34a" : "#64748b",
          fillOpacity: 1,
          weight: 2,
        }).bindTooltip(`WP-${String(index + 1).padStart(2, "0")} · ${point.actionType}`, { direction: "top" }).addTo(map);
      });
    });
    return () => { cancelled = true; };
  }, [ready, sequence, waypoints]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready || !hasPosition(telemetry)) {
      aircraftRef.current?.remove();
      aircraftRef.current = null;
      return;
    }
    let cancelled = false;
    void import("leaflet").then(({ default: L }) => {
      if (cancelled || mapRef.current !== map || !hasPosition(telemetry)) return;
      const position: Leaflet.LatLngExpression = [telemetry.latitude, telemetry.longitude];
      const createIcon = () => L.divIcon({
        className: styles.aircraftIconShell,
        html: `${livePosition ? `<span class="${styles.aircraftPulse}"></span>` : ""}<span class="${styles.aircraftIcon} ${livePosition ? "" : linkState === "offline" ? styles.aircraftOffline : styles.aircraftStale}">${livePosition ? "UAV" : linkState === "offline" ? "OFF" : "STALE"}</span>`,
        iconSize: [52, 52],
        iconAnchor: [26, 26],
      });
      if (!aircraftRef.current) {
        aircraftRef.current = L.marker(position, { zIndexOffset: 1000, icon: createIcon() }).addTo(map);
      } else {
        aircraftRef.current.setLatLng(position);
        if (aircraftIconStateRef.current !== linkState) aircraftRef.current.setIcon(createIcon());
      }
      aircraftIconStateRef.current = linkState;
      aircraftRef.current.unbindTooltip();
      if (!livePosition) {
        const label = document.createElement("span");
        label.textContent = `Last known position · ${formatWeatherTime(telemetry.sourceTimestamp)}`;
        aircraftRef.current.bindTooltip(label, { permanent: true, direction: "bottom", offset: [0, 20] });
      }
    });
    return () => { cancelled = true; };
  }, [ready, telemetry, livePosition, linkState]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    // A position snapshot can arrive before the route. Fit again once the
    // selected mission's route arrives, without resetting manual zoom on packets.
    const centerKey = `${missionId}:${recenterToken}:${waypoints.length ? "route" : "position"}`;
    if (centeredViewRef.current === centerKey) return;
    const points: Leaflet.LatLngTuple[] = waypoints
      .filter(point => Number.isFinite(point.latitude) && Number.isFinite(point.longitude))
      .map(point => [point.latitude, point.longitude]);
    if (hasPosition(telemetry)) points.push([telemetry.latitude, telemetry.longitude]);
    if (points.length > 1) {
      map.fitBounds(points, { padding: [54, 54], maxZoom: 16, animate: false });
      centeredViewRef.current = centerKey;
    } else if (points.length === 1) {
      map.setView(points[0], 15, { animate: false });
      centeredViewRef.current = centerKey;
    }
  }, [missionId, ready, recenterToken, telemetry, waypoints]);

  const noSpatialData = waypoints.length === 0 && !hasPosition(telemetry);
  const dronePosition = hasPosition(telemetry)
    ? { latitude: telemetry.latitude, longitude: telemetry.longitude, label: `UAV ${livePosition ? "LIVE" : "LAST KNOWN"}`, state: linkState }
    : null;
  return <div className={`${styles.mapStage} mission-map-3d-wrap live-map-3d-stage`}>
    {mode === "2d" ? (
      <div ref={containerRef} className={styles.mapCanvas} />
    ) : (
      <PortalMap3D
        className={styles.mapCanvas}
        geofences={geofences}
        plannedRoute={waypoints}
        dronePosition={dronePosition}
        fitKey={`${missionId}:${recenterToken}`}
      />
    )}
    <div className="map-toolbar-3d" role="group" aria-label="Map view mode">
      <div className="map-mode-toggle">
        <button type="button" aria-pressed={mode === "2d"} onClick={() => setMode("2d")}>2D</button>
        <button type="button" aria-pressed={mode === "3d"} onClick={() => setMode("3d")}>3D</button>
      </div>
    </div>
    <div className={styles.mapTopLeft}>AIRSPACE MAP · {hasPosition(telemetry) ? livePosition ? "LIVE POSITION" : "LAST KNOWN POSITION" : "POSITION UNAVAILABLE"}</div>
    <div className={styles.mapTopRight} data-state={linkState}><i /> {streamLive ? `TELEMETRY ${linkState.toUpperCase()}` : "LIVE STREAM UNAVAILABLE"}</div>
    {hasPosition(telemetry) && !livePosition && <div className={styles.mapLastKnown} role="status">Last known position · {formatWeatherTime(telemetry.sourceTimestamp)}</div>}
    <div className={styles.airspaceLegend} aria-label="Airspace restrictions"><span><i style={{ background: "#dc2626" }} /> Prohibited airspace</span><span><i style={{ background: "#d97706" }} /> Restricted airspace</span>{airspaceState !== "loaded" && <small role="status">{airspaceState === "loading" ? "Loading airspace…" : airspaceState === "empty" ? "No restriction data available" : "Airspace could not be loaded. Reload the page to retry."}</small>}</div>
    {!hasPosition(telemetry) && !noSpatialData && <div className={styles.mapError} role="status">UAV position unavailable</div>}
    {noSpatialData && <div className={styles.mapEmpty}><b>NO SPATIAL TELEMETRY</b><span>Waiting for a valid UAV position.</span></div>}
    {mapError && <div className={styles.mapError} role="alert">{mapError}</div>}
  </div>;
}
