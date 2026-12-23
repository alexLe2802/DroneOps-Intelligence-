"use client";

import { useRef, useState, type PointerEvent } from "react";
import Drone3DModel from "./drone-3d-model";

export default function TelemetryDemo() {
  const [altitude, setAltitude] = useState(173);
  const [thrust, setThrust] = useState(true);
  const drag = useRef<{ y: number; altitude: number } | null>(null);
  const warning = altitude > 200 ? "CEILING APPROACH: 220 M" : altitude < 95 ? "TERRAIN BUFFER ALERT" : "GEOFENCE: CLEAR";
  function move(event: PointerEvent<HTMLDivElement>) {
    if (drag.current) setAltitude(Math.round(Math.max(80, Math.min(220, drag.current.altitude - (event.clientY - drag.current.y) * 0.7))));
  }
  return (
    <section id="demo" className="demo-panel" aria-label="Interactive simulated drone telemetry">
      <div className="demo-header">
        <span><i /> INTERACTIVE FLIGHT PREVIEW</span>
        <button type="button" className="thrust-toggle" aria-pressed={thrust} onClick={() => setThrust(!thrust)}>
          ● THRUST: {thrust ? "ON" : "IDLE"}
        </button>
      </div>
      <div className="hud">
        <div className="hud-readouts">
          <div>
            ALTITUDE: <b>{altitude}.0 m AGL</b><br />
            SPEED: <b>{thrust ? "16.0" : "0.0"} m/s</b><br />
            MODE: <b>SIMULATION</b>
          </div>
          <div>
            BATT: <b>94% (24.8V)</b><br />
            LINK: <b>−68 dBm</b><br />
            GPS: <b>12 SAT</b>
          </div>
        </div>
        <div className="radar"><div /><div /><span /></div>
        <span className="horizon">— 0° HORIZON —</span>
        <div className="altitude-scale"><span>220m</span><span>180m</span><span>140m</span><span>100m</span><span>80m</span></div>
        <div
          className="drone-rig"
          onPointerDown={event => {
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { y: event.clientY, altitude };
          }}
          onPointerMove={move}
          onPointerUp={() => { drag.current = null; }}
          onPointerCancel={() => { drag.current = null; }}
          onLostPointerCapture={() => { drag.current = null; }}
        >
          <Drone3DModel altitude={altitude} thrust={thrust} />
        </div>
        <div className="hud-bottom">
          <span>10°46′12.4″N · 106°43′28.1″E</span>
          <strong className={altitude > 200 || altitude < 95 ? "warning" : "green"}>{warning}</strong>
        </div>
      </div>
      <div className="demo-controls">
        <label htmlFor="altitude">ALTITUDE <b>{altitude} m</b></label>
        <input id="altitude" type="range" min="80" max="220" value={altitude} onChange={event => setAltitude(Number(event.target.value))} />
        <button type="button" onClick={() => { setAltitude(173); setThrust(true); }}>Reset</button>
      </div>
      <div className="mission-summary">
        <div>
          <strong><span className="cyan">●</span> Interactive 3D FPV Quadcopter Model</strong>
          <p>
            Drag vertically or adjust the altitude slider to preview geofence ceiling and buffer states.{" "}
            <a className="model-credit" href="https://vinish.dev/free-3d-models/drones#fpv-racing-drone" target="_blank" rel="noreferrer">
              3D model: vinish.dev (CC BY 4.0)
            </a>
          </p>
        </div>
        <span className="demo-badge">SIMULATED<br />PREVIEW</span>
      </div>
    </section>
  );
}
