"use client";

import { Calendar } from "lucide-react";
import { useRef, useState } from "react";
import { formatVietnamInputDisplay, parseVietnamDisplayInput } from "@/lib/portal/vietnam-time";
import styles from "./vietnam-datetime-input.module.css";

type Props = {
  id?: string;
  name?: string;
  value: string;
  min?: string;
  required?: boolean;
  ariaDescribedBy?: string;
  dataFieldLabel?: string;
  onChange: (canonicalValue: string) => void;
};

export default function VietnamDateTimeInput({
  id, name, value, min, required, ariaDescribedBy, dataFieldLabel, onChange,
}: Props) {
  const [draft, setDraft] = useState<string | null>(null);
  const textRef = useRef<HTMLInputElement | null>(null);
  const pickerRef = useRef<HTMLInputElement | null>(null);

  const displayed = draft ?? formatVietnamInputDisplay(value);

  function validate(nextText: string, canonical: string | null) {
    const input = textRef.current;
    if (!input) return;
    if (!nextText.trim()) {
      input.setCustomValidity("");
      return;
    }
    if (!canonical) {
      input.setCustomValidity("Use dd/mm/yyyy HH:mm format (e.g. 01/12/2026 14:30).");
      return;
    }
    if (min && canonical < min) {
      input.setCustomValidity(`Date & time must be on or after ${formatVietnamInputDisplay(min)}.`);
      return;
    }
    input.setCustomValidity("");
  }

  function handleTextChange(nextText: string) {
    setDraft(nextText);
    if (!nextText.trim()) {
      validate(nextText, null);
      onChange("");
      return;
    }
    const parsed = parseVietnamDisplayInput(nextText);
    validate(nextText, parsed);
    if (parsed) {
      onChange(parsed);
    }
  }

  function handleBlur() {
    if (draft === null) return;
    const parsed = parseVietnamDisplayInput(draft);
    validate(draft, parsed);
    if (parsed || !draft.trim()) {
      setDraft(null);
    }
  }

  function openCalendar() {
    const picker = pickerRef.current as (HTMLInputElement & { showPicker?: () => void }) | null;
    if (!picker) return;
    try {
      picker.showPicker?.();
    } catch {
      picker.focus();
      picker.click();
    }
  }

  return (
    <span className={styles.wrapper}>
      <input
        ref={textRef}
        id={id}
        name={name}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        placeholder="dd/mm/yyyy HH:mm"
        data-field-label={dataFieldLabel}
        aria-describedby={ariaDescribedBy}
        required={required}
        className={styles.textInput}
        value={displayed}
        onChange={event => handleTextChange(event.target.value)}
        onBlur={handleBlur}
      />
      <button
        type="button"
        className={styles.pickerButton}
        aria-label="Choose date and time"
        onClick={openCalendar}
      >
        <Calendar size={15} aria-hidden="true" />
      </button>
      <input
        ref={pickerRef}
        type="datetime-local"
        tabIndex={-1}
        aria-hidden="true"
        className={styles.hiddenPicker}
        value={value}
        min={min}
        step={60}
        onChange={event => {
          setDraft(null);
          textRef.current?.setCustomValidity("");
          onChange(event.target.value);
        }}
      />
    </span>
  );
}
