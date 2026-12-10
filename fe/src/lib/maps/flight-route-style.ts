import type * as Leaflet from "leaflet";

export const plannedRouteStyle = { color: "#1754a1", weight: 4, opacity: 0.95, dashArray: "8 6" };
export const recordedTrackStyle = { color: "#d97706", weight: 4, opacity: 0.95 };

export function waypointIcon(L: typeof Leaflet, number: number, flagged = false) {
  return L.divIcon({
    className: "waypoint-marker-shell",
    html: `<span class="waypoint-marker"${flagged ? ' style="background:#ef3340;border-color:#ef3340"' : ""}><b>${number}</b></span>`,
    iconSize: [28, 28],
    iconAnchor: [14, 28],
  });
}
