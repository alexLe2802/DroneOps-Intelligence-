"use client";

import Link from "next/link";
import { formatIncidentTypeLabel } from "@/lib/portal/incident-display";
import type { OperationalAnalytics } from "@/lib/portal/types";
import { archiveHref, analyticsQuery } from "@/lib/portal/analytics-scope";
import styles from "./analytics.module.css";

export default function AnalyticsDetails({ data, scope }: { data: OperationalAnalytics; scope: string }) {
  const c = data.missingCoverage;
  const newestFirst = [...data.completionTrend].sort((a, b) => b.date.localeCompare(a.date));
  const cancelledScope = new URLSearchParams(analyticsQuery(new URLSearchParams(scope)));
  cancelledScope.set("status", "Cancelled");
  function dayLink(day: string) {
    const params = new URLSearchParams(analyticsQuery(new URLSearchParams(scope))); params.set("fromDate", day); params.set("toDate", day);
    return archiveHref(params);
  }
  return <section className={styles.panel}>
    <h2>Operational analytics</h2>
    {data.cancelledMissions != null && <p>
      {data.cancelledMissions > 0
        ? <Link href={archiveHref(cancelledScope)}>Cancelled missions ({data.cancelledMissions})</Link>
        : <>Cancelled missions (0)</>}
      {" "}Cancellations without a confirmed flight are counted by scheduled start and excluded from the completion rate.
    </p>}
    <div className={styles.tableWrap} role="region" aria-label="Completion trend" tabIndex={0}>
      <table><caption>Daily completion trend (UTC start date)</caption><thead><tr><th scope="col" aria-sort="descending">Date</th><th scope="col">Started</th><th scope="col">Completed</th><th scope="col">Other / ongoing</th><th scope="col">Completion</th><th scope="col">Source</th></tr></thead>
        <tbody>{newestFirst.map(row => <tr key={row.date}><th scope="row">{row.date}</th><td>{row.totalFlights}</td><td>{row.completedFlights}</td><td>{row.failedOrAbortedFlights}</td><td>{row.totalFlights ? `${(row.completedFlights / row.totalFlights * 100).toFixed(1)}%` : "Unavailable"}</td><td><Link href={dayLink(row.date)}>Flights on {row.date}</Link></td></tr>)}</tbody></table>
      {!data.completionTrend.length && <p>No started flights in this window.</p>}
    </div>
    <div className={styles.breakdowns}>{[["Incident type", data.incidentTypeBreakdown], ["Incident severity", data.incidentSeverityBreakdown], ["Excluded reports", data.excludedReportReasons]].map(([title, values]) => <div key={String(title)}><h3>{String(title)}</h3><dl>{Object.entries(values).map(([key, count]) => <div key={key}><dt>{title === "Incident type" ? formatIncidentTypeLabel(key) : key}</dt><dd>{count}</dd></div>)}</dl>{!Object.keys(values).length && <p>No recorded entries in this scope.</p>}</div>)}</div>
    <h3>Coverage and exclusions</h3>
    <dl className={styles.coverage}>{Object.entries({ "Valid GPS segments": c.validDistanceSegments, "Excluded GPS segments": c.excludedDistanceSegments, "Excluded gaps (seconds)": c.excludedGapSeconds, "Missing GPS samples": c.missingGpsSamples, "Invalid telemetry samples": c.invalidTelemetrySamples, "Flights without valid GPS coverage": c.missionsWithoutValidGpsCoverage, "Flights without available reports": c.missionsWithoutAvailableReport }).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
  </section>;
}
