"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { formatCoordinatePair, hasValidCoordinates } from "@/lib/portal/incident-display";

const PortalMap3D = dynamic(() => import("@/lib/maps/portal-map-3d"), { ssr: false });
import { buildRouteCorridorSegmentPolygons, type IncidentRoutePoint } from "@/lib/portal/incident-spatial";
import type { FlightTelemetryPoint } from "@/lib/portal/types";
import { addBasemap } from "@/lib/maps/basemap";
import { plannedRouteStyle, recordedTrackStyle, waypointIcon } from "@/lib/maps/flight-route-style";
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

export type IncidentMapDeviationOffset = {
  nearestLatitude: number;
  nearestLongitude: number;
  distanceMeters: number;
  segmentLabel: string | null;
};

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
  plannedRoute,
  plannedRouteLabel,
  flightTrackSegments,
  corridorRadiusMeters,
  deviationOffset,
  isActiveIncident = true,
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
  plannedRoute?: readonly IncidentRoutePoint[];
  plannedRouteLabel?: string | null;
  flightTrackSegments?: readonly (readonly FlightTelemetryPoint[])[];
  corridorRadiusMeters?: number | null;
  deviationOffset?: IncidentMapDeviationOffset | null;
  isActiveIncident?: boolean;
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
    resolvedSize={resolvedSize}
    sizeClass={sizeClass}
    markerKind={markerKind}
    markerBadge={markerBadge}
    positionLabel={positionLabel}
    sampleTimestamp={sampleTimestamp}
    plannedRoute={plannedRoute}
    plannedRouteLabel={plannedRouteLabel}
    flightTrackSegments={flightTrackSegments}
    corridorRadiusMeters={corridorRadiusMeters}
    deviationOffset={deviationOffset}
    isActiveIncident={isActiveIncident}
    showHud={showHud}
  />;
}

function PositionedIncidentMap({
  latitude,
  longitude,
  uavCode,
  resolvedSize = "default",
  sizeClass = "",
  markerKind = "uav-recorded",
  markerBadge,
  positionLabel,
  sampleTimestamp,
  plannedRoute,
  plannedRouteLabel,
  flightTrackSegments,
  corridorRadiusMeters,
  deviationOffset,
  isActiveIncident = true,
  showHud = true,
}: {
  latitude: number;
  longitude: number;
  uavCode: string | null;
  resolvedSize?: IncidentMapSize;
  sizeClass?: string;
  markerKind?: IncidentMapMarkerKind;
  markerBadge?: string;
  positionLabel?: string;
  sampleTimestamp?: string | null;
  plannedRoute?: readonly IncidentRoutePoint[];
  plannedRouteLabel?: string | null;
  flightTrackSegments?: readonly (readonly FlightTelemetryPoint[])[];
  corridorRadiusMeters?: number | null;
  deviationOffset?: IncidentMapDeviationOffset | null;
  isActiveIncident?: boolean;
  showHud?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<Leaflet.Map | null>(null);
  const corridorRendererRef = useRef<Leaflet.SVG | null>(null);
  const layersRef = useRef<Leaflet.Layer[]>([]);
  const lastFittedKeyRef = useRef("");
  const [initialCenter] = useState<Leaflet.LatLngTuple>(() => [latitude, longitude]);
  const [mode, setMode] = useState<"2d" | "3d">("2d");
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
    if (mode !== "2d" || !containerRef.current) return;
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
      const corridorPane = map.createPane("routeCorridorPane");
      corridorPane.style.zIndex = "350";
      corridorPane.style.opacity = "0.24";
      corridorPane.style.pointerEvents = "none";
      corridorRendererRef.current = L.svg({ pane: "routeCorridorPane" });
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
      layersRef.current = [];
      corridorRendererRef.current = null;
      lastFittedKeyRef.current = "";
      mapRef.current?.stop();
      mapRef.current?.remove();
      mapRef.current = null;
    };
  }, [initialCenter, mode]);

  const nearestLat = deviationOffset && hasValidCoordinates(deviationOffset.nearestLatitude, deviationOffset.nearestLongitude)
    ? deviationOffset.nearestLatitude
    : null;
  const nearestLon = deviationOffset && hasValidCoordinates(deviationOffset.nearestLatitude, deviationOffset.nearestLongitude)
    ? deviationOffset.nearestLongitude
    : null;
  const deviationMeters = deviationOffset && Number.isFinite(deviationOffset.distanceMeters)
    ? deviationOffset.distanceMeters
    : null;
  const deviationSegmentLabel = deviationOffset?.segmentLabel ?? null;

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    layersRef.current.forEach(layer => layer.remove());
    layersRef.current = [];
    let cancelled = false;
    let cleanupZoomSync: (() => void) | undefined;
    void import("leaflet").then(({ default: L }) => {
      if (cancelled || mapRef.current !== map) return;
      const position: Leaflet.LatLngTuple = [latitude, longitude];
      const safeBadge = escapeHtml(resolvedBadge);
      const isPlanned = markerKind === "planned-waypoint";
      const isLastKnown = markerKind === "uav-last-known";

      const validPlannedPoints = (plannedRoute ?? [])
        .filter(point => hasValidCoordinates(point.latitude, point.longitude));
      const plannedCoords = validPlannedPoints
        .map(point => [point.latitude, point.longitude] as Leaflet.LatLngTuple);

      if (
        plannedCoords.length >= 2 &&
        corridorRadiusMeters !== null &&
        corridorRadiusMeters !== undefined &&
        corridorRadiusMeters > 0
      ) {
        const corridorRings = buildRouteCorridorSegmentPolygons(validPlannedPoints, corridorRadiusMeters);
        const corridorRenderer = corridorRendererRef.current ?? undefined;
        for (const ring of corridorRings) {
          layersRef.current.push(
            L.polygon(ring, {
              pane: "routeCorridorPane",
              renderer: corridorRenderer,
              stroke: false,
              fillColor: plannedRouteStyle.color,
              fillOpacity: 1,
              interactive: false,
            }).addTo(map),
          );
        }
      }

      if (plannedCoords.length >= 2) {
        layersRef.current.push(
          L.polyline(plannedCoords, plannedRouteStyle).bindTooltip((plannedRouteLabel || "Approved execution route").toUpperCase()).addTo(map),
        );
      }
      validPlannedPoints.forEach((point, index) => {
        if (point.sequenceOrder == null) return;
        layersRef.current.push(
          L.marker([point.latitude, point.longitude], { icon: waypointIcon(L, index + 1) })
            .bindTooltip(`Waypoint ${point.sequenceOrder}`).addTo(map),
        );
      });

      const rawSegments = flightTrackSegments ?? [];
      const totalTrackPoints = rawSegments.reduce((total, group) => total + group.length, 0);
      const stride = Math.max(1, Math.ceil(totalTrackPoints / 1500));
      const segmentCoordsList = rawSegments.map(segment =>
        segment
          .filter(point => hasValidCoordinates(point.latitude, point.longitude))
          .filter((_, index, list) => index % stride === 0 || index === list.length - 1)
          .map(point => [point.latitude!, point.longitude!] as Leaflet.LatLngTuple),
      ).filter(coords => coords.length > 0);
      const trackCoords = segmentCoordsList.flat();

      if (trackCoords.length > 0) {
        for (const segmentCoords of segmentCoordsList) {
          const trackLayer = segmentCoords.length >= 2
            ? L.polyline(segmentCoords, recordedTrackStyle)
            : L.circleMarker(segmentCoords[0], {
                radius: 4,
                color: "#ffffff",
                weight: 1.5,
                fillColor: recordedTrackStyle.color,
                fillOpacity: 0.95,
              });
          layersRef.current.push(trackLayer.addTo(map));
        }

        layersRef.current.push(
          L.circleMarker(trackCoords[0], {
            radius: 7,
            color: "#ffffff",
            weight: 2.5,
            fillColor: "#16a34a",
            fillOpacity: 1,
          }).bindTooltip("FLIGHT START", { direction: "top" }).addTo(map),
        );
        if (trackCoords.length >= 2) {
          layersRef.current.push(
            L.circleMarker(trackCoords[trackCoords.length - 1], {
              radius: 7,
              color: "#ffffff",
              weight: 2.5,
              fillColor: "#dc2626",
              fillOpacity: 1,
            }).bindTooltip("FLIGHT END", { direction: "top" }).addTo(map),
          );
        }
      }

      const nearestRouteLatLng: Leaflet.LatLngTuple | null =
        nearestLat !== null && nearestLon !== null ? [nearestLat, nearestLon] : null;
      const deviationSummary =
        nearestRouteLatLng !== null && deviationMeters !== null
          ? `${Number(deviationMeters.toFixed(1))} m${deviationSegmentLabel ? ` off ${deviationSegmentLabel}` : " off route"}`
          : null;

      if (nearestRouteLatLng && deviationSummary) {
        layersRef.current.push(
          L.polyline([position, nearestRouteLatLng], {
            color: "#dc2626",
            weight: 2.5,
            dashArray: "5 5",
            opacity: 0.96,
          }).bindTooltip(`Deviation at trigger: ${deviationSummary}`, { sticky: true }).addTo(map),
        );
        layersRef.current.push(
          L.circleMarker(nearestRouteLatLng, {
            radius: 4.5,
            color: "#ffffff",
            weight: 2,
            fillColor: "#dc2626",
            fillOpacity: 1,
          }).bindTooltip(
            deviationSegmentLabel
              ? `Nearest route point (${deviationSegmentLabel})`
              : "Nearest planned route point",
            { direction: "top" },
          ).addTo(map),
        );
      }

      const haloClass = isLastKnown
        ? styles.incidentMarkerPulseAmber
        : isActiveIncident
          ? styles.incidentMarkerPulse
          : styles.incidentMarkerStaticHalo;
      const markerIcon = isPlanned
        ? L.divIcon({
            className: styles.plannedMarkerShell,
            html: `<span class="${styles.plannedMarkerHalo}"></span><span class="${styles.plannedMarker}">${safeBadge}</span>`,
            iconSize: [58, 46],
            iconAnchor: [29, 23],
          })
        : L.divIcon({
            className: styles.incidentMarkerShell,
            html: `<span class="${haloClass}"></span><span class="${isLastKnown ? `${styles.incidentMarker} ${styles.incidentMarkerAmber}` : styles.incidentMarker}">${safeBadge}</span>`,
            iconSize: [40, 40],
            iconAnchor: [20, 20],
          });

      const tooltipText = isPlanned
        ? resolvedLabel
        : `${uavCode ?? "UAV"} / ${resolvedLabel}${sampleTimestamp ? ` · ${sampleTimestamp}` : ""}${deviationSummary ? ` · ${deviationSummary}` : ""}`;

      layersRef.current.push(
        L.marker(position, {
          zIndexOffset: 1000,
          icon: markerIcon,
        }).addTo(map).bindTooltip(tooltipText, { direction: "top", permanent: false }),
      );

      const hasRouteContext = plannedCoords.length >= 2 || trackCoords.length > 0;
      const firstPlanned = plannedCoords[0];
      const lastPlanned = plannedCoords.at(-1);
      const firstTrack = trackCoords[0];
      const lastTrack = trackCoords.at(-1);
      const viewportKey = [
        latitude,
        longitude,
        hasRouteContext ? "ctx" : "pin",
        plannedCoords.length,
        firstPlanned ? `${firstPlanned[0]},${firstPlanned[1]}` : "",
        lastPlanned ? `${lastPlanned[0]},${lastPlanned[1]}` : "",
        trackCoords.length,
        firstTrack ? `${firstTrack[0]},${firstTrack[1]}` : "",
        lastTrack ? `${lastTrack[0]},${lastTrack[1]}` : "",
      ].join("|");

      if (!hasRouteContext) {
        if (!isPlanned) {
          layersRef.current.push(
            L.circle(position, {
              radius: 180,
              color: isLastKnown ? "#d97706" : "#ff8c91",
              weight: 1,
              dashArray: "7 6",
              fillColor: isLastKnown ? "#f59e0b" : "#ff7178",
              fillOpacity: 0.08,
            }).addTo(map),
          );
        } else {
          layersRef.current.push(
            L.circle(position, {
              radius: 120,
              color: "#1754a1",
              weight: 1.5,
              dashArray: "4 4",
              fillColor: "#3b82f6",
              fillOpacity: 0.07,
            }).addTo(map),
          );
        }
        if (lastFittedKeyRef.current !== viewportKey) {
          lastFittedKeyRef.current = viewportKey;
          map.setView(position, 15, { animate: false });
        }
      } else if (lastFittedKeyRef.current !== viewportKey) {
        lastFittedKeyRef.current = viewportKey;
        const boundsPoints: Leaflet.LatLngTuple[] = [position, ...plannedCoords, ...trackCoords];
        if (nearestRouteLatLng) boundsPoints.push(nearestRouteLatLng);
        map.fitBounds(L.latLngBounds(boundsPoints), { padding: [36, 36], maxZoom: 19, animate: false });
      }

      if (nearestRouteLatLng && deviationMeters !== null && resolvedSize === "detail") {
        const badgeLat = latitude + 0.58 * (nearestRouteLatLng[0] - latitude);
        const badgeLon = longitude + 0.58 * (nearestRouteLatLng[1] - longitude);
        const badgeText = `${Number(deviationMeters.toFixed(1))} m`;
        const badgeMarker = L.marker([badgeLat, badgeLon], {
          interactive: false,
          zIndexOffset: 900,
          icon: L.divIcon({
            className: styles.deviationBadgeShell,
            html: `<span class="${styles.deviationBadge}">${escapeHtml(badgeText)}</span>`,
            iconSize: [58, 20],
            iconAnchor: [29, 10],
          }),
        });
        layersRef.current.push(badgeMarker);

        const syncBadgeVisibility = () => {
          const spanPx = map.latLngToContainerPoint(position).distanceTo(map.latLngToContainerPoint(nearestRouteLatLng));
          const shouldShow = spanPx >= 64;
          if (shouldShow && !map.hasLayer(badgeMarker)) {
            badgeMarker.addTo(map);
          } else if (!shouldShow && map.hasLayer(badgeMarker)) {
            badgeMarker.remove();
          }
        };
        syncBadgeVisibility();
        map.on("zoomend", syncBadgeVisibility);
        cleanupZoomSync = () => map.off("zoomend", syncBadgeVisibility);
      }
    });
    return () => {
      cancelled = true;
      cleanupZoomSync?.();
    };
  }, [corridorRadiusMeters, deviationMeters, deviationSegmentLabel, flightTrackSegments, isActiveIncident, latitude, longitude, markerKind, nearestLat, nearestLon, plannedRoute, plannedRouteLabel, ready, resolvedBadge, resolvedLabel, resolvedSize, sampleTimestamp, uavCode]);

  const recorded3DSegments = (flightTrackSegments ?? []).map(segment =>
    segment
      .filter(point => hasValidCoordinates(point.latitude, point.longitude))
      .map(point => ({ latitude: point.latitude!, longitude: point.longitude! })),
  ).filter(segment => segment.length > 0);
  const planned3D = (plannedRoute ?? [])
    .filter(point => hasValidCoordinates(point.latitude, point.longitude))
    .map((point, idx) => ({ latitude: point.latitude, longitude: point.longitude, sequenceOrder: point.sequenceOrder ?? idx + 1 }));

  return <div className={styles.mapFrame}>
    <div className={`${styles.mapStage} ${sizeClass} mission-map-3d-wrap`}>
      {mode === "2d" ? (
        <div ref={containerRef} className={styles.mapCanvas} />
      ) : (
        <PortalMap3D
          className={styles.mapCanvas}
          plannedRoute={planned3D}
          recordedSegments={recorded3DSegments}
          markers={[{ latitude, longitude, color: "#dc2626", text: resolvedBadge, tooltip: resolvedLabel }]}
          fitKey={`${latitude},${longitude}:${planned3D.length}:${recorded3DSegments.length}`}
          compact={resolvedSize === "compact"}
        />
      )}
      <div className="map-toolbar-3d" role="group" aria-label="Map view mode">
        <div className="map-mode-toggle">
          <button type="button" aria-pressed={mode === "2d"} onClick={() => setMode("2d")}>2D</button>
          <button type="button" aria-pressed={mode === "3d"} onClick={() => setMode("3d")}>3D</button>
        </div>
      </div>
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
