/**
 * Terrain utilities for MapLibre GL JS.
 *
 * Uses AWS Terrain Tiles (Terrarium encoding) — free, no API key required.
 * Terrain exaggeration is fixed at 1× for mission planning accuracy.
 *
 * IMPORTANT: 3D terrain visualisation does NOT detect obstacles like power
 * lines, furniture, or newly erected structures. Building heights from vector
 * tiles are estimates. Always cross-check against site surveys.
 */

export const TERRAIN_SOURCE_ID = "droneops-terrain-dem";
export const HILLSHADE_SOURCE_ID = "droneops-hillshade-dem";
export const HILLSHADE_LAYER_ID = "droneops-hillshade";

export const TERRAIN_SOURCE_CONFIG = {
  type: "raster-dem" as const,
  tiles: [
    "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png",
  ],
  encoding: "terrarium" as const,
  tileSize: 256,
  maxzoom: 15,
};

/** Terrain exaggeration 1× — no distortion in planning view. */
export const TERRAIN_EXAGGERATION = 1.0;

/**
 * Add the DEM raster source to the map if it does not already exist.
 * Safe to call multiple times.
 */
export function addTerrainSource(map: { getSource: (id: string) => unknown; addSource: (id: string, source: import("maplibre-gl").SourceSpecification) => void }): void {
  if (!map.getSource(TERRAIN_SOURCE_ID)) {
    map.addSource(TERRAIN_SOURCE_ID, TERRAIN_SOURCE_CONFIG);
  }
}

/**
 * Enable 3D terrain rendering on the map.
 * Adds the DEM source if needed and sets terrain with 1× exaggeration.
 */
export function enableTerrain(map: {
  getSource: (id: string) => unknown;
  addSource: (id: string, source: import("maplibre-gl").SourceSpecification) => void;
  setTerrain: (spec: { source: string; exaggeration: number } | null) => void;
  getLayer: (id: string) => unknown;
  getStyle: () => { layers?: Array<{ id: string; type: string }> };
  addLayer: (layer: import("maplibre-gl").LayerSpecification, beforeId?: string) => void;
}): void {
  addTerrainSource(map);
  map.setTerrain({ source: TERRAIN_SOURCE_ID, exaggeration: TERRAIN_EXAGGERATION });
  // Separate DEM source for shading, as required by MapLibre when terrain is
  // also enabled. Shading makes real slopes visible without exaggerating height.
  if (!map.getSource(HILLSHADE_SOURCE_ID)) {
    map.addSource(HILLSHADE_SOURCE_ID, TERRAIN_SOURCE_CONFIG);
  }
  if (!map.getLayer(HILLSHADE_LAYER_ID)) {
    const beforeId = map.getStyle().layers?.find(layer => layer.type === "symbol" || layer.id.startsWith("droneops-"))?.id;
    map.addLayer({
      id: HILLSHADE_LAYER_ID,
      type: "hillshade",
      source: HILLSHADE_SOURCE_ID,
      paint: { "hillshade-exaggeration": 0.5 },
    }, beforeId);
  }
}

/** Disable terrain rendering — returns to flat 2D view. */
export function disableTerrain(map: { setTerrain: (spec: null) => void }): void {
  map.setTerrain(null);
}

/**
 * Query terrain elevation at a geographic point.
 * Returns null if terrain is not loaded or the point is out of coverage.
 */
export function queryElevation(
  map: { queryTerrainElevation?: (lngLat: { lng: number; lat: number }) => number | null },
  lng: number,
  lat: number,
): number | null {
  try {
    if (typeof map.queryTerrainElevation !== "function") return null;
    const elevation = map.queryTerrainElevation({ lng, lat });
    return typeof elevation === "number" && Number.isFinite(elevation) ? elevation : null;
  } catch {
    return null;
  }
}

/** Haversine distance in metres between two geographic points. */
export function haversineDistance(
  a: { longitude: number; latitude: number },
  b: { longitude: number; latitude: number },
): number {
  const r = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * r;
  const dLng = (b.longitude - a.longitude) * r;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.latitude * r) * Math.cos(b.latitude * r) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}

export interface TerrainSample {
  distance: number;
  terrainElevation: number | null;
  longitude: number;
  latitude: number;
}

/**
 * Sample terrain elevations along a polyline route.
 * Requires the terrain source to be loaded on the map.
 * Returns an array of {distance, terrainElevation, lng, lat} samples.
 */
export function sampleRouteElevations(
  map: { queryTerrainElevation?: (lngLat: { lng: number; lat: number }) => number | null },
  points: ReadonlyArray<{ longitude: number; latitude: number }>,
  samplesPerSegment = 8,
): TerrainSample[] {
  if (points.length < 2) return [];
  const result: TerrainSample[] = [];
  let cumDist = 0;

  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (i > 0) cumDist += haversineDistance(points[i - 1], p);

    result.push({
      distance: cumDist,
      terrainElevation: queryElevation(map, p.longitude, p.latitude),
      longitude: p.longitude,
      latitude: p.latitude,
    });

    if (i < points.length - 1) {
      const next = points[i + 1];
      const segDist = haversineDistance(p, next);
      for (let s = 1; s < samplesPerSegment; s++) {
        const t = s / samplesPerSegment;
        const lng = p.longitude + (next.longitude - p.longitude) * t;
        const lat = p.latitude + (next.latitude - p.latitude) * t;
        result.push({
          distance: cumDist + segDist * t,
          terrainElevation: queryElevation(map, lng, lat),
          longitude: lng,
          latitude: lat,
        });
      }
    }
  }
  return result;
}

export interface AddWaypointTerrainContext {
  pointElevation: number | null;
  segmentMaxElevation: number | null;
  homeElevation: number | null;
  previousElevation: number | null;
}

/**
 * Sample DEM elevation along the segment from `from` to `to` (inclusive)
 * and return the highest terrain elevation found along that flight leg.
 */
export function sampleSegmentMaxElevation(
  map: { queryTerrainElevation?: (lngLat: { lng: number; lat: number }) => number | null },
  from: { longitude: number; latitude: number },
  to: { longitude: number; latitude: number },
  steps = 24,
): number | null {
  let maxElevation: number | null = null;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const lng = from.longitude + (to.longitude - from.longitude) * t;
    const lat = from.latitude + (to.latitude - from.latitude) * t;
    const value = queryElevation(map, lng, lat);
    if (value !== null && (maxElevation === null || value > maxElevation)) {
      maxElevation = value;
    }
  }
  return maxElevation;
}

/**
 * Compute default altitude (+20 m clearance above terrain / peak along the incoming segment)
 * and optional altitude bump for the previous waypoint when a valley-to-valley leg crosses
 * a higher ridge in between.
 */
export function computeTerrainAwareAltitude(options: {
  altitudeReference: string;
  automaticFlight: boolean;
  maxAltitudeMeters: number;
  terrain?: AddWaypointTerrainContext | null;
  previousAltitude?: number | null;
}): { altitude: number; raisePreviousTo?: number } {
  const DEFAULT_CLEARANCE = 20;
  const clamp = (value: number) => {
    const rounded = Math.round(value * 10) / 10;
    return options.automaticFlight
      ? Math.min(options.maxAltitudeMeters, Math.max(10.1, rounded))
      : Math.max(0.1, rounded);
  };

  const t = options.terrain;
  const pointEl = t?.pointElevation ?? null;
  const segMax = t?.segmentMaxElevation ?? null;
  const peakEl = pointEl !== null && segMax !== null
    ? Math.max(pointEl, segMax)
    : segMax ?? pointEl;

  if (peakEl === null) {
    return { altitude: clamp(DEFAULT_CLEARANCE) };
  }

  const targetMsl = peakEl + DEFAULT_CLEARANCE;
  const ref = options.altitudeReference.trim().toLowerCase();

  if (ref === "msl") {
    const altitude = clamp(targetMsl);
    const raisePreviousTo =
      typeof options.previousAltitude === "number" && Number.isFinite(options.previousAltitude) && options.previousAltitude < altitude
        ? altitude
        : undefined;
    return { altitude, raisePreviousTo };
  }

  if (ref === "agl") {
    const basePoint = pointEl ?? peakEl;
    const altitude = clamp(Math.max(DEFAULT_CLEARANCE, targetMsl - basePoint));
    let raisePreviousTo: number | undefined;
    if (
      typeof options.previousAltitude === "number" &&
      Number.isFinite(options.previousAltitude) &&
      t?.previousElevation != null
    ) {
      const neededPrev = clamp(targetMsl - t.previousElevation);
      if (neededPrev > options.previousAltitude) raisePreviousTo = neededPrev;
    }
    return { altitude, raisePreviousTo };
  }

  // Relative (or unspecified, previewed relative to WP1)
  const homeEl = t?.homeElevation ?? pointEl ?? peakEl;
  const altitude = clamp(Math.max(DEFAULT_CLEARANCE, targetMsl - homeEl));
  let raisePreviousTo: number | undefined;
  if (typeof options.previousAltitude === "number" && Number.isFinite(options.previousAltitude)) {
    const neededPrev = clamp(targetMsl - homeEl);
    if (neededPrev > options.previousAltitude) raisePreviousTo = neededPrev;
  }
  return { altitude, raisePreviousTo };
}

/**
 * Convert waypoint altitude values when switching between altitude references
 * (AGL, MSL, Relative / takeoff reference) using sampled DEM terrain elevations.
 * Keeps the physical MSL flight path unchanged when DEM data is available.
 */
export function convertWaypointAltitudes<T extends { altitude?: number | null }>(
  waypoints: readonly T[],
  fromReference: string,
  toReference: string,
  terrainElevations: readonly (number | null | undefined)[],
): T[] {
  const norm = (value: string) => {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "msl") return "msl";
    if (trimmed === "agl") return "agl";
    return "relative";
  };
  const from = norm(fromReference);
  const to = norm(toReference);
  if (from === to || waypoints.length === 0) return [...waypoints];

  const homeTerrain = terrainElevations[0];
  const hasHome = typeof homeTerrain === "number" && Number.isFinite(homeTerrain);

  return waypoints.map((wp, index) => {
    const alt = wp.altitude;
    if (typeof alt !== "number" || !Number.isFinite(alt)) return wp;
    const terrainAtWp = terrainElevations[index];
    const hasPoint = typeof terrainAtWp === "number" && Number.isFinite(terrainAtWp);

    let msl: number | null = null;
    if (from === "msl") msl = alt;
    else if (from === "agl" && hasPoint) msl = terrainAtWp + alt;
    else if (from === "relative" && hasHome) msl = homeTerrain + alt;
    if (msl === null) return wp;

    let converted: number | null = null;
    if (to === "msl") converted = msl;
    else if (to === "agl" && hasPoint) converted = msl - terrainAtWp;
    else if (to === "relative" && hasHome) converted = msl - homeTerrain;
    if (converted === null || !Number.isFinite(converted)) return wp;

    return { ...wp, altitude: Math.round(converted * 10) / 10 };
  });
}
