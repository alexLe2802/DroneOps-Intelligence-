"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { addBasemap } from "@/lib/maps/basemap";
import type * as Leaflet from "leaflet";
import type { GeofenceCoordinate } from "@/lib/portal/types";

const PortalMap3D = dynamic(() => import("@/lib/maps/portal-map-3d"), { ssr: false });

export default function GeofenceMap({ coordinates, editable, onChange }: {
  coordinates: GeofenceCoordinate[]; editable: boolean;
  onChange: (coordinates: GeofenceCoordinate[]) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<Leaflet.Map | null>(null);
  const layer = useRef<Leaflet.LayerGroup | null>(null);
  const values = useRef({ coordinates, editable, onChange });
  const fitted = useRef(false);
  const [mode, setMode] = useState<"2d" | "3d">("2d");
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { values.current = { coordinates, editable, onChange }; }, [coordinates, editable, onChange]);
  useEffect(() => {
    if (mode !== "2d") return;
    let cancelled = false;
    void import("leaflet").then(({ default: L }) => {
      if (cancelled || !container.current) return;
      const instance = L.map(container.current, { center: [10.849, 106.7725], zoom: 12 });
      map.current = instance;
      addBasemap(L, instance, () => setError("Basemap unavailable. You can still enter coordinates below."), () => setError(""));
      layer.current = L.layerGroup().addTo(instance);
      instance.on("click", event => {
        const current = values.current;
        if (current.editable) current.onChange([...current.coordinates, { latitude: Number(event.latlng.lat.toFixed(6)), longitude: Number(event.latlng.lng.toFixed(6)) }]);
      });
      setReady(true);
    }).catch(() => setError("Map unavailable. Use the coordinate fields below."));
    return () => { cancelled = true; map.current?.remove(); map.current = null; setReady(false); fitted.current = false; };
  }, [mode]);
  useEffect(() => {
    let cancelled = false;
    void import("leaflet").then(({ default: L }) => {
      if (cancelled || !ready || !map.current || !layer.current) return;
      layer.current.clearLayers();
      const valid = coordinates.every(p => Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && Math.abs(p.latitude) <= 90 && Math.abs(p.longitude) <= 180);
      if (!valid) return;
      const points = coordinates.map(p => [p.latitude, p.longitude] as Leaflet.LatLngTuple);
      if (points.length >= 3) L.polygon(points, { color: "#1754a1", fillOpacity: .2 }).addTo(layer.current);
      else if (points.length > 1) L.polyline(points, { color: "#1754a1" }).addTo(layer.current);
      points.forEach((point, index) => {
        const marker = L.marker(point, { draggable: editable, icon: L.divIcon({ className: "waypoint-marker-shell", html: `<span class="waypoint-marker"><b>${index + 1}</b></span>`, iconSize: [28, 28], iconAnchor: [14, 28] }) }).addTo(layer.current!);
        marker.on("dragend", () => {
          const position = marker.getLatLng();
          const current = values.current;
          current.onChange(current.coordinates.map((p, i) => i === index ? { latitude: Number(position.lat.toFixed(6)), longitude: Number(position.lng.toFixed(6)) } : p));
        });
      });
      if (!fitted.current && points.length) { map.current.fitBounds(L.latLngBounds(points), { padding: [30, 30], maxZoom: 15 }); fitted.current = true; }
    });
    return () => { cancelled = true; };
  }, [coordinates, editable, ready]);
  return <div className="mission-map-wrap mission-map-3d-wrap">
    {mode === "2d" ? (
      <div ref={container} className="mission-map" />
    ) : (
      <PortalMap3D
        className="mission-map"
        polygon={coordinates}
        editablePolygon={editable}
        onMapClick={(lng, lat) => {
          if (editable) onChange([...coordinates, { latitude: Number(lat.toFixed(6)), longitude: Number(lng.toFixed(6)) }]);
        }}
        onPolygonVertexDrag={(index, lng, lat) => {
          if (editable) onChange(coordinates.map((p, i) => i === index ? { latitude: lat, longitude: lng } : p));
        }}
        fitKey={`geofence:${coordinates.length}`}
      />
    )}
    <div className="map-toolbar-3d" role="group" aria-label="Map view mode">
      <div className="map-mode-toggle">
        <button type="button" aria-pressed={mode === "2d"} onClick={() => setMode("2d")}>2D</button>
        <button type="button" aria-pressed={mode === "3d"} onClick={() => setMode("3d")}>3D</button>
      </div>
    </div>
    <div className="map-hint">{editable ? "" : "AIRSPACE BOUNDARY · "}{coordinates.length} VERTICES</div>{error && <p className="mission-map-error" role="alert">{error}</p>}
  </div>;
}
