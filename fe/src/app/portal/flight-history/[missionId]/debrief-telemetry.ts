import type { FlightTelemetryPoint, PostFlightTelemetryEvidence } from "@/lib/portal/types";

export const TELEMETRY_PREVIEW_LIMIT = 8;

export type TelemetryEvidenceLoadState = {
  reportId: string;
  status: "loading" | "ready" | "error";
  data: PostFlightTelemetryEvidence | null;
};

export type TelemetryEvidenceProvenance = {
  kind: "loading" | "error" | "exact" | "reconstructed" | "unavailable";
  badge: string;
  headline: string;
  detail: string;
  reasonCode: string | null;
};

export function createLoadingTelemetryState(reportId: string): TelemetryEvidenceLoadState {
  return { reportId, status: "loading", data: null };
}

export function applyTelemetryEvidenceSuccess(
  current: TelemetryEvidenceLoadState,
  response: PostFlightTelemetryEvidence,
): TelemetryEvidenceLoadState {
  if (response.reportId !== current.reportId) return current;
  return {
    reportId: response.reportId,
    status: "ready",
    data: response,
  };
}

export function applyTelemetryEvidenceError(
  current: TelemetryEvidenceLoadState,
  failedReportId: string,
): TelemetryEvidenceLoadState {
  if (failedReportId !== current.reportId) return current;
  return {
    reportId: failedReportId,
    status: "error",
    data: null,
  };
}

export function hasValidTelemetryCoordinates(point: FlightTelemetryPoint): boolean {
  return typeof point.latitude === "number"
    && typeof point.longitude === "number"
    && Number.isFinite(point.latitude)
    && Number.isFinite(point.longitude)
    && Math.abs(point.latitude) <= 90
    && Math.abs(point.longitude) <= 180;
}

export function buildTelemetryTrackSegments(
  samples: readonly FlightTelemetryPoint[],
): FlightTelemetryPoint[][] {
  const usesSegments = samples.some(
    point => typeof point.trackSegmentIndex === "number" && Number.isFinite(point.trackSegmentIndex),
  );
  if (!usesSegments) {
    const valid = samples.filter(hasValidTelemetryCoordinates);
    return valid.length > 0 ? [valid] : [];
  }

  const segments: FlightTelemetryPoint[][] = [];
  let current: FlightTelemetryPoint[] = [];
  let currentIndex: number | null = null;

  for (const point of samples) {
    const hasSegmentIndex =
      typeof point.trackSegmentIndex === "number" && Number.isFinite(point.trackSegmentIndex);
    if (!hasValidTelemetryCoordinates(point) || !hasSegmentIndex) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      currentIndex = null;
      continue;
    }

    const segmentIndex = point.trackSegmentIndex!;
    if (currentIndex === null || currentIndex !== segmentIndex) {
      if (current.length > 0) segments.push(current);
      current = [point];
      currentIndex = segmentIndex;
    } else {
      current.push(point);
    }
  }

  if (current.length > 0) segments.push(current);
  return segments;
}

export function selectReportTelemetrySamples(
  state: TelemetryEvidenceLoadState | null,
  activeReportId: string,
): FlightTelemetryPoint[] {
  if (!state || state.reportId !== activeReportId || state.status !== "ready" || !state.data) {
    return [];
  }
  if (state.data.evidenceStatus.trim().toLowerCase() === "unavailable") {
    return [];
  }
  return Array.isArray(state.data.samples) ? state.data.samples : [];
}

export function sliceReportTelemetryRows(
  samples: FlightTelemetryPoint[],
  expanded: boolean,
  previewLimit = TELEMETRY_PREVIEW_LIMIT,
): {
  rows: FlightTelemetryPoint[];
  totalCount: number;
  hasMore: boolean;
  isPreviewTruncated: boolean;
  summaryText: string | null;
} {
  const totalCount = samples.length;
  if (totalCount === 0) {
    return { rows: [], totalCount: 0, hasMore: false, isPreviewTruncated: false, summaryText: null };
  }
  const hasMore = totalCount > previewLimit;
  const isPreviewTruncated = hasMore && !expanded;
  const rows = isPreviewTruncated ? samples.slice(0, previewLimit) : samples;
  const summaryText = isPreviewTruncated
    ? `Showing ${previewLimit} of ${totalCount} report samples`
    : `Showing all ${totalCount} report sample${totalCount === 1 ? "" : "s"}`;

  return { rows, totalCount, hasMore, isPreviewTruncated, summaryText };
}

export function formatUnavailableReason(reason: string | null | undefined): string {
  const normalized = (reason ?? "").trim().replace(/\s+/g, "").toLowerCase();
  if (normalized === "reportnotready") {
    return "Report telemetry evidence is not ready yet because this revision is still queued, generating, or did not finalize.";
  }
  if (normalized === "snapshotincomplete") {
    return "Recorded telemetry evidence is missing because the stored sample snapshot for this report revision is incomplete.";
  }
  if (normalized === "legacyevidenceunverifiable") {
    return "Recorded telemetry evidence is missing because this older report revision lacks stored sample IDs and cannot be verified against candidate telemetry records.";
  }
  const raw = reason?.trim();
  return raw
    ? `Recorded telemetry evidence is missing for this revision (${raw}).`
    : "Recorded telemetry evidence is unavailable for this report revision.";
}

export function describeTelemetryEvidenceProvenance(
  state: TelemetryEvidenceLoadState | null,
  activeReportId: string,
  activeRevision: number,
): TelemetryEvidenceProvenance {
  if (!state || state.reportId !== activeReportId || state.status === "loading") {
    return {
      kind: "loading",
      badge: "LOADING EVIDENCE",
      headline: `Loading telemetry evidence for Revision ${activeRevision}...`,
      detail: "Fetching the recorded telemetry samples bound to this report revision.",
      reasonCode: null,
    };
  }
  if (state.status === "error" || !state.data) {
    return {
      kind: "error",
      badge: "EVIDENCE UNAVAILABLE",
      headline: `Could not load telemetry evidence for Revision ${activeRevision}`,
      detail: "The revision telemetry endpoint failed to respond. Missing evidence is not replaced with mission-wide telemetry.",
      reasonCode: "RequestFailed",
    };
  }

  const evidence = state.data;
  const statusLower = (evidence.evidenceStatus ?? "").trim().toLowerCase();
  const sampleCount = Array.isArray(evidence.samples) ? evidence.samples.length : 0;

  if (statusLower === "exact") {
    return {
      kind: "exact",
      badge: "EXACT SNAPSHOT",
      headline: `Exact samples used for Revision ${evidence.revision}`,
      detail: `These ${sampleCount} telemetry sample${sampleCount === 1 ? "" : "s"} are the recorded evidence snapshot evaluated for the report revision currently being viewed.`,
      reasonCode: null,
    };
  }

  if (statusLower === "reconstructed") {
    return {
      kind: "reconstructed",
      badge: "RECONSTRUCTED",
      headline: `Reconstructed evidence for older Revision ${evidence.revision}`,
      detail: `This is cross-referenced telemetry for an older report revision (${sampleCount} matching sample${sampleCount === 1 ? "" : "s"} in its original coverage window; legacy reports did not persist individual sample IDs).`,
      reasonCode: null,
    };
  }

  return {
    kind: "unavailable",
    badge: "EVIDENCE UNAVAILABLE",
    headline: `Telemetry evidence unavailable for Revision ${evidence.revision}`,
    detail: `${formatUnavailableReason(evidence.unavailableReason)} Missing evidence is never substituted with mission-wide playback.`,
    reasonCode: evidence.unavailableReason?.trim() || "Unavailable",
  };
}

export function formatSampleCoordinatePair(point: FlightTelemetryPoint): {
  text: string;
  isMissing: boolean;
} {
  const hasLat = typeof point.latitude === "number" && Number.isFinite(point.latitude);
  const hasLon = typeof point.longitude === "number" && Number.isFinite(point.longitude);
  if (!hasLat && !hasLon) return { text: "N/A", isMissing: true };
  if (!hasLat || !hasLon) {
    return {
      text: `${hasLat ? point.latitude!.toFixed(5) : "N/A"}, ${hasLon ? point.longitude!.toFixed(5) : "N/A"}`,
      isMissing: true,
    };
  }
  return {
    text: `${point.latitude!.toFixed(5)}, ${point.longitude!.toFixed(5)}`,
    isMissing: false,
  };
}

export type SafetyEvaluationTone = "danger" | "warning" | "ok" | "neutral";

export function classifySafetyEvaluationTone(value: string | null | undefined): SafetyEvaluationTone {
  const normalized = (value ?? "").trim().toLowerCase();
  if (!normalized) return "neutral";
  if (normalized.includes("high risk") || normalized.includes("critical")) return "danger";
  if (normalized.includes("medium") || normalized.includes("moderate") || normalized.includes("warning") || normalized.includes("caution")) return "warning";
  if (normalized.includes("low risk") || normalized.includes("normal") || normalized.includes("safe")) return "ok";
  return "neutral";
}

export function mergeQueuedReportRevision<T extends { reportId: string; isCurrent: boolean }>(
  revisions: readonly T[],
  nextReport: T,
): T[] {
  return [
    nextReport,
    ...revisions
      .filter(item => item.reportId !== nextReport.reportId)
      .map(item => (item.isCurrent ? { ...item, isCurrent: false } : item)),
  ];
}
