"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { addBasemap } from "@/lib/maps/basemap";
import { plannedRouteStyle, recordedTrackStyle, waypointIcon } from "@/lib/maps/flight-route-style";
import type * as Leaflet from "leaflet";
import type { FlightTelemetryPoint, PostFlightReport } from "@/lib/portal/types";
import { buildTelemetryTrackSegments, hasValidTelemetryCoordinates, type TelemetryEvidenceProvenance } from "./debrief-telemetry";
import styles from "../flight-history.module.css";

const PortalMap3D = dynamic(() => import("@/lib/maps/portal-map-3d"), { ssr: false });

const DEFAULT_CENTER: Leaflet.LatLngTuple = [10.7769, 106.7009];

export default function FlightPathMap({
  telemetry,
  uavCode,
  planned,
  evidence,
}: {
  telemetry: FlightTelemetryPoint[];
  uavCode: string;
  planned?: PostFlightReport["executionRoute"];
  evidence?: TelemetryEvidenceProvenance;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<Leaflet.Map | null>(null);
  const layersRef = useRef<Leaflet.Layer[]>([]);
  const [mode, setMode] = useState<"2d" | "3d">("2d");
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const points = useMemo(() => telemetry.filter(hasValidTelemetryCoordinates), [telemetry]);
  const segments = useMemo(() => buildTelemetryTrackSegments(telemetry), [telemetry]);
  const missingRoute = evidence?.kind === "loading"
    ? {
        title: evidence.headline,
        message: evidence.detail,
        action: "Loading recorded telemetry samples for this report revision.",
      }
    : evidence?.kind === "unavailable" || evidence?.kind === "error"
      ? {
          title: evidence.headline,
          message: evidence.detail,
          action: "No recorded GPS track is drawn while telemetry evidence is unavailable for this revision.",
        }
      : telemetry.length === 0
        ? {
            title: "No telemetry samples in this report revision",
            message: "This report revision contains zero telemetry samples, so no recorded GPS track can be drawn.",
            action: "If late telemetry arrived, an Operations Manager can regenerate a new report revision.",
          }
        : {
            title: "Position data is missing or invalid",
            message: `None of the ${telemetry.length} report samples contains a valid latitude and longitude pair.`,
            action: "All coordinates in this report revision are missing (null) or out of range.",
          };

  const bannerText = evidence?.kind === "loading"
    ? `${uavCode || "UAV"} · LOADING REVISION TELEMETRY...`
    : evidence?.kind === "unavailable" || evidence?.kind === "error"
      ? `${uavCode || "UAV"} · EVIDENCE UNAVAILABLE · 0 POSITION FIXES`
      : points.length
        ? `${uavCode || "UAV"} · ${points.length}${points.length !== telemetry.length ? ` OF ${telemetry.length}` : ""} POSITION FIX${points.length === 1 ? "" : "ES"}`
        : `0 OF ${telemetry.length} VALID POSITION FIXES`;

  useEffect(() => {
    if (mode !== "2d" || !containerRef.current) return;
    let cancelled = false;
    let observer: ResizeObserver | undefined;
    void import("leaflet").then(({ default: L }) => {
      if (cancelled || !containerRef.current) return;
      const map = L.map(containerRef.current, { center: DEFAULT_CENTER, zoom: 12, zoomControl: false, preferCanvas: false, zoomAnimation: false, fadeAnimation: false });
      mapRef.current = map;
      L.control.zoom({ position: "bottomright" }).addTo(map);
      L.control.scale({ position: "bottomleft", metric: true, imperial: false }).addTo(map);
      addBasemap(L, map, () => setError("Basemap tiles are unavailable. Recorded telemetry is still listed below."), () => setError(""), "bottomright");
      observer = new ResizeObserver(() => map.invalidateSize({ animate: false, pan: false }));
      observer.observe(containerRef.current);
      setReady(true);
    }).catch(reason => { if (!cancelled) setError(reason instanceof Error ? reason.message : "Flight map could not be loaded."); });
    return () => { cancelled = true; observer?.disconnect(); layersRef.current = []; mapRef.current?.remove(); mapRef.current = null; setReady(false); };
  }, [mode]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    layersRef.current.forEach(layer => layer.remove());
    layersRef.current = [];
    if (!segments.length && !planned?.waypoints.length) { map.setView(DEFAULT_CENTER, 12, { animate: false }); return; }
    let cancelled = false;
    void import("leaflet").then(({ default: L }) => {
      if (cancelled || mapRef.current !== map) return;
      const stride = Math.max(1, Math.ceil(points.length / 1500));
      const segmentCoordsList = segments.map(segment =>
        segment
          .filter((_, index) => index % stride === 0 || index === segment.length - 1)
          .map(point => [point.latitude!, point.longitude!] as Leaflet.LatLngTuple),
      ).filter(coords => coords.length > 0);
      const coordinates = segmentCoordsList.flat();
      const waypoints = planned?.waypoints ?? [];
      const plannedCoordinates = waypoints.map(p => [p.latitude, p.longitude] as Leaflet.LatLngTuple);
      if (plannedCoordinates.length > 1) {
        const positions = waypoints.at(-1)?.actionType === "Return"
          ? [...plannedCoordinates, plannedCoordinates[0]]
          : plannedCoordinates;
        layersRef.current.push(L.polyline(positions, plannedRouteStyle).bindTooltip("APPROVED EXECUTION ROUTE").addTo(map));
      }
      plannedCoordinates.forEach((position, index) => {
        layersRef.current.push(L.marker(position, { icon: waypointIcon(L, index + 1) })
          .bindTooltip(`Waypoint ${waypoints[index].sequenceOrder}`).addTo(map));
      });
      if (coordinates.length) {
        // Draw each GPS segment separately so gaps remain visible on the map.
        for (const segmentCoords of segmentCoordsList) {
          const layer = segmentCoords.length >= 2
            ? L.polyline(segmentCoords, recordedTrackStyle)
            : L.circleMarker(segmentCoords[0], { radius: 4, color: "#ffffff", weight: 1.5, fillColor: recordedTrackStyle.color, fillOpacity: 0.95 });
          layersRef.current.push(layer.addTo(map));
        }
        const start = L.circleMarker(coordinates[0], { radius: 7, color: "#ffffff", weight: 2.5, fillColor: "#16a34a", fillOpacity: 1 }).bindTooltip("FLIGHT START").addTo(map);
        const end = L.circleMarker(coordinates.at(-1)!, { radius: 7, color: "#ffffff", weight: 2.5, fillColor: "#dc2626", fillOpacity: 1 }).bindTooltip("FLIGHT END").addTo(map);
        layersRef.current.push(start, end);
      }
      map.fitBounds(L.latLngBounds([...coordinates, ...plannedCoordinates]), { padding: [44, 44], maxZoom: 16, animate: false });
    });
    return () => { cancelled = true; };
  }, [points.length, segments, planned, ready]);

  const recorded3DSegments = useMemo(
    () => segments.map(segment => segment.map(point => ({ latitude: point.latitude!, longitude: point.longitude! }))),
    [segments],
  );

  return <>
    <div className={styles.flightMapBar}>
      <div className={styles.flightMapBanner}>{bannerText}</div>
      <div className="map-mode-toggle" role="group" aria-label="Map view mode">
        <button type="button" aria-pressed={mode === "2d"} onClick={() => setMode("2d")}>2D</button>
        <button type="button" aria-pressed={mode === "3d"} onClick={() => setMode("3d")}>3D</button>
      </div>
    </div>
    <div className={styles.flightMap}>
      {mode === "2d" ? (
        <div ref={containerRef} className={styles.flightMapCanvas} />
      ) : (
        <PortalMap3D
          className={styles.flightMapCanvas}
          plannedRoute={planned?.waypoints}
          recordedSegments={recorded3DSegments}
          fitKey={`${uavCode}:${points.length}:${planned?.waypoints.length ?? 0}`}
        />
      )}
      {!points.length && !planned?.waypoints.length && <div className={styles.flightMapEmpty} role="status" aria-live="polite">
        <div>
          <span className={styles.flightMapEmptyIcon} aria-hidden="true">!</span>
          <b>{missingRoute.title}</b>
          <p>{missingRoute.message}</p>
          <small>{missingRoute.action}</small>
        </div>
      </div>}
      {error && <div className={styles.flightMapError} role="alert">{error}</div>}
    </div>
  </>;
}
