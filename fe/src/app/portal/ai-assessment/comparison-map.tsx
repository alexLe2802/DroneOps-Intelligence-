"use client";

import { useEffect, useRef } from "react";
import { addBasemap } from "@/lib/maps/basemap";
import { plannedRouteStyle, recordedTrackStyle } from "@/lib/maps/flight-route-style";
import styles from "./assessment.module.css";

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

  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    if (!points.length) return;

    void import("leaflet").then(({ default: L }) => {
      if (disposed || !host.current) return;
      const map = L.map(host.current);
      addBasemap(L, map, () => {}, () => {}, "bottomright");

      const latLngs = points.map(p => [p.latitude, p.longitude] as [number, number]);
      L.polyline(latLngs, {
        color,
        weight: 3.5,
        opacity: 0.95,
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
  }, [color, points]);

  return (
    <section className={styles.overlayMap}>
      <header className={styles.mapCardHeader}>
        <span className={swatchClass}><i aria-hidden="true" /> {eyebrow}</span>
        <strong>{title}</strong>
        <small>{meta}</small>
      </header>
      {points.length > 0 ? (
        <div ref={host} className={styles.mapCanvas} aria-label={`${eyebrow}: ${title}`} />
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
