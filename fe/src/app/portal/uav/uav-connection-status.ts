import type { DroneBinding, DroneConnection } from "@/lib/portal/drone-connections";

export type UavConnectionState = "never_connected" | "not_connected" | "connected";

export type UavConnectionSummary = {
  state: UavConnectionState;
  label: string;
  hardwareIdentity: string | null;
};

export function resolveUavConnectionStatus(
  uavId: string,
  bindings: readonly DroneBinding[],
  connections: readonly DroneConnection[],
): UavConnectionSummary {
  const binding = bindings.find(item => item.uavId === uavId);
  const boundUid = binding?.hardwareIdentity?.trim() || null;

  const activeSession = connections.find(
    session => session.uavId === uavId && session.status === "ReceivingTelemetry",
  );
  if (activeSession) {
    return {
      state: "connected",
      label: "Connected",
      hardwareIdentity: boundUid ?? (activeSession.hardwareIdentity?.trim() || null),
    };
  }

  const knownUid =
    boundUid ??
    connections
      .find(session => session.uavId === uavId && Boolean(session.hardwareIdentity?.trim()))
      ?.hardwareIdentity?.trim() ??
    null;

  if (knownUid) {
    return {
      state: "not_connected",
      label: "Not connected",
      hardwareIdentity: knownUid,
    };
  }

  return {
    state: "never_connected",
    label: "Never connected",
    hardwareIdentity: null,
  };
}

export function uavConnectionTooltip(summary: UavConnectionSummary): string {
  if (summary.state === "connected") {
    return summary.hardwareIdentity
      ? `Connected (${summary.hardwareIdentity}) · Receiving live telemetry`
      : "Connected · Receiving live telemetry";
  }
  if (summary.state === "not_connected") {
    return summary.hardwareIdentity
      ? `Previously connected (${summary.hardwareIdentity}) · Currently not connected`
      : "Previously connected · Currently not connected";
  }
  return "This UAV has never been connected to the system";
}
