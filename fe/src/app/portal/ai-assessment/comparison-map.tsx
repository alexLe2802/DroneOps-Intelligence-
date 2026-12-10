"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { addBasemap } from "@/lib/maps/basemap";
import { plannedRouteStyle, recordedTrackStyle } from "@/lib/maps/flight-route-style";
import styles from "./assessment.module.css";

const PortalMap3D = dynamic(() => import("@/lib/maps/portal-map-3d"), { ssr: false });

type Point = { latitude: number; longitude: number };

function SingleRouteMap({
  points,
  eyebrow,
  title,
  meta,
  color,
  swatchClass,
}: {
  points: Point[];
  eyebrow: string;
  title: string;
  meta: string;
  color: string;
  swatchClass: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<"2d" | "3d">("2d");
  const isPlanned = color === plannedRouteStyle.color;

  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    if (mode !== "2d" || !points.length) return;

    void import("leaflet").then(({ default: L }) => {
      if (disposed || !host.current) return;
      const map = L.map(host.current);
      addBasemap(L, map, () => {}, () => {}, "bottomright");

      const latLngs = points.map(p => [p.latitude, p.longitude] as [number, number]);
      L.polyline(latLngs, {
        color,
        weight: 3.5,
        opacity: 0.95,
        ...(isPlanned ? { dashArray: "8 6" } : {}),
      }).addTo(map);

      L.circleMarker(latLngs[0], { color: "#15803d", fillColor: "#22c55e", fillOpacity: 0.95, radius: 5.5 })
        .addTo(map)
        .bindTooltip("Start");
      const last = latLngs[latLngs.length - 1];
      L.circleMarker(last, { color: "#b42318", fillColor: "#ef4444", fillOpacity: 0.95, radius: 5.5 })
        .addTo(map)
        .bindTooltip("End");

      const bounds = L.latLngBounds(latLngs);
      const fit = () => {
        map.invalidateSize();
        if (bounds.isValid()) {
          map.fitBounds(bounds, { padding: [22, 22], maxZoom: 17 });
        }
      };
      fit();

      const observer = new ResizeObserver(() => fit());
      observer.observe(host.current);
      cleanup = () => {
        observer.disconnect();
        map.remove();
      };
    });

    return () => {
      disposed = true;
      cleanup();
    };
  }, [color, isPlanned, mode, points]);

  return (
    <section className={styles.overlayMap}>
      <header className={styles.mapCardHeader}>
        <span className={swatchClass}><i aria-hidden="true" /> {eyebrow}</span>
        <strong>{title}</strong>
        <small>{meta}</small>
      </header>
      {points.length > 0 ? (
        <div className="mission-map-3d-wrap">
          {mode === "2d" ? (
            <div ref={host} className={styles.mapCanvas} aria-label={`${eyebrow}: ${title}`} />
          ) : (
            <PortalMap3D
              className={styles.mapCanvas}
              customLine={{ coordinates: points, color, dashed: isPlanned }}
              markers={[
                { ...points[0], color: "#16a34a", tooltip: "Start" },
                { ...points[points.length - 1], color: "#dc2626", tooltip: "End" },
              ]}
              fitKey={`${title}:${points.length}`}
              compact
            />
          )}
          <div className="map-toolbar-3d" role="group" aria-label="Map view mode">
            <div className="map-mode-toggle">
              <button type="button" aria-pressed={mode === "2d"} onClick={() => setMode("2d")}>2D</button>
              <button type="button" aria-pressed={mode === "3d"} onClick={() => setMode("3d")}>3D</button>
            </div>
          </div>
        </div>
      ) : (
        <p className={styles.mapEmpty}>Route unavailable in this older assessment. Run a new assessment to capture track geometry.</p>
      )}
    </section>
  );
}

export default function ComparisonMap({
  planned,
  recorded,
  plannedLabel = "Assessed plan",
  recordedLabel = "Recorded flight",
  plannedMeta,
  recordedMeta,
}: {
  planned: Point[];
  recorded: Point[];
  plannedLabel?: string;
  recordedLabel?: string;
  plannedMeta?: string;
  recordedMeta?: string;
}) {
  return (
    <div className={styles.comparisonMaps}>
      <SingleRouteMap
        points={planned}
        eyebrow="Selected mission"
        title={plannedLabel}
        meta={plannedMeta ?? (planned.length ? `${planned.length} planned waypoints` : "Route not captured")}
        color={plannedRouteStyle.color}
        swatchClass={styles.legendPlanned}
      />
      <SingleRouteMap
        points={recorded}
        eyebrow="Compared flight"
        title={recordedLabel}
        meta={recordedMeta ?? (recorded.length ? `${recorded.length} GPS samples` : "Route not captured")}
        color={recordedTrackStyle.color}
        swatchClass={styles.legendRecorded}
      />
    </div>
  );
}
