"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { api } from "@/lib/auth/client";
import { formatVietnamDateTime } from "@/lib/portal/vietnam-time";
import { formatIncidentTypeLabel } from "@/lib/portal/incident-display";
import styles from "./incident-management.module.css";

type Settings = {
  lowBatteryCriticalPercent: number | null;
  lowBatteryPercent: number;
  lowBatteryRecoveryMarginPercent: number;
  minimumAltitudeMslMeters: number | null;
  maximumAltitudeMslMeters: number | null;
  communicationLossSeconds: number;
  scanIntervalSeconds: number;
  staleAfterSeconds: number;
  offlineAfterSeconds: number;
};

type Revision = { id: string; changedBy: string; createdAt: string };
type Rules = { settings: Settings; revisions: Revision[] };
type Alert = { id: string; incidentId: string; incidentTitle: string; severity?: string; eventType: string; createdAt: string };

const SETTING_FIELDS: Array<[keyof Settings, string, boolean]> = [
  ["lowBatteryCriticalPercent", "Critical battery threshold (%, optional)", false],
  ["lowBatteryPercent", "Low battery threshold (%)", true],
  ["lowBatteryRecoveryMarginPercent", "Battery recovery margin (%)", true],
  ["minimumAltitudeMslMeters", "Minimum MSL altitude (m, optional)", false],
  ["maximumAltitudeMslMeters", "Maximum MSL altitude (m, optional)", false],
  ["communicationLossSeconds", "Communication loss timeout (s)", true],
  ["scanIntervalSeconds", "Detector scan interval (s)", true],
  ["staleAfterSeconds", "Telemetry stale after (s)", true],
  ["offlineAfterSeconds", "Telemetry offline after (s)", true],
];

export default function MonitoringSettings({ manager }: { manager: boolean }) {
  const [rules, setRules] = useState<Rules | null>(null);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const list = await api<Alert[]>("/incidents/alerts/unread");
        if (active) setAlerts(list);
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : "Alerts unavailable.");
      }
    }
    void load();
    if (manager) {
      void api<Rules>("/incidents/rules")
        .then(value => { if (active) setRules(value); })
        .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); });
    }
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 10000);
    return () => { active = false; clearInterval(timer); };
  }, [manager]);

  async function read(id: string) {
    try {
      await api(`/incidents/alerts/${id}/read`, { method: "POST" });
      setAlerts(list => list.filter(item => item.id !== id));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!rules || busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    const data = new FormData(event.currentTarget);
    const settings = { ...rules.settings };
    for (const key of Object.keys(settings) as (keyof Settings)[]) {
      const value = data.get(key);
      (settings as Record<string, number | null>)[key] = value === "" ? null : Number(value);
    }
    try {
      await api("/incidents/rules", {
        method: "PUT",
        body: JSON.stringify({ settings, expectedRevision: rules.revisions[0]?.id ?? null }),
      });
      setRules(await api<Rules>("/incidents/rules"));
      setMessage("Detector settings saved with actor and timestamp.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={styles.monitoringBar} aria-label="Incident alerts and detector settings">
      {error && <div className={styles.monitoringAlertError} role="alert">{error}</div>}
      {message && <div className={styles.monitoringAlertSuccess} role="status">{message}</div>}

      <div className={`${styles.monitoringGrid} ${manager && rules ? "" : styles.monitoringSingle}`}>
        <details className={styles.monitoringCard}>
          <summary>
            <span>UNREAD OPERATIONAL ALERTS</span>
            <b className={alerts.length > 0 ? styles.alertBadgeActive : styles.alertBadgeClear}>{alerts.length}</b>
          </summary>
          <div className={styles.monitoringCardBody}>
            {alerts.length === 0 ? (
              <p className={styles.monitoringEmpty}>No unread incident alerts in your queue.</p>
            ) : (
              <ul className={styles.unreadAlertList}>
                {alerts.map(item => (
                  <li key={item.id}>
                    <div>
                      <Link href={`/portal/incidents/${item.incidentId}`}>{item.incidentTitle}</Link>
                      <small>
                        {formatIncidentTypeLabel(item.eventType)} · {formatVietnamDateTime(item.createdAt)}
                      </small>
                    </div>
                    <button type="button" onClick={() => void read(item.id)}>Mark read</button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </details>

        {manager && rules && (
          <details className={styles.monitoringCard}>
            <summary>
              <span>DETECTOR THRESHOLDS &amp; HISTORY</span>
              <b className={styles.ruleBadge}>{rules.revisions.length} REV</b>
            </summary>
            <div className={styles.monitoringCardBody}>
              <form onSubmit={save} key={rules.revisions[0]?.id ?? "defaults"} className={styles.rulesForm}>
                <div className={styles.rulesInputs}>
                  {SETTING_FIELDS.map(([key, label, isRequired]) => (
                    <label key={key}>
                      <span>{label}</span>
                      <input
                        name={key}
                        type="number"
                        step="any"
                        required={isRequired}
                        defaultValue={rules.settings[key] ?? ""}
                      />
                    </label>
                  ))}
                </div>
                <div className={styles.rulesActions}>
                  <button type="submit" disabled={busy}>
                    {busy ? "Saving..." : "Save detector settings"}
                  </button>
                </div>
              </form>
              {rules.revisions.length > 0 && (
                <div className={styles.revisionHistory}>
                  <span>CONFIGURATION REVISIONS</span>
                  <ul>
                    {rules.revisions.slice(0, 6).map(revision => (
                      <li key={revision.id}>
                        <time>{formatVietnamDateTime(revision.createdAt)}</time>
                        <code>Actor {revision.changedBy.slice(0, 8).toUpperCase()}</code>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </details>
        )}
      </div>
    </section>
  );
}
