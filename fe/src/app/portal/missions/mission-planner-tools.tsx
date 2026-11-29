"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Download } from "lucide-react";
import {
  downloadMissionWaypoints,
  formatMissionPlannerHome,
  resolveMissionHome,
} from "@/lib/portal/mission-planner-export";
import type { MissionWaypoint } from "@/lib/portal/types";
import styles from "./mission-planner-tools.module.css";

type MissionPlannerToolsProps = {
  missionId?: string | null;
  missionName?: string | null;
  altitudeReference?: string | null;
  averageSpeedMetersPerSecond?: number | null;
  waypoints: MissionWaypoint[];
  compact?: boolean;
};

let lastAnnouncement = "";

function nextAnnouncement(message: string): string {
  const value = message === lastAnnouncement ? `${message}\u00A0` : message;
  lastAnnouncement = value;
  return value;
}

export default function MissionPlannerTools({
  missionId,
  missionName,
  altitudeReference,
  averageSpeedMetersPerSecond,
  waypoints,
  compact = false,
}: MissionPlannerToolsProps) {
  const home = useMemo(() => resolveMissionHome(waypoints), [waypoints]);
  const homeText = useMemo(() => formatMissionPlannerHome(home), [home]);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [statusMessage, setStatusMessage] = useState("");
  const [statusError, setStatusError] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  if (!home || waypoints.length === 0) return null;

  function showStatus(message: string, isError: boolean, nextCopyState: "idle" | "copied" | "failed") {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    setCopyState(nextCopyState);
    setStatusError(isError);
    setStatusMessage("");
    window.requestAnimationFrame(() => {
      setStatusMessage(nextAnnouncement(message));
    });
    timerRef.current = window.setTimeout(() => {
      setCopyState("idle");
      setStatusMessage("");
      setStatusError(false);
    }, 2400);
  }

  async function handleCopyHome() {
    if (!homeText) return;
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard unavailable");
      }
      await navigator.clipboard.writeText(homeText);
      showStatus("Copied", false, "copied");
    } catch {
      showStatus("Copy failed", true, "failed");
    }
  }

  function handleExport() {
    try {
      downloadMissionWaypoints({
        id: missionId,
        name: missionName,
        altitudeReference,
        averageSpeedMetersPerSecond,
        waypoints,
      });
      showStatus("Exported .waypoints", false, "idle");
    } catch {
      showStatus("Export failed", true, "idle");
    }
  }

  return (
    <div className={compact ? styles.compact : styles.bar}>
      {!compact && (
        <span className={styles.homeReadout} title={home.source === "plannedHome" ? "Planned Home coordinates" : "WP1 / Home coordinates for Mission Planner SITL"}>
          Home GPS <code>{homeText}</code>
        </span>
      )}
      <button
        type="button"
        className={styles.button}
        onClick={handleExport}
        title="Download QGC WPL 110 .waypoints file for Mission Planner (Plan -> Load File)"
      >
        <Download size={14} aria-hidden="true" />
        Export .waypoints
      </button>
      <span className={styles.copyWrap}>
        <button
          type="button"
          className={styles.button}
          data-copied={copyState === "copied" ? "" : undefined}
          data-failed={copyState === "failed" ? "" : undefined}
          onClick={() => void handleCopyHome()}
          title={`Copy ${homeText} for Mission Planner Simulation Home`}
        >
          {copyState === "copied" ? (
            <Check size={14} aria-hidden="true" />
          ) : (
            <Copy size={14} aria-hidden="true" />
          )}
          Copy Home GPS
        </button>
        <span
          role="status"
          className={`${styles.status} ${statusMessage ? styles.statusVisible : ""} ${statusError ? styles.statusError : ""}`}
        >
          {statusMessage}
        </span>
      </span>
    </div>
  );
}
