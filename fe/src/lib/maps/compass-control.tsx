"use client";

import { useRef, type PointerEvent as ReactPointerEvent } from "react";

/**
 * Dedicated 3D compass dial + continuous 1°–89° tilt slider.
 *
 * Dragging the circular dial ONLY rotates bearing (never touches pitch).
 * Tilt (pitch) is adjusted independently via the 1°–89° slider below.
 */
export default function CompassControl({
  bearing,
  pitch,
  disabled = false,
  onBearingChange,
  onPitchChange,
  onResetNorth,
}: {
  bearing: number;
  pitch: number;
  disabled?: boolean;
  onBearingChange: (bearing: number) => void;
  onPitchChange: (pitch: number) => void;
  onResetNorth: () => void;
}) {
  const dialRef = useRef<HTMLButtonElement>(null);
  const dragRef = useRef<{
    centerX: number;
    centerY: number;
    startAngle: number;
    startBearing: number;
    moved: boolean;
  } | null>(null);

  const normalizedBearing = ((Math.round(bearing) % 360) + 360) % 360;
  const clampedPitch = Math.min(89, Math.max(1, Math.round(pitch || 1)));

  function onPointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (disabled || event.button !== 0 || !dialRef.current) return;
    event.preventDefault();
    const rect = dialRef.current.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const startAngle = Math.atan2(event.clientY - centerY, event.clientX - centerX);
    dragRef.current = {
      centerX,
      centerY,
      startAngle,
      startBearing: bearing,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    const currentAngle = Math.atan2(event.clientY - drag.centerY, event.clientX - drag.centerX);
    let deltaRad = currentAngle - drag.startAngle;
    if (deltaRad > Math.PI) deltaRad -= Math.PI * 2;
    if (deltaRad < -Math.PI) deltaRad += Math.PI * 2;
    const deltaDeg = (deltaRad * 180) / Math.PI;
    if (Math.abs(deltaDeg) > 2) drag.moved = true;
    onBearingChange(drag.startBearing - deltaDeg);
  }

  function onPointerUp(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!drag.moved) {
      onResetNorth();
    }
  }

  return (
    <div className="compass-control-3d" role="group" aria-label="3D compass and tilt controls">
      <div className="compass-rotate-row">
        <button
          type="button"
          className="compass-step-btn"
          disabled={disabled}
          title="Rotate left 45°"
          aria-label="Rotate left 45 degrees"
          onClick={() => onBearingChange(bearing - 45)}
        >
          ↺
        </button>
        <button
          ref={dialRef}
          type="button"
          className="compass-dial-btn"
          disabled={disabled}
          title="Drag in a circle to rotate map (bearing only) · Click to reset North"
          aria-label={`Compass heading ${normalizedBearing} degrees. Drag in a circle to rotate or click to reset North.`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        >
          <span className="compass-ring" style={{ transform: `rotate(${-bearing}deg)` }} aria-hidden="true">
            <i className="compass-needle-n" />
            <i className="compass-needle-s" />
            <b>N</b>
          </span>
        </button>
        <button
          type="button"
          className="compass-step-btn"
          disabled={disabled}
          title="Rotate right 45°"
          aria-label="Rotate right 45 degrees"
          onClick={() => onBearingChange(bearing + 45)}
        >
          ↻
        </button>
      </div>
      <div className="compass-meta-row">
        <span className="compass-deg" title="Current heading">{normalizedBearing}°</span>
        <span className="compass-tilt-label" title="Current tilt angle">Tilt {clampedPitch}°</span>
      </div>
      <input
        type="range"
        min={1}
        max={89}
        step={1}
        value={clampedPitch}
        disabled={disabled}
        className="compass-tilt-slider"
        aria-label="Map tilt angle from 1 to 89 degrees"
        title="Drag to adjust 3D tilt (1°–89°)"
        onChange={event => onPitchChange(Number(event.target.value))}
      />
    </div>
  );
}
