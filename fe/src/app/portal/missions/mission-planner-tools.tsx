"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Download } from "lucide-react";
import {
  downloadPlannedMission,
  formatMissionPlannerHomeCommand,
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
  const homeCommand = useMemo(() => formatMissionPlannerHomeCommand(home), [home]);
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
    if (!homeCommand) return;
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard unavailable");
      }
      await navigator.clipboard.writeText(homeCommand);
      showStatus("Copied", false, "copied");
    } catch {
      showStatus("Copy failed", true, "failed");
    }
  }

  async function handleExport() {
    try {
      await downloadPlannedMission({
        id: missionId,
        name: missionName,
        altitudeReference,
        averageSpeedMetersPerSecond,
        waypoints,
      });
      showStatus("Mission ZIP ready", false, "idle");
    } catch {
      showStatus("Export failed", true, "idle");
    }
  }

  return (
    <div className={compact ? styles.compact : styles.bar}>
      {!compact && (
        <span
          className={styles.homeReadout}
          title="Ready to paste into Mission Planner Simulation Extra command line (Waypoint 1 is exported as Home Seq 0 in .waypoints)"
        >
          Home GPS (WP1) <code>{homeCommand}</code>
        </span>
      )}
      <button
        type="button"
        className={styles.button}
        onClick={handleExport}
        title="Download a ZIP with Mission Planner (.waypoints) and QGroundControl (.plan) files"
      >
        <Download size={14} aria-hidden="true" />
        Download planned mission
      </button>
      <span className={styles.copyWrap}>
        <button
          type="button"
          className={styles.button}
          data-copied={copyState === "copied" ? "" : undefined}
          data-failed={copyState === "failed" ? "" : undefined}
          onClick={() => void handleCopyHome()}
          title={`Copy ${homeCommand} for Mission Planner Extra command line`}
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
