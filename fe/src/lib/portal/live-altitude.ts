import type { MissionTelemetry } from "./types";

export function liveAltitude(sample: MissionTelemetry | null, clock: number) {
  const fresh = (time?: string | null) => {
    const age = time ? clock - Date.parse(time) : NaN;
    // The display clock ticks once per second, independently of incoming packets.
    return age >= -1000 && age <= 5000;
  };
  const current = sample?.isValid && !sample.isStale && fresh(sample.sourceTimestamp) ? sample : null;
  const base = current && fresh(current.altitudeObservedAt ?? current.sourceTimestamp) ? current : null;
  const relative = base?.altitudeReference === "Relative" ? base.altitudeMeters : null;
  const msl = base?.altitudeMslMeters ?? (base?.altitudeReference === "MSL" ? base.altitudeMeters : null);
  const agl = fresh(current?.altitudeAglObservedAt) && Number.isFinite(current?.altitudeAglMeters)
    ? current?.altitudeAglMeters : base?.altitudeReference === "AGL" ? base.altitudeMeters : null;
  const distance = current?.downwardDistanceMeters;
  const sensor = distance != null && distance > 0 && distance < 655.35 && fresh(current?.downwardDistanceObservedAt);
  return { sensor, primary: sensor ? distance : agl, relative, msl, agl };
}
