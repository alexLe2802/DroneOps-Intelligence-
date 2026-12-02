"use client";

import { useEffect, useRef, useState } from "react";
import { formatCoordinatePair, hasValidCoordinates } from "@/lib/portal/incident-display";
import { addBasemap } from "@/lib/maps/basemap";
import type * as Leaflet from "leaflet";
import styles from "./incident-management.module.css";

export type IncidentMapMarkerKind = "uav-recorded" | "uav-last-known" | "planned-waypoint";

export function hasCoordinates(latitude: number | null, longitude: number | null): latitude is number {
  return hasValidCoordinates(latitude, longitude);
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, char => (
    char === "&" ? "&amp;"
      : char === "<" ? "&lt;"
        : char === ">" ? "&gt;"
          : char === '"' ? "&quot;"
            : "&#39;"
  ));
}

export type IncidentMapSize = "default" | "compact" | "detail";

export default function IncidentMap({
  latitude,
  longitude,
  uavCode,
  compact = false,
  size,
  markerKind = "uav-recorded",
  markerBadge,
  positionLabel,
  sampleTimestamp,
  showHud = true,
}: {
  latitude: number | null;
  longitude: number | null;
  uavCode: string | null;
  compact?: boolean;
  size?: IncidentMapSize;
  markerKind?: IncidentMapMarkerKind;
  markerBadge?: string;
  positionLabel?: string;
  sampleTimestamp?: string | null;
  showHud?: boolean;
}) {
  const resolvedSize: IncidentMapSize = size ?? (compact ? "compact" : "default");
  const sizeClass = resolvedSize === "compact"
    ? styles.mapStageCompact
    : resolvedSize === "detail"
      ? styles.mapStageDetail
      : "";

  if (!hasCoordinates(latitude, longitude) || longitude === null) {
    return <div className={styles.mapFrame}>
      <div className={`${styles.mapStage} ${sizeClass} ${styles.mapStageUnavailable}`}>
        <div className={styles.mapEmpty}><b>Location unavailable</b><span>No valid coordinates were recorded.</span></div>
      </div>
      {showHud && <div className={styles.mapHud}>
        <span className={styles.mapBanner}>Location unavailable</span>
        <span className={styles.mapCoordinates}>NO COORDINATES RECORDED</span>
      </div>}
    </div>;
  }

  return <PositionedIncidentMap
    latitude={latitude}
    longitude={longitude}
    uavCode={uavCode}
    sizeClass={sizeClass}
    markerKind={markerKind}
    markerBadge={markerBadge}
    positionLabel={positionLabel}
    sampleTimestamp={sampleTimestamp}
    showHud={showHud}
  />;
}

function PositionedIncidentMap({
  latitude,
  longitude,
  uavCode,
  sizeClass = "",
  markerKind = "uav-recorded",
  markerBadge,
  positionLabel,
  sampleTimestamp,
  showHud = true,
}: {
  latitude: number;
  longitude: number;
  uavCode: string | null;
  sizeClass?: string;
  markerKind?: IncidentMapMarkerKind;
  markerBadge?: string;
  positionLabel?: string;
  sampleTimestamp?: string | null;
  showHud?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<Leaflet.Map | null>(null);
  const markerRef = useRef<Leaflet.Marker | null>(null);
  const radiusRef = useRef<Leaflet.Circle | null>(null);
  const [initialCenter] = useState<Leaflet.LatLngTuple>(() => [latitude, longitude]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const resolvedLabel = positionLabel ?? (
    markerKind === "planned-waypoint"
      ? "Planned location"
      : markerKind === "uav-last-known"
        ? "Last known UAV position"
        : "Recorded UAV position"
  );
  const resolvedBadge = markerBadge ?? (
    markerKind === "planned-waypoint" ? "WPT" : (uavCode ? "UAV" : "!")
  );

  useEffect(() => {
    if (!containerRef.current) return;
    let cancelled = false;
    let observer: ResizeObserver | undefined;
    void import("leaflet").then(({ default: L }) => {
      if (cancelled || !containerRef.current) return;
      const map = L.map(containerRef.current, {
        center: initialCenter,
        zoom: 15,
        zoomControl: false,
        preferCanvas: false,
        zoomAnimation: false,
        fadeAnimation: false,
      });
      mapRef.current = map;
      L.control.zoom({ position: "bottomright" }).addTo(map);
      L.control.scale({ position: "bottomleft", metric: true, imperial: false }).addTo(map);
      addBasemap(L, map, () => setError("Basemap tiles are unavailable. The recorded coordinates remain visible."), () => setError(""));
      observer = new ResizeObserver(() => map.invalidateSize({ animate: false, pan: false }));
      observer.observe(containerRef.current);
      setReady(true);
    }).catch(reason => {
      if (!cancelled) setError(reason instanceof Error ? reason.message : "Incident map could not be loaded.");
    });
    return () => {
      cancelled = true;
      setReady(false);
      observer?.disconnect();
      markerRef.current = null;
      radiusRef.current = null;
      mapRef.current?.stop();
      mapRef.current?.remove();
      mapRef.current = null;
    };
  }, [initialCenter]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    markerRef.current?.remove();
    markerRef.current = null;
    radiusRef.current?.remove();
    radiusRef.current = null;
    let cancelled = false;
    void import("leaflet").then(({ default: L }) => {
      if (cancelled || mapRef.current !== map) return;
      const position: Leaflet.LatLngExpression = [latitude, longitude];
      const safeBadge = escapeHtml(resolvedBadge);
      const isPlanned = markerKind === "planned-waypoint";
      const isLastKnown = markerKind === "uav-last-known";

      const markerIcon = isPlanned
        ? L.divIcon({
            className: styles.plannedMarkerShell,
            html: `<span class="${styles.plannedMarkerHalo}"></span><span class="${styles.plannedMarker}">${safeBadge}</span>`,
            iconSize: [58, 46],
            iconAnchor: [29, 23],
          })
        : L.divIcon({
            className: styles.incidentMarkerShell,
            html: `<span class="${isLastKnown ? styles.incidentMarkerPulseAmber : styles.incidentMarkerPulse}"></span><span class="${isLastKnown ? `${styles.incidentMarker} ${styles.incidentMarkerAmber}` : styles.incidentMarker}">${safeBadge}</span>`,
            iconSize: [54, 54],
            iconAnchor: [27, 27],
          });

      const tooltipText = isPlanned
        ? resolvedLabel
        : `${uavCode ?? "UAV"} / ${resolvedLabel}${sampleTimestamp ? ` · ${sampleTimestamp}` : ""}`;

      markerRef.current = L.marker(position, {
        zIndexOffset: 1000,
        icon: markerIcon,
      }).addTo(map).bindTooltip(tooltipText, { direction: "top", permanent: false });

      if (!isPlanned) {
        radiusRef.current = L.circle(position, {
          radius: 180,
          color: isLastKnown ? "#d97706" : "#ff8c91",
          weight: 1,
          dashArray: "7 6",
          fillColor: isLastKnown ? "#f59e0b" : "#ff7178",
          fillOpacity: 0.08,
        }).addTo(map);
      } else {
        radiusRef.current = L.circle(position, {
          radius: 120,
          color: "#1754a1",
          weight: 1.5,
          dashArray: "4 4",
          fillColor: "#3b82f6",
          fillOpacity: 0.07,
        }).addTo(map);
      }
      map.setView(position, 15, { animate: false });
    });
    return () => { cancelled = true; };
  }, [latitude, longitude, markerKind, ready, resolvedBadge, resolvedLabel, sampleTimestamp, uavCode]);

  return <div className={styles.mapFrame}>
    <div className={`${styles.mapStage} ${sizeClass}`}>
      <div ref={containerRef} className={styles.mapCanvas} />
      {error && <div className={styles.mapError} role="alert">{error}</div>}
    </div>
    {showHud && <div className={styles.mapHud}>
      <span className={styles.mapBanner}>
        {markerKind === "planned-waypoint"
          ? resolvedLabel
          : `${uavCode ?? "UAV"} / ${resolvedLabel}${sampleTimestamp ? ` · ${sampleTimestamp}` : ""}`}
      </span>
      <span className={styles.mapCoordinates}>{formatCoordinatePair(latitude, longitude)}</span>
    </div>}
  </div>;
}
