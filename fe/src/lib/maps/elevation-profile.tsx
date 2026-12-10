"use client";

import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { MissionWaypoint } from "@/lib/portal/types";
import { haversineDistance, type TerrainSample } from "./terrain";

type NormalizedRef = "Relative" | "AGL" | "MSL" | "Unspecified";

function normalizeReference(value?: string | null): NormalizedRef {
  const trimmed = value?.trim().toLowerCase() ?? "";
  if (trimmed === "relative" || trimmed === "planned home") return "Relative";
  if (trimmed === "agl") return "AGL";
  if (trimmed === "msl") return "MSL";
  return "Unspecified";
}

function interpolateTerrain(samples: Array<TerrainSample & { terrainElevation: number }>, distance: number): number | null {
  if (samples.length === 0) return null;
  if (distance <= samples[0].distance) return samples[0].terrainElevation;
  const last = samples[samples.length - 1];
  if (distance >= last.distance) return last.terrainElevation;
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1];
    const curr = samples[i];
    if (distance <= curr.distance) {
      const span = curr.distance - prev.distance;
      if (span <= 0) return curr.terrainElevation;
      const ratio = (distance - prev.distance) / span;
      return prev.terrainElevation + (curr.terrainElevation - prev.terrainElevation) * ratio;
    }
  }
  return last.terrainElevation;
}

/** Pick a clean 1 / 2 / 5 * 10^n tick step so the Y axis always shows ~5 readable grid lines. */
function niceStep(range: number, targetTicks = 5): number {
  if (!Number.isFinite(range) || range <= 0) return 10;
  const rough = range / targetTicks;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rough)));
  const normalized = rough / magnitude;
  const factor = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return Math.max(1, factor * magnitude);
}

/**
 * Elevation profile chart — SVG cross-section view of the flight route
 * overlaid on terrain elevation (DEM MSL).
 *
 * Supports TradingView-style vertical interaction:
 *  - Drag the Y-axis vertically to zoom/scale altitude range (e.g. inspect 600m–700m).
 *  - Drag inside the chart vertically to pan up/down.
 *  - Double-click the Y-axis or click Reset to auto-fit.
 */
export default function ElevationProfile({
  waypoints,
  terrainSamples = [],
  altitudeReference = "",
  minSafeClearanceMeters = 0,
}: {
  waypoints: MissionWaypoint[];
  terrainSamples?: TerrainSample[];
  altitudeReference?: string | null;
  minSafeClearanceMeters?: number;
}) {
  const refMode = normalizeReference(altitudeReference);
  const [yWindow, setYWindow] = useState<{ min: number; max: number } | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const dragRef = useRef<{
    mode: "scale" | "pan";
    startY: number;
    startMin: number;
    startMax: number;
    plotHeightPx: number;
  } | null>(null);

  const profile = useMemo(() => {
    if (waypoints.length < 2) return null;

    const distances: number[] = [0];
    for (let i = 1; i < waypoints.length; i++) {
      distances.push(distances[i - 1] + haversineDistance(waypoints[i - 1], waypoints[i]));
    }
    const totalDistance = distances[distances.length - 1];
    if (totalDistance <= 0) return null;

    const terrainPoints = terrainSamples.filter(
      (s): s is TerrainSample & { terrainElevation: number } => s.terrainElevation != null,
    );
    const homeTerrain = interpolateTerrain(terrainPoints, 0);

    const flightPoints = waypoints.map((wp, i) => {
      const rawAltitude = typeof wp.altitude === "number" && Number.isFinite(wp.altitude) ? wp.altitude : null;
      const terrainAtWp = interpolateTerrain(terrainPoints, distances[i]);
      let plotAltitude = rawAltitude;
      let alignedToMsl = false;

      if (rawAltitude !== null) {
        if (refMode === "MSL") {
          plotAltitude = rawAltitude;
          alignedToMsl = terrainAtWp !== null;
        } else if ((refMode === "Relative" || refMode === "Unspecified") && homeTerrain !== null) {
          plotAltitude = homeTerrain + rawAltitude;
          alignedToMsl = true;
        } else if (refMode === "AGL" && terrainAtWp !== null) {
          plotAltitude = terrainAtWp + rawAltitude;
          alignedToMsl = true;
        }
      }

      const clearance = alignedToMsl && plotAltitude !== null && terrainAtWp !== null
        ? plotAltitude - terrainAtWp
        : null;

      return {
        distance: distances[i],
        rawAltitude,
        plotAltitude,
        terrainAtWp,
        clearance,
        alignedToMsl,
        label: `WP${i + 1}`,
        actionType: wp.actionType,
      };
    });

    const allAltitudes = flightPoints.flatMap(p => p.plotAltitude === null ? [] : [p.plotAltitude]);
    const allTerrain = terrainPoints.map(p => p.terrainElevation);
    const autoMin = Math.min(0, ...allAltitudes, ...allTerrain);
    const autoMax = Math.max(100, ...allAltitudes, ...allTerrain) * 1.15;

    const clearances = flightPoints.flatMap(p => p.clearance === null ? [] : [p.clearance]);
    // Also check clearance against every intermediate DEM terrain sample along each segment
    // so a valley-to-valley line crossing a ridge reports the true minimum clearance.
    for (let i = 0; i < flightPoints.length - 1; i++) {
      const a = flightPoints[i];
      const b = flightPoints[i + 1];
      if (!a.alignedToMsl || !b.alignedToMsl || a.plotAltitude === null || b.plotAltitude === null) continue;
      const segSpan = b.distance - a.distance;
      if (segSpan <= 0) continue;
      for (const sample of terrainPoints) {
        if (sample.distance < a.distance || sample.distance > b.distance) continue;
        const ratio = (sample.distance - a.distance) / segSpan;
        const flightAlt = a.plotAltitude + (b.plotAltitude - a.plotAltitude) * ratio;
        clearances.push(flightAlt - sample.terrainElevation);
      }
    }
    const minClearance = clearances.length > 0 ? Math.min(...clearances) : null;

    return { flightPoints, terrainPoints, totalDistance, autoMin, autoMax, homeTerrain, minClearance };
  }, [waypoints, terrainSamples, refMode]);

  if (!profile) return null;

  const { flightPoints, terrainPoints, totalDistance, autoMin, autoMax, homeTerrain, minClearance } = profile;
  const viewMin = yWindow ? yWindow.min : autoMin;
  const viewMax = yWindow ? yWindow.max : autoMax;
  const viewSpan = Math.max(10, viewMax - viewMin);

  const W = 720;
  const H = 185;
  const PAD_L = 52;
  const PAD_R = 14;
  const PAD_T = 18;
  const PAD_B = 28;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;

  const x = (d: number) => PAD_L + (d / totalDistance) * plotW;
  const y = (v: number) => PAD_T + plotH - ((v - viewMin) / viewSpan) * plotH;

  function zoomY(factor: number) {
    const center = (viewMin + viewMax) / 2;
    const nextSpan = Math.max(10, Math.min(10000, viewSpan * factor));
    setYWindow({ min: center - nextSpan / 2, max: center + nextSpan / 2 });
  }

  function startDrag(mode: "scale" | "pan", event: ReactPointerEvent<SVGElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    const rect = svgRef.current?.getBoundingClientRect();
    const plotHeightPx = rect ? Math.max(40, (rect.height * plotH) / H) : plotH;
    dragRef.current = {
      mode,
      startY: event.clientY,
      startMin: viewMin,
      startMax: viewMax,
      plotHeightPx,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveDrag(event: ReactPointerEvent<SVGElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    const dy = event.clientY - drag.startY;
    const startSpan = drag.startMax - drag.startMin;
    if (drag.mode === "scale") {
      // Dragging up expands (zooms in); dragging down compresses (zooms out) like TradingView price scale.
      const factor = Math.exp(dy * 0.012);
      const nextSpan = Math.max(10, Math.min(10000, startSpan * factor));
      const center = (drag.startMin + drag.startMax) / 2;
      setYWindow({ min: center - nextSpan / 2, max: center + nextSpan / 2 });
    } else {
      // Dragging up moves the view downward toward lower altitudes; dragging down reveals higher altitudes.
      const deltaMeters = (dy / drag.plotHeightPx) * startSpan;
      setYWindow({ min: drag.startMin + deltaMeters, max: drag.startMax + deltaMeters });
    }
  }

  function endDrag(event: ReactPointerEvent<SVGElement>) {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  let terrainPath = "";
  if (terrainPoints.length > 1) {
    terrainPath = `M${x(terrainPoints[0].distance)},${y(terrainPoints[0].terrainElevation)}`;
    for (let i = 1; i < terrainPoints.length; i++) {
      terrainPath += `L${x(terrainPoints[i].distance)},${y(terrainPoints[i].terrainElevation)}`;
    }
    const baseY = y(Math.min(viewMin, 0));
    terrainPath += `L${x(terrainPoints[terrainPoints.length - 1].distance)},${baseY}L${x(terrainPoints[0].distance)},${baseY}Z`;
  }

  const flightPath = flightPoints.map((p, index) => {
    if (p.plotAltitude === null) return "";
    const command = index > 0 && flightPoints[index - 1].plotAltitude !== null ? "L" : "M";
    return `${command}${x(p.distance)},${y(p.plotAltitude)}`;
  }).join("");

  const step = niceStep(viewSpan, 5);
  const gridLines: number[] = [];
  for (let v = Math.ceil(viewMin / step) * step; v <= viewMax + step * 0.001; v += step) {
    gridLines.push(Math.round(v * 100) / 100);
  }

  const refLabel =
    refMode === "Relative"
      ? homeTerrain !== null
        ? `Relative to WP1 (base ≈ ${homeTerrain.toFixed(0)}m MSL)`
        : "Relative to takeoff"
      : refMode === "AGL"
        ? "AGL (above ground)"
        : refMode === "MSL"
          ? "MSL (mean sea level)"
          : homeTerrain !== null
            ? `Relative to WP1 preview (base ≈ ${homeTerrain.toFixed(0)}m MSL)`
            : "Ref unspecified";

  const footerNote =
    refMode === "Unspecified"
      ? homeTerrain !== null
        ? `Terrain: DEM MSL. Altitude reference not set yet — previewing as Relative to WP1 (base ≈${homeTerrain.toFixed(0)}m MSL). Drag Y-axis to zoom or chart to pan vertically.`
        : "Terrain: MSL. Waypoints: Ref unspecified. Drag Y-axis to zoom or chart to pan vertically."
      : refMode === "Relative" && homeTerrain !== null
        ? `Terrain: DEM MSL. Aligned with WP1 DEM base (≈${homeTerrain.toFixed(0)}m MSL). Drag Y-axis to zoom or chart to pan vertically.`
        : refMode === "AGL" && terrainPoints.length > 0
          ? "Terrain: DEM MSL. Aligned with DEM ground + AGL altitude. Drag Y-axis to zoom or chart to pan vertically."
          : refMode === "MSL"
            ? "Terrain & Waypoints: MSL. Drag Y-axis to zoom or chart to pan vertically."
            : `Terrain: MSL. Waypoints: ${refLabel}. Waiting for terrain samples to align profile.`;

  const distanceLabel = totalDistance >= 1000 ? `${(totalDistance / 1000).toFixed(1)} km` : `${totalDistance.toFixed(0)} m`;

  return (
    <div className="elevation-profile">
      <div className="elevation-profile-header">
        <span>ELEVATION PROFILE</span>
        <span className="elevation-ref">{refLabel}</span>
        <span className="elevation-ref">Route {distanceLabel}</span>
        {minClearance !== null && (
          <span className={`elevation-clearance${minClearance <= minSafeClearanceMeters ? " warning" : ""}`}>
            {minClearance <= minSafeClearanceMeters
              ? minSafeClearanceMeters > 0
                ? `⚠ Below >${minSafeClearanceMeters}m safe clearance (min ≈ ${minClearance.toFixed(0)}m DEM est.)`
                : `⚠ Below DEM terrain (${minClearance.toFixed(0)}m est.)`
              : `Min clearance ≈ ${minClearance.toFixed(0)}m (DEM est.)`}
          </span>
        )}
        <div className="elevation-y-controls" role="group" aria-label="Vertical scale controls">
          <button type="button" title="Zoom in vertical axis" onClick={() => zoomY(0.65)}>Y+</button>
          <button type="button" title="Zoom out vertical axis" onClick={() => zoomY(1.5)}>Y−</button>
          {yWindow && <button type="button" title="Reset vertical scale" onClick={() => setYWindow(null)}>Reset</button>}
        </div>
      </div>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        className="elevation-svg"
        preserveAspectRatio="none"
        aria-label="Elevation cross-section"
      >
        <defs>
          <clipPath id="elevation-plot-clip">
            <rect x={PAD_L} y={PAD_T - 12} width={plotW} height={plotH + 14} />
          </clipPath>
        </defs>

        {/* Interactive vertical pan area inside the chart */}
        <rect
          x={PAD_L}
          y={PAD_T}
          width={plotW}
          height={plotH}
          fill="transparent"
          className="elevation-pan-area"
          onPointerDown={event => startDrag("pan", event)}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        />

        {/* Grid lines & Y-axis labels */}
        {gridLines.map(v => (
          <g key={v}>
            <line x1={PAD_L} x2={W - PAD_R} y1={y(v)} y2={y(v)} stroke="#2a3a4d" strokeWidth={0.5} pointerEvents="none" />
            <text x={PAD_L - 6} y={y(v) + 3} textAnchor="end" fill="#6b8299" fontSize={8} fontFamily="Consolas, monospace" pointerEvents="none">
              {v}m
            </text>
          </g>
        ))}

        {/* Clipped terrain and flight route */}
        <g clipPath="url(#elevation-plot-clip)" pointerEvents="none">
          {terrainPath && <path d={terrainPath} fill="#3a2e1e" opacity={0.7} />}
          {terrainPath && (
            <path
              d={terrainPoints.map((p, i) => `${i === 0 ? "M" : "L"}${x(p.distance)},${y(p.terrainElevation)}`).join("")}
              fill="none"
              stroke="#8b6914"
              strokeWidth={1.5}
            />
          )}

          <path d={flightPath} fill="none" stroke="#25d6ff" strokeWidth={2.5} strokeLinejoin="round" />

          {flightPoints.map((p, i) => {
            const isBelowTerrain = p.clearance !== null && p.clearance <= minSafeClearanceMeters;
            const altLabel =
              p.rawAltitude === null
                ? "Unknown"
                : (refMode === "Relative" || refMode === "Unspecified") && p.alignedToMsl && p.plotAltitude !== null
                  ? `${p.rawAltitude.toFixed(0)}m rel (≈${p.plotAltitude.toFixed(0)}m)`
                  : refMode === "AGL"
                    ? `${p.rawAltitude.toFixed(0)}m AGL`
                    : refMode === "MSL"
                      ? `${p.rawAltitude.toFixed(0)}m MSL`
                      : `${p.rawAltitude.toFixed(0)}m`;
            return (
              <g key={i}>
                {p.plotAltitude !== null && (
                  <circle
                    cx={x(p.distance)}
                    cy={y(p.plotAltitude)}
                    r={4}
                    fill={isBelowTerrain ? "#ff5c5c" : "#25d6ff"}
                    stroke="#0a1929"
                    strokeWidth={1.5}
                  />
                )}
                <text
                  x={x(p.distance)}
                  y={p.plotAltitude === null ? PAD_T : y(p.plotAltitude) - 7}
                  textAnchor={i === 0 ? "start" : i === flightPoints.length - 1 ? "end" : "middle"}
                  fill={isBelowTerrain ? "#ff9b9b" : "#a0d4ee"}
                  fontSize={7}
                  fontFamily="Consolas, monospace"
                >
                  {altLabel}
                </text>
              </g>
            );
          })}
        </g>

        {/* Waypoint labels along the bottom axis */}
        {flightPoints.map((p, i) => (
          <text
            key={`lbl-${i}`}
            x={x(p.distance)}
            y={H - 6}
            textAnchor={i === 0 ? "start" : i === flightPoints.length - 1 ? "end" : "middle"}
            fill="#8bb8d0"
            fontSize={7}
            fontFamily="Consolas, monospace"
            pointerEvents="none"
          >
            {p.label}
          </text>
        ))}

        {/* Axes */}
        <line x1={PAD_L} x2={PAD_L} y1={PAD_T} y2={H - PAD_B} stroke="#3c5068" strokeWidth={1} pointerEvents="none" />
        <line x1={PAD_L} x2={W - PAD_R} y1={H - PAD_B} y2={H - PAD_B} stroke="#3c5068" strokeWidth={1} pointerEvents="none" />

        {/* Interactive TradingView-style Y-axis drag zone to scale vertically */}
        <rect
          x={0}
          y={0}
          width={PAD_L}
          height={H - PAD_B}
          fill="transparent"
          className="elevation-y-axis-drag"
          onPointerDown={event => startDrag("scale", event)}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onDoubleClick={() => setYWindow(null)}
        >
          <title>Drag vertically to zoom altitude scale · Double-click to reset</title>
        </rect>
      </svg>
      <p className="elevation-no-terrain">{footerNote}</p>
      {terrainPoints.length === 0 && (
        <p className="elevation-no-terrain">Terrain elevation along this route is unavailable or still loading.</p>
      )}
    </div>
  );
}
