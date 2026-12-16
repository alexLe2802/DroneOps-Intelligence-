"use client";

import { useEffect, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { addBasemap, MAX_MAP_ZOOM } from "@/lib/maps/basemap";
import type {
  SimulationIncident,
  SimulationPlannedWaypoint,
  SimulationScenarioResult,
  SimulationTrackPoint,
} from "@/lib/portal/types";

type MissionSimulationMapProps = {
  plannedWaypoints: SimulationPlannedWaypoint[];
  scenarios: SimulationScenarioResult[];
  activeScenarioKey: string;
  activeTrackPoint: SimulationTrackPoint | null;
  focusedIncident: SimulationIncident | null;
  windDirectionDeg: number;
  windSpeedMps: number;
};

export default function MissionSimulationMap({
  plannedWaypoints,
  scenarios,
  activeScenarioKey,
  activeTrackPoint,
  focusedIncident,
  windDirectionDeg,
  windSpeedMps,
}: MissionSimulationMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const routeLayerRef = useRef<L.LayerGroup | null>(null);
  const markerLayerRef = useRef<L.LayerGroup | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || mapRef.current) return;

    const map = L.map(el, {
      zoomControl: true,
      maxZoom: MAX_MAP_ZOOM,
    });
    addBasemap(L, map, () => {}, () => {});
    routeLayerRef.current = L.layerGroup().addTo(map);
    markerLayerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    const resizeTimer = window.setTimeout(() => map.invalidateSize(), 150);

    return () => {
      window.clearTimeout(resizeTimer);
      map.remove();
      mapRef.current = null;
      routeLayerRef.current = null;
      markerLayerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const layer = routeLayerRef.current;
    if (!map || !layer) return;

    layer.clearLayers();
    const boundsPts: L.LatLngExpression[] = [];

    if (plannedWaypoints.length > 0) {
      const plannedLatLngs: L.LatLngExpression[] = plannedWaypoints.map(w => [w.latitude, w.longitude]);
      plannedLatLngs.forEach(p => boundsPts.push(p));

      L.polyline(plannedLatLngs, {
        color: "#1754A1",
        weight: 3,
        dashArray: "8 6",
        opacity: 0.9,
      }).addTo(layer);

      plannedWaypoints.forEach(wp => {
        L.circleMarker([wp.latitude, wp.longitude], {
          radius: 5,
          color: "#003D7E",
          fillColor: "#FFFFFF",
          fillOpacity: 1,
          weight: 2,
        })
          .bindTooltip(`WP${wp.sequenceOrder} · ${wp.actionType} (${wp.altitudeMeters}m)`, { direction: "top" })
          .addTo(layer);
      });
    }

    scenarios.forEach(sc => {
      if (sc.track.length < 2) return;
      const isForecast = sc.scenarioKey === "forecast";
      const color = isForecast ? "#D97706" : "#7C3AED";
      const isActive = sc.scenarioKey === activeScenarioKey;
      const latLngs: L.LatLngExpression[] = sc.track.map(pt => [pt.latitude, pt.longitude]);
      latLngs.forEach(p => boundsPts.push(p));

      L.polyline(latLngs, {
        color,
        weight: isActive ? 3.5 : 2,
        opacity: isActive ? 0.95 : 0.55,
      })
        .bindTooltip(`${sc.label} (${sc.outcome})`)
        .addTo(layer);

      sc.incidents.forEach(inc => {
        if (!Number.isFinite(inc.latitude) || !Number.isFinite(inc.longitude) || (inc.latitude === 0 && inc.longitude === 0)) return;
        const critical = inc.severity === "Critical";
        L.circleMarker([inc.latitude, inc.longitude], {
          radius: critical ? 7 : 5,
          color: critical ? "#B91C1C" : "#B45309",
          fillColor: critical ? "#EF4444" : "#F59E0B",
          fillOpacity: 0.9,
          weight: 2,
        })
          .bindPopup(`<strong>${inc.type} (${inc.severity})</strong><br/>${inc.segmentLabel}<br/>${inc.message}`)
          .addTo(layer);
      });
    });

    if (boundsPts.length > 0) {
      map.fitBounds(L.latLngBounds(boundsPts), { padding: [36, 36], maxZoom: 18 });
      window.setTimeout(() => map.invalidateSize(), 120);
    }
  }, [plannedWaypoints, scenarios, activeScenarioKey]);

  useEffect(() => {
    const layer = markerLayerRef.current;
    if (!layer) return;
    layer.clearLayers();

    if (activeTrackPoint) {
      L.circleMarker([activeTrackPoint.latitude, activeTrackPoint.longitude], {
        radius: 8,
        color: "#0D1C2E",
        fillColor: "#0EA5E9",
        fillOpacity: 1,
        weight: 2.5,
      })
        .bindTooltip(
          `T+${Math.round(activeTrackPoint.timeSeconds)}s · ${activeTrackPoint.mode} · ${activeTrackPoint.batteryPercent}% batt`,
          { direction: "top" },
        )
        .addTo(layer);
    }
  }, [activeTrackPoint]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !focusedIncident) return;
    if (focusedIncident.latitude === 0 && focusedIncident.longitude === 0) return;
    map.setView([focusedIncident.latitude, focusedIncident.longitude], Math.max(map.getZoom(), 17), { animate: true });
  }, [focusedIncident]);

  // Arrow points in the direction wind is blowing TO (windDirectionDeg + 180)
  const blowToDeg = (windDirectionDeg + 180) % 360;

  return (
    <div style={{ position: "relative", width: "100%", height: "100%", minHeight: "340px" }}>
      <div ref={containerRef} style={{ width: "100%", height: "100%", minHeight: "340px", borderRadius: "10px", overflow: "hidden" }} />
      <div
        aria-label={`Wind ${windSpeedMps.toFixed(1)} meters per second from ${Math.round(windDirectionDeg)} degrees`}
        style={{
          position: "absolute",
          top: "10px",
          right: "10px",
          zIndex: 800,
          background: "rgba(255, 255, 255, 0.94)",
          border: "1px solid #CBD5E1",
          borderRadius: "8px",
          padding: "6px 10px",
          display: "flex",
          alignItems: "center",
          gap: "8px",
          fontSize: "12px",
          fontWeight: 600,
          color: "#0D1C2E",
          boxShadow: "0 2px 8px rgba(13, 28, 46, 0.12)",
        }}
      >
        <span
          aria-hidden="true"
          style={{
            display: "inline-flex",
            width: "22px",
            height: "22px",
            alignItems: "center",
            justifyContent: "center",
            borderRadius: "50%",
            background: "#EFF6FF",
            color: "#1754A1",
            transform: `rotate(${blowToDeg}deg)`,
          }}
        >
          ↑
        </span>
        <span>
          Wind {windSpeedMps.toFixed(1)} m/s · {Math.round(windDirectionDeg)}°
        </span>
      </div>
    </div>
  );
}
