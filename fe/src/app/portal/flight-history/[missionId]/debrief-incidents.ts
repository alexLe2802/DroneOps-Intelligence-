import { formatIncidentTypeLabel } from "@/lib/portal/incident-display";
import type { PostFlightIncident } from "@/lib/portal/types";
import { apiInstant, formatVietnamDate, formatVietnamDateTime, formatVietnamTime } from "@/lib/portal/vietnam-time";

export type PostFlightIncidentGroup = {
  typeKey: string;
  typeLabel: string;
  count: number;
  highestSeverity: string | null;
  highestSeverityRank: number;
  openCount: number;
  acknowledgedCount: number;
  resolvedCount: number;
  representativeTitle: string;
  hasDistinctTitles: boolean;
  latestCreatedAt: string;
  earliestCreatedAt: string;
  items: PostFlightIncident[];
};

export type IncidentKpiSummary = {
  value: string;
  detail: string;
  tone: "alert" | "clear" | "warning" | "unavailable";
};

export function incidentSeverityRank(severity: string | null | undefined): number {
  switch ((severity ?? "").trim().toLowerCase()) {
    case "critical": return 4;
    case "high": return 3;
    case "medium":
    case "warning": return 2;
    case "low": return 1;
    default: return 0;
  }
}

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  return apiInstant(value).getTime();
}

function normalizeIncidentTypeKey(incident: PostFlightIncident): { typeKey: string; typeLabel: string } {
  const rawType = incident.type?.trim();
  if (rawType) {
    return {
      typeKey: rawType.replace(/[\s_-]+/g, "").toLowerCase(),
      typeLabel: formatIncidentTypeLabel(rawType),
    };
  }
  const fallbackTitle = incident.title?.trim() || "Unknown Incident";
  return {
    typeKey: `title:${fallbackTitle.toLowerCase()}`,
    typeLabel: fallbackTitle,
  };
}

/**
 * Group post-flight incident records by incident type so repeated detections
 * (for example, multiple RouteDeviation events in one flight) are presented as
 * one incident type with its occurrence count rather than unrelated incidents.
 */
export function groupPostFlightIncidents(incidents: readonly PostFlightIncident[]): PostFlightIncidentGroup[] {
  if (!incidents.length) return [];

  const buckets = new Map<string, { typeLabel: string; items: PostFlightIncident[] }>();
  for (const incident of incidents) {
    const { typeKey, typeLabel } = normalizeIncidentTypeKey(incident);
    const existing = buckets.get(typeKey);
    if (existing) {
      existing.items.push(incident);
    } else {
      buckets.set(typeKey, { typeLabel, items: [incident] });
    }
  }

  const groups: PostFlightIncidentGroup[] = [];
  for (const [typeKey, bucket] of buckets.entries()) {
    const sortedItems = [...bucket.items].sort((left, right) => {
      const leftTime = parseTimestampMs(left.createdAt);
      const rightTime = parseTimestampMs(right.createdAt);
      if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
        return rightTime - leftTime;
      }
      return right.createdAt.localeCompare(left.createdAt);
    });

    let highestSeverity: string | null = null;
    let highestSeverityRank = -1;
    let openCount = 0;
    let acknowledgedCount = 0;
    let resolvedCount = 0;
    const distinctTitles = new Set<string>();

    for (const item of sortedItems) {
      const rank = incidentSeverityRank(item.severity);
      if (rank > highestSeverityRank) {
        highestSeverityRank = rank;
        highestSeverity = item.severity?.trim() || null;
      }
      const statusNormalized = (item.status ?? "").trim().toLowerCase();
      if (statusNormalized === "resolved") resolvedCount += 1;
      else if (statusNormalized === "acknowledged") acknowledgedCount += 1;
      else if (statusNormalized === "open") openCount += 1;

      const title = item.title?.trim();
      if (title) distinctTitles.add(title);
    }

    const latestItem = sortedItems[0];
    const earliestItem = sortedItems[sortedItems.length - 1];

    groups.push({
      typeKey,
      typeLabel: bucket.typeLabel,
      count: sortedItems.length,
      highestSeverity,
      highestSeverityRank: Math.max(0, highestSeverityRank),
      openCount,
      acknowledgedCount,
      resolvedCount,
      representativeTitle: latestItem.title?.trim() || bucket.typeLabel,
      hasDistinctTitles: distinctTitles.size > 1,
      latestCreatedAt: latestItem.createdAt,
      earliestCreatedAt: earliestItem.createdAt,
      items: sortedItems,
    });
  }

  return groups.sort((left, right) => {
    if (left.highestSeverityRank !== right.highestSeverityRank) {
      return right.highestSeverityRank - left.highestSeverityRank;
    }
    const leftTime = parseTimestampMs(left.latestCreatedAt);
    const rightTime = parseTimestampMs(right.latestCreatedAt);
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
      return rightTime - leftTime;
    }
    if (left.count !== right.count) return right.count - left.count;
    return left.typeLabel.localeCompare(right.typeLabel);
  });
}

export function formatIncidentTypeCountBadge(group: Pick<PostFlightIncidentGroup, "typeLabel" | "count">): string {
  return group.count > 1 ? `${group.typeLabel} ×${group.count}` : group.typeLabel;
}

export function formatGroupStatusSummary(group: Pick<PostFlightIncidentGroup, "count" | "openCount" | "acknowledgedCount" | "resolvedCount" | "items">): string {
  if (group.count === 1) {
    return group.items[0]?.status?.trim() || "Unknown";
  }
  if (group.resolvedCount === group.count) {
    return `All ${group.count} resolved`;
  }
  const parts: string[] = [];
  if (group.openCount > 0) parts.push(`${group.openCount} Open`);
  if (group.acknowledgedCount > 0) parts.push(`${group.acknowledgedCount} Ack`);
  if (group.resolvedCount > 0) parts.push(`${group.resolvedCount} Resolved`);
  const accounted = group.openCount + group.acknowledgedCount + group.resolvedCount;
  if (accounted < group.count) {
    parts.push(`${group.count - accounted} Other`);
  }
  return parts.join(" · ");
}

export function formatIncidentOccurrenceWindow(earliestIso: string | null | undefined, latestIso: string | null | undefined): string {
  if (!earliestIso && !latestIso) return "Time unavailable";
  if (!earliestIso || !latestIso || earliestIso === latestIso) {
    return formatVietnamDateTime(latestIso || earliestIso || "");
  }
  const earliestTime = parseTimestampMs(earliestIso);
  const latestTime = parseTimestampMs(latestIso);
  if (!Number.isFinite(earliestTime) || !Number.isFinite(latestTime)) {
    return formatVietnamDateTime(latestIso);
  }
  const earliestDate = formatVietnamDate(earliestIso);
  const latestDate = formatVietnamDate(latestIso);
  if (earliestDate === latestDate) {
    const startClock = formatVietnamTime(earliestIso);
    const endClock = formatVietnamTime(latestIso);
    if (startClock === endClock) return formatVietnamDateTime(latestIso);
    return `${startClock} – ${endClock} ${latestDate} (GMT+7)`;
  }
  return `${formatVietnamDateTime(earliestIso)} – ${formatVietnamDateTime(latestIso)}`;
}

export function summarizeIncidentKpi(
  groups: readonly PostFlightIncidentGroup[],
  reportTotalIncidents: number,
  incidentsUnavailable: boolean,
): IncidentKpiSummary {
  if (incidentsUnavailable) {
    return {
      value: "Unavailable",
      detail: `${reportTotalIncidents} snapshot record${reportTotalIncidents === 1 ? "" : "s"} · Types unavailable`,
      tone: "unavailable",
    };
  }
  if (groups.length === 0) {
    return {
      value: "0",
      detail: reportTotalIncidents > 0
        ? `Snapshot recorded ${reportTotalIncidents}; none currently linked`
        : "No incidents recorded",
      tone: reportTotalIncidents > 0 ? "warning" : "clear",
    };
  }
  const visibleLimit = 3;
  const shown = groups.slice(0, visibleLimit).map(formatIncidentTypeCountBadge);
  const overflow = groups.length > visibleLimit ? ` +${groups.length - visibleLimit} more` : "";
  return {
    value: `${groups.length} ${groups.length === 1 ? "type" : "types"}`,
    detail: `${shown.join(" · ")}${overflow}`,
    tone: "alert",
  };
}

const GENERATED_SUMMARY_INCIDENT_PATTERN = /(\bwith\s+(?:\d+\s+valid telemetry records and\s+)?)(\d+)\s+(?:recorded\s+)?incident\(s\)\.\s*$/i;

/**
 * Clarify auto-generated backend report summary sentences when the loaded
 * incident list matches the recorded count so repeated occurrences are not
 * mistaken for distinct incident types. Custom summaries and mismatched/missing
 * sources are returned unchanged.
 */
export function formatDebriefIncidentSummary(
  summary: string | null | undefined,
  groups: readonly PostFlightIncidentGroup[],
  totalLoadedIncidents: number,
  incidentsUnavailable: boolean,
): string {
  const fallback = "The generated report does not include a narrative summary.";
  const trimmed = summary?.trim();
  if (!trimmed) return fallback;
  if (incidentsUnavailable || groups.length === 0 || totalLoadedIncidents <= 0) {
    return trimmed;
  }

  const match = GENERATED_SUMMARY_INCIDENT_PATTERN.exec(trimmed);
  if (!match) return trimmed;

  const summaryCount = Number(match[2]);
  if (!Number.isFinite(summaryCount) || summaryCount !== totalLoadedIncidents) {
    return trimmed;
  }

  const replacement = groups.length === 1
    ? totalLoadedIncidents === 1
      ? `${match[1]}1 incident (${groups[0].typeLabel}).`
      : `${match[1]}1 incident type (${groups[0].typeLabel}, repeated ${totalLoadedIncidents} times).`
    : `${match[1]}${groups.length} incident types (${totalLoadedIncidents} total records).`;

  return `${trimmed.slice(0, match.index)}${replacement}`;
}
