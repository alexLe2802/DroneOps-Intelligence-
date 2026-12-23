"use client";

import { useEffect, useRef, useState } from "react";
import type * as Leaflet from "leaflet";
import type { Map as MaplibreMap, Marker as MaplibreMarker } from "maplibre-gl";
import { setUserLocation } from "@/lib/maps/map-layers";

const GEOLOCATION_OPTIONS: PositionOptions = { enableHighAccuracy: true, maximumAge: 30000, timeout: 15000 };

function geolocationErrorMessage(code: number): string {
  return code === 1
    ? "Allow location access to show your position."
    : code === 3
      ? "Location request timed out."
      : "Unable to determine your location.";
}

export function MissionLocation({ map, hasWaypoints }: { map: Leaflet.Map; hasWaypoints: boolean }) {
  const [request, setRequest] = useState(0);
  const [status, setStatus] = useState("");
  const [position, setPosition] = useState<GeolocationCoordinates | null>(null);

  const focusOnResult = useRef(!hasWaypoints);
  useEffect(() => {
    if (hasWaypoints) focusOnResult.current = false;
    const cancelFocus = () => { focusOnResult.current = false; };
    map.on("movestart zoomstart click", cancelFocus);
    return () => { map.off("movestart zoomstart click", cancelFocus); };
  }, [map, hasWaypoints]);

  useEffect(() => {
    let active = true;
    if (!navigator.geolocation) return;
    const locate = () => navigator.geolocation.getCurrentPosition(result => {
      if (!active) return;
      setPosition(result.coords);
      if (focusOnResult.current) map.setView([result.coords.latitude, result.coords.longitude], 16, { animate: false });
      setStatus("");
    }, error => {
      if (!active) return;
      setPosition(null);
      setStatus(geolocationErrorMessage(error.code));
    }, GEOLOCATION_OPTIONS);
    if (request > 0) locate();
    else navigator.permissions?.query({ name: "geolocation" }).then(permission => {
      if (active && permission.state === "granted") locate();
    }).catch(() => { /* The location button also works without the Permissions API. */ });
    const deactivate = () => { active = false; };
    map.once("unload", deactivate);
    return () => { deactivate(); map.off("unload", deactivate); };
  }, [request, map]);

  useEffect(() => {
    if (!position) return;
    let active = true;
    let group: Leaflet.LayerGroup | undefined;
    void import("leaflet").then(({ default: L }) => {
      if (!active) return;
      const point: Leaflet.LatLngTuple = [position.latitude, position.longitude];
      const accuracy = L.circle(point, { radius: position.accuracy, color: "#1977bf", weight: 1, fillOpacity: .12, interactive: false });
      const marker = L.circleMarker(point, { radius: 7, color: "#fff", fillColor: "#1977bf", fillOpacity: 1, weight: 2, interactive: false });
      marker.bindTooltip(`Your location · ±${Math.round(position.accuracy)} m`, { permanent: true, direction: "top" });
      group = L.layerGroup([accuracy, marker]).addTo(map);
    });
    return () => { active = false; group?.remove(); };
  }, [map, position]);

  return <div className="mission-location">
    <button type="button" disabled={status === "Locating…"} onClick={() => {
      if (!navigator.geolocation) {
        setStatus("Location is unavailable in this browser.");
        return;
      }
      focusOnResult.current = true;
      setStatus("Locating…");
      setPosition(null);
      setRequest(value => value + 1);
    }}>Show your location</button>
    <span role="status">{status}</span>
  </div>;
}

export function MissionLocation3D({ map, hasWaypoints }: { map: MaplibreMap; hasWaypoints: boolean }) {
  const [request, setRequest] = useState(0);
  const [status, setStatus] = useState("");
  const [position, setPosition] = useState<GeolocationCoordinates | null>(null);

  const focusOnResult = useRef(!hasWaypoints);
  useEffect(() => {
    if (hasWaypoints) focusOnResult.current = false;
    const cancelFocus = () => { focusOnResult.current = false; };
    map.on("dragstart", cancelFocus);
    map.on("zoomstart", cancelFocus);
    map.on("rotatestart", cancelFocus);
    map.on("pitchstart", cancelFocus);
    map.on("click", cancelFocus);
    return () => {
      map.off("dragstart", cancelFocus);
      map.off("zoomstart", cancelFocus);
      map.off("rotatestart", cancelFocus);
      map.off("pitchstart", cancelFocus);
      map.off("click", cancelFocus);
    };
  }, [map, hasWaypoints]);

  useEffect(() => {
    let active = true;
    if (!navigator.geolocation) return;
    const locate = () => navigator.geolocation.getCurrentPosition(result => {
      if (!active) return;
      setPosition(result.coords);
      if (focusOnResult.current) {
        map.easeTo({ center: [result.coords.longitude, result.coords.latitude], zoom: 16, duration: 0 });
      }
      setStatus("");
    }, error => {
      if (!active) return;
      setPosition(null);
      setStatus(geolocationErrorMessage(error.code));
    }, GEOLOCATION_OPTIONS);
    if (request > 0) locate();
    else navigator.permissions?.query({ name: "geolocation" }).then(permission => {
      if (active && permission.state === "granted") locate();
    }).catch(() => { /* The location button also works without the Permissions API. */ });
    return () => { active = false; };
  }, [request, map]);

  useEffect(() => {
    const castMap = map as unknown as Parameters<typeof setUserLocation>[0];
    if (!position) {
      try {
        if (map.getStyle()) setUserLocation(castMap, null);
      } catch { /* map may already be torn down */ }
      return;
    }
    let active = true;
    let marker: MaplibreMarker | undefined;
    try {
      setUserLocation(castMap, { latitude: position.latitude, longitude: position.longitude }, position.accuracy);
    } catch { /* map may already be torn down */ }
    void import("maplibre-gl").then(({ Marker }) => {
      if (!active) return;
      const el = document.createElement("div");
      el.className = "user-location-marker";
      const tooltip = document.createElement("span");
      tooltip.className = "user-location-tooltip";
      tooltip.textContent = `Your location · ±${Math.round(position.accuracy)} m`;
      const dot = document.createElement("span");
      dot.className = "user-location-dot";
      el.append(tooltip, dot);
      marker = new Marker({ element: el, anchor: "center" })
        .setLngLat([position.longitude, position.latitude])
        .addTo(map);
    });
    return () => {
      active = false;
      marker?.remove();
      try {
        if (map.getStyle()) setUserLocation(castMap, null);
      } catch { /* map may already be torn down */ }
    };
  }, [map, position]);

  return <div className="mission-location">
    <button type="button" disabled={status === "Locating…"} onClick={() => {
      if (!navigator.geolocation) {
        setStatus("Location is unavailable in this browser.");
        return;
      }
      focusOnResult.current = true;
      setStatus("Locating…");
      setPosition(null);
      setRequest(value => value + 1);
    }}>Show your location</button>
    <span role="status">{status}</span>
  </div>;
}
