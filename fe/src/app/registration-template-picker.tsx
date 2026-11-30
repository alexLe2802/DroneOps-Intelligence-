"use client";

import { useId, useRef, useState, type ChangeEvent } from "react";
import { normalizeTemplateValue, parseRegistrationTemplate, registrationTemplate, type TemplateKind } from "@/lib/registration-template";
import styles from "./registration-template-picker.module.css";

export default function RegistrationTemplatePicker({ kind, onApply, disabled }: {
  kind: TemplateKind;
  onApply?: (values: Record<string, string>) => void;
  disabled?: boolean;
}) {
  const [message, setMessage] = useState("");
  const [isError, setIsError] = useState(false);
  const latest = useRef(0);
  const inputId = useId();
  const descriptionId = useId();
  async function importFile(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    const form = input.form;
    input.value = "";
    if (!file || !form) return;
    const attempt = ++latest.current;
    try {
      if (file.size > 64 * 1024) throw new Error("Choose a template smaller than 64 KB.");
      const text = await file.text();
      if (latest.current !== attempt || !input.isConnected || input.matches(":disabled")) return;
      const entries = parseRegistrationTemplate(kind, text);
      const updates = [];
      const skipped = [];
      for (const [name, raw] of entries) {
        const control = form.elements.namedItem(name);
        if (!(control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement)) throw new Error("This field is unavailable.");
        const check = control.cloneNode() as typeof control;
        const value = normalizeTemplateValue(control.type, raw);
        check.value = value;
        // Browsers discard malformed date/number values and only check length for user edits.
        if (!check.value || (check.maxLength >= 0 && value.length > check.maxLength) || value.length < check.minLength) {
          skipped.push(control.labels?.[0]?.firstChild?.textContent?.trim() || name);
          continue;
        }
        updates.push({ control, value: check.value });
      }
      if (onApply) onApply(Object.fromEntries(updates.map(({ control, value }) => [control.name, value])));
      else for (const { control, value } of updates) control.value = value;
      setIsError(false);
      setMessage(`Filled ${updates.length} field(s). ${skipped.length ? `Enter or review these fields manually: ${skipped.join(", ")}. ` : ""}Review the form before submitting.`);
    } catch (error) {
      if (latest.current === attempt) {
        setIsError(true);
        setMessage(error instanceof Error ? error.message : "Unable to read the template.");
      }
    }
  }
  return <section className={styles.root} data-kind={kind} aria-label="Fill from a template">
    <div className={styles.header}>
      <span className={styles.badge} aria-hidden="true">
        <svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Zm0 0v5h5M9 13h6M9 17h4" /></svg>
      </span>
      <div className={styles.copy}>
        <strong className={styles.title}>Fill from a template</strong>
        <p className={styles.description} id={descriptionId}>Choose your completed text file to fill this form. {kind === "pilot"
          ? "Enter your password and attach your license document below."
          : "You can add a photo in the Aircraft image section below."} Review your entries before submitting.</p>
      </div>
    </div>
    <div className={styles.actions}>
      <div className={styles.actionGroup}>
        <span className={styles.fieldLabel}>Template file</span>
        <a
          className={styles.downloadButton}
          download={`droneops-${kind}-registration.txt`}
          href={`data:text/plain;charset=utf-8,${encodeURIComponent("\uFEFF" + registrationTemplate(kind))}`}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m0 0-4-4m4 4 4-4M5 19h14" /></svg>
          <span>Download template (.txt)</span>
        </a>
      </div>
      <div className={styles.actionGroup}>
        <label className={styles.fieldLabel} htmlFor={inputId}>Import completed template</label>
        <input
          id={inputId}
          className="droneops-file-picker"
          type="file"
          accept=".txt,text/plain"
          disabled={disabled}
          aria-describedby={descriptionId}
          onChange={importFile}
        />
      </div>
    </div>
    <p className={`${styles.status}${isError ? ` ${styles.statusError}` : ""}`} role="status">{message}</p>
  </section>;
}
