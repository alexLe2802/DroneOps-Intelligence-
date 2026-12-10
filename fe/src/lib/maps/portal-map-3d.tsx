"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Map as MaplibreMap, Marker as MaplibreMarker, MapMouseEvent } from "maplibre-gl";
import { droneOpsMapStyle, MAP_CENTER, MAP_ZOOM } from "@/lib/maps/style";
import { enableTerrain, TERRAIN_SOURCE_ID } from "@/lib/maps/terrain";
import { add3DBuildings, setGeofences } from "@/lib/maps/map-layers";
import { plannedRouteStyle, recordedTrackStyle } from "@/lib/maps/flight-route-style";
import MapToolbar from "@/lib/maps/map-toolbar";
import CompassControl from "@/lib/maps/compass-control";
import type { Geofence } from "@/lib/portal/types";

const SATELLITE_SOURCE_ID = "esri-satellite";
const SATELLITE_LAYER_ID = "esri-satellite-layer";
const PLANNED_SOURCE_ID = "portal-3d-planned";
const PLANNED_LAYER_ID = "portal-3d-planned-line";
const RECORDED_SOURCE_ID = "portal-3d-recorded";
const RECORDED_LAYER_ID = "portal-3d-recorded-line";
const CUSTOM_LINE_SOURCE_ID = "portal-3d-custom-line";
const CUSTOM_LINE_LAYER_ID = "portal-3d-custom-line-layer";
const POLY_SOURCE_ID = "portal-3d-poly";
const POLY_FILL_LAYER_ID = "portal-3d-poly-fill";
const POLY_LINE_LAYER_ID = "portal-3d-poly-line";

export type PortalMapPoint = { latitude: number; longitude: number };

export interface PortalMap3DProps {
  className?: string;
  geofences?: Geofence[];
  plannedRoute?: Array<PortalMapPoint & { label?: string; actionType?: string | null; sequenceOrder?: number }>;
  recordedSegments?: PortalMapPoint[][];
  customLine?: { coordinates: PortalMapPoint[]; color: string; dashed?: boolean };
  dronePosition?: (PortalMapPoint & { label?: string; state?: string }) | null;
  markers?: Array<PortalMapPoint & { color: string; text?: string; tooltip?: string }>;
  polygon?: PortalMapPoint[];
  editablePolygon?: boolean;
  onMapClick?: (longitude: number, latitude: number) => void;
  onPolygonVertexDrag?: (index: number, longitude: number, latitude: number) => void;
  fitKey?: string;
  compact?: boolean;
}

const isValidCoord = (p: PortalMapPoint) =>
  Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && Math.abs(p.latitude) <= 90 && Math.abs(p.longitude) <= 180;

export default function PortalMap3D({
  className = "mission-map",
  geofences,
  plannedRoute,
  recordedSegments,
  customLine,
  dronePosition,
  markers,
  polygon,
  editablePolygon = false,
  onMapClick,
  onPolygonVertexDrag,
  fitKey = "",
  compact = false,
}: PortalMap3DProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MaplibreMap | null>(null);
  const markersRef = useRef<MaplibreMarker[]>([]);
  const fittedKeyRef = useRef<string | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [satellite, setSatellite] = useState(false);
  const [bearing, setBearing] = useState(0);
  const [pitch, setPitch] = useState(55);
  const [error, setError] = useState("");

  const satelliteRef = useRef(satellite);
  const onMapClickRef = useRef(onMapClick);
  const onPolygonVertexDragRef = useRef(onPolygonVertexDrag);
  useEffect(() => { satelliteRef.current = satellite; }, [satellite]);
  useEffect(() => { onMapClickRef.current = onMapClick; }, [onMapClick]);
  useEffect(() => { onPolygonVertexDragRef.current = onPolygonVertexDrag; }, [onPolygonVertexDrag]);

  useEffect(() => {
    if (!containerRef.current) return;
    let cancelled = false;
    let observer: ResizeObserver | undefined;
    void import("maplibre-gl").then(({ Map, NavigationControl, ScaleControl, setWorkerUrl }) => {
      if (cancelled || !containerRef.current) return;
      setWorkerUrl("/maplibre-gl-worker.mjs");
      const map = new Map({
        container: containerRef.current,
        style: droneOpsMapStyle(),
        center: MAP_CENTER,
        zoom: MAP_ZOOM,
        pitch: 55,
        maxPitch: 89,
        bearing: 0,
        attributionControl: { compact: true },
      });
      mapRef.current = map;
      map.on("move", () => {
        setBearing(map.getBearing());
        setPitch(map.getPitch());
      });
      map.on("error", event => {
        if (cancelled) return;
        if (("sourceId" in event && event.sourceId === TERRAIN_SOURCE_ID) || String(event.error?.message).includes("elevation-tiles-prod")) {
          return;
        }
        setError(event.error?.message ?? "3D map could not be loaded.");
      });
      map.addControl(new NavigationControl({ showCompass: false, showZoom: true }), "bottom-left");
      if (!compact) map.addControl(new ScaleControl({ maxWidth: 140, unit: "metric" }), "bottom-right");
      map.on("load", () => {
        if (cancelled) return;
        if (!map.getSource(SATELLITE_SOURCE_ID)) {
          map.addSource(SATELLITE_SOURCE_ID, {
            type: "raster",
            tiles: ["https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"],
            tileSize: 256,
            maxzoom: 19,
            attribution: "Imagery &copy; Esri",
          });
        }
        if (!map.getLayer(SATELLITE_LAYER_ID)) {
          const firstSymbol = map.getStyle()?.layers?.find(layer => layer.type === "symbol")?.id;
          map.addLayer(
            {
              id: SATELLITE_LAYER_ID,
              type: "raster",
              source: SATELLITE_SOURCE_ID,
              layout: { visibility: satelliteRef.current ? "visible" : "none" },
            },
            firstSymbol,
          );
        }
        enableTerrain(map);
        add3DBuildings(map as unknown as Parameters<typeof add3DBuildings>[0]);
        setMapReady(true);
        setError("");
      });
      map.on("click", (event: MapMouseEvent) => {
        const target = event.originalEvent.target as HTMLElement;
        if (target.closest(".waypoint-marker-shell") || target.closest(".portal-3d-marker")) return;
        onMapClickRef.current?.(event.lngLat.lng, event.lngLat.lat);
      });
      observer = new ResizeObserver(() => map.resize());
      observer.observe(containerRef.current);
    }).catch(reason => {
      if (!cancelled) setError(reason instanceof Error ? reason.message : "3D map could not be loaded.");
    });

    return () => {
      cancelled = true;
      observer?.disconnect();
      markersRef.current.forEach(m => m.remove());
      markersRef.current = [];
      mapRef.current?.remove();
      mapRef.current = null;
      fittedKeyRef.current = null;
      setMapReady(false);
    };
  }, [compact]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !map.getLayer(SATELLITE_LAYER_ID)) return;
    map.setLayoutProperty(SATELLITE_LAYER_ID, "visibility", satellite ? "visible" : "none");
  }, [satellite, mapReady]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !geofences) return;
    setGeofences(map as unknown as Parameters<typeof setGeofences>[0], geofences);
  }, [geofences, mapReady]);

  const collectAllPoints = useCallback((): [number, number][] => {
    const all: [number, number][] = [];
    for (const p of plannedRoute ?? []) if (isValidCoord(p)) all.push([p.longitude, p.latitude]);
    for (const seg of recordedSegments ?? []) for (const p of seg) if (isValidCoord(p)) all.push([p.longitude, p.latitude]);
    for (const p of customLine?.coordinates ?? []) if (isValidCoord(p)) all.push([p.longitude, p.latitude]);
    if (dronePosition && isValidCoord(dronePosition)) all.push([dronePosition.longitude, dronePosition.latitude]);
    for (const m of markers ?? []) if (isValidCoord(m)) all.push([m.longitude, m.latitude]);
    for (const p of polygon ?? []) if (isValidCoord(p)) all.push([p.longitude, p.latitude]);
    return all;
  }, [customLine, dronePosition, markers, plannedRoute, polygon, recordedSegments]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    let cancelled = false;

    const upsertGeoJsonLine = (
      sourceId: string,
      layerId: string,
      features: GeoJSON.Feature<GeoJSON.LineString>[],
      color: string,
      dashed: boolean,
    ) => {
      const data: GeoJSON.FeatureCollection = { type: "FeatureCollection", features };
      const existing = map.getSource(sourceId) as { setData: (d: GeoJSON.FeatureCollection) => void } | undefined;
      if (existing) {
        existing.setData(data);
      } else {
        map.addSource(sourceId, { type: "geojson", data });
        map.addLayer({
          id: layerId,
          type: "line",
          source: sourceId,
          layout: { "line-join": "round", "line-cap": "round" },
          paint: {
            "line-color": color,
            "line-width": 4,
            "line-opacity": 0.95,
            ...(dashed ? { "line-dasharray": [2.2, 1.6] } : {}),
          },
        });
      }
    };

    // Planned mission route: dashed blue
    const validPlanned = (plannedRoute ?? []).filter(isValidCoord);
    const plannedFeatures: GeoJSON.Feature<GeoJSON.LineString>[] = [];
    if (validPlanned.length >= 2) {
      const coords: [number, number][] = validPlanned.map(p => [p.longitude, p.latitude]);
      if (validPlanned.at(-1)?.actionType === "Return") coords.push(coords[0]);
      plannedFeatures.push({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: coords } });
    }
    upsertGeoJsonLine(PLANNED_SOURCE_ID, PLANNED_LAYER_ID, plannedFeatures, plannedRouteStyle.color, true);

    // Recorded actual flight track: solid orange
    const recordedFeatures: GeoJSON.Feature<GeoJSON.LineString>[] = [];
    for (const seg of recordedSegments ?? []) {
      const validSeg = seg.filter(isValidCoord);
      if (validSeg.length >= 2) {
        recordedFeatures.push({
          type: "Feature",
          properties: {},
          geometry: { type: "LineString", coordinates: validSeg.map(p => [p.longitude, p.latitude]) },
        });
      }
    }
    upsertGeoJsonLine(RECORDED_SOURCE_ID, RECORDED_LAYER_ID, recordedFeatures, recordedTrackStyle.color, false);

    // Custom single line (e.g., AI comparison map)
    const customFeatures: GeoJSON.Feature<GeoJSON.LineString>[] = [];
    const validCustom = (customLine?.coordinates ?? []).filter(isValidCoord);
    if (validCustom.length >= 2) {
      customFeatures.push({
        type: "Feature",
        properties: {},
        geometry: { type: "LineString", coordinates: validCustom.map(p => [p.longitude, p.latitude]) },
      });
    }
    upsertGeoJsonLine(CUSTOM_LINE_SOURCE_ID, CUSTOM_LINE_LAYER_ID, customFeatures, customLine?.color ?? plannedRouteStyle.color, Boolean(customLine?.dashed));

    // Polygon (for Geofence view/edit)
    const validPoly = (polygon ?? []).filter(isValidCoord);
    const polyFeatures: GeoJSON.Feature[] = [];
    if (validPoly.length >= 3) {
      const ring = validPoly.map(p => [p.longitude, p.latitude]);
      ring.push(ring[0]);
      polyFeatures.push({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ring] } });
    } else if (validPoly.length === 2) {
      polyFeatures.push({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: validPoly.map(p => [p.longitude, p.latitude]) } });
    }
    const polyData: GeoJSON.FeatureCollection = { type: "FeatureCollection", features: polyFeatures };
    const existingPoly = map.getSource(POLY_SOURCE_ID) as { setData: (d: GeoJSON.FeatureCollection) => void } | undefined;
    if (existingPoly) {
      existingPoly.setData(polyData);
    } else {
      map.addSource(POLY_SOURCE_ID, { type: "geojson", data: polyData });
      map.addLayer({ id: POLY_FILL_LAYER_ID, type: "fill", source: POLY_SOURCE_ID, filter: ["==", "$type", "Polygon"], paint: { "fill-color": "#1754a1", "fill-opacity": 0.22 } });
      map.addLayer({ id: POLY_LINE_LAYER_ID, type: "line", source: POLY_SOURCE_ID, paint: { "line-color": "#1754a1", "line-width": 2.5 } });
    }

    // Markers
    void import("maplibre-gl").then(({ Marker }) => {
      if (cancelled || mapRef.current !== map) return;
      markersRef.current.forEach(m => m.remove());
      markersRef.current = [];

      validPlanned.forEach((p, idx) => {
        const el = document.createElement("div");
        el.className = "waypoint-marker-shell";
        const span = document.createElement("span");
        span.className = "waypoint-marker";
        const b = document.createElement("b");
        b.textContent = String(p.sequenceOrder ?? idx + 1);
        span.appendChild(b);
        el.appendChild(span);
        if (p.label) el.title = p.label;
        markersRef.current.push(new Marker({ element: el, anchor: "bottom" }).setLngLat([p.longitude, p.latitude]).addTo(map));
      });

      const allRecorded = (recordedSegments ?? []).flat().filter(isValidCoord);
      if (allRecorded.length > 0) {
        const start = allRecorded[0];
        const end = allRecorded[allRecorded.length - 1];
        for (const [pt, color, title] of [[start, "#16a34a", "FLIGHT START"], [end, "#dc2626", "FLIGHT END"]] as const) {
          const dot = document.createElement("span");
          dot.className = "portal-3d-marker";
          dot.style.cssText = `display:block;width:14px;height:14px;border-radius:50%;background:${color};border:2.5px solid #fff;box-shadow:0 1px 6px #0008`;
          dot.title = title;
          markersRef.current.push(new Marker({ element: dot }).setLngLat([pt.longitude, pt.latitude]).addTo(map));
        }
      }

      if (dronePosition && isValidCoord(dronePosition)) {
        const uav = document.createElement("div");
        uav.className = "portal-3d-marker";
        uav.style.cssText = "width:22px;height:22px;border-radius:50%;background:#0284c7;border:3px solid #fff;box-shadow:0 0 0 4px rgba(2,132,199,.35);display:grid;place-items:center;color:#fff;font:700 10px Consolas,monospace";
        uav.textContent = "▲";
        if (dronePosition.label) uav.title = dronePosition.label;
        markersRef.current.push(new Marker({ element: uav }).setLngLat([dronePosition.longitude, dronePosition.latitude]).addTo(map));
      }

      for (const m of markers ?? []) {
        if (!isValidCoord(m)) continue;
        const el = document.createElement("span");
        el.className = "portal-3d-marker";
        el.style.cssText = `display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;border-radius:999px;background:${m.color};color:#fff;border:2px solid #fff;font:700 9px Consolas,monospace;box-shadow:0 2px 6px #0007`;
        if (m.text) el.textContent = m.text;
        if (m.tooltip) el.title = m.tooltip;
        markersRef.current.push(new Marker({ element: el }).setLngLat([m.longitude, m.latitude]).addTo(map));
      }

      validPoly.forEach((p, idx) => {
        const el = document.createElement("div");
        el.className = "waypoint-marker-shell";
        const span = document.createElement("span");
        span.className = "waypoint-marker";
        const b = document.createElement("b");
        b.textContent = String(idx + 1);
        span.appendChild(b);
        el.appendChild(span);
        const marker = new Marker({ element: el, anchor: "bottom", draggable: editablePolygon })
          .setLngLat([p.longitude, p.latitude])
          .addTo(map);
        if (editablePolygon) {
          marker.on("dragend", () => {
            const pos = marker.getLngLat();
            onPolygonVertexDragRef.current?.(idx, Number(pos.lng.toFixed(6)), Number(pos.lat.toFixed(6)));
          });
        }
        markersRef.current.push(marker);
      });

      const allPoints = collectAllPoints();
      const nextFitKey = editablePolygon ? "editable-initial" : `${fitKey}:${allPoints.length > 0 ? "data" : "empty"}`;
      if (allPoints.length > 0 && fittedKeyRef.current !== nextFitKey) {
        fittedKeyRef.current = nextFitKey;
        if (allPoints.length === 1) {
          map.easeTo({ center: allPoints[0], zoom: 15, duration: 0 });
        } else {
          const lngs = allPoints.map(p => p[0]);
          const lats = allPoints.map(p => p[1]);
          map.fitBounds([[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]], {
            padding: 44, maxZoom: 16, duration: 0,
          });
        }
      } else if (editablePolygon && fittedKeyRef.current === null) {
        fittedKeyRef.current = "editable-initial";
      }
    });

    return () => { cancelled = true; };
  }, [collectAllPoints, customLine, dronePosition, editablePolygon, fitKey, mapReady, markers, plannedRoute, polygon, recordedSegments]);

  const handleFit = useCallback(() => {
    const map = mapRef.current;
    const pts = collectAllPoints();
    if (!map || pts.length === 0) return;
    if (pts.length === 1) {
      map.easeTo({ center: pts[0], zoom: 15, duration: 400 });
      return;
    }
    const lngs = pts.map(p => p[0]);
    const lats = pts.map(p => p[1]);
    map.fitBounds([[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]], {
      padding: 44, maxZoom: 16, duration: 400,
    });
  }, [collectAllPoints]);

  const handleFullscreen = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen?.();
  }, []);

  return (
    <div className="mission-map-canvas-wrap portal-map-3d-host" ref={wrapRef}>
      <div ref={containerRef} className={className} />
      <MapToolbar
        mode="3d"
        showModeToggle={false}
        onModeChange={() => {}}
        satellite={satellite}
        onToggleSatellite={() => setSatellite(current => !current)}
        onResetNorth={() => mapRef.current?.easeTo({ bearing: 0, pitch: 55, duration: 400 })}
        onFitRoute={handleFit}
        onFullscreen={handleFullscreen}
        disabled={!mapReady}
      />
      {!compact && (
        <CompassControl
          bearing={bearing}
          pitch={pitch}
          disabled={!mapReady}
          onBearingChange={next => mapRef.current?.setBearing(next)}
          onPitchChange={next => mapRef.current?.setPitch(Math.min(89, Math.max(1, next)))}
          onResetNorth={() => mapRef.current?.easeTo({ bearing: 0, duration: 350 })}
        />
      )}
      {error && <div className="mission-map-error" role="alert">{error}</div>}
    </div>
  );
}
