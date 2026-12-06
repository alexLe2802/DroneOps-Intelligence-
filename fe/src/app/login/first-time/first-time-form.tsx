"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "@/lib/auth/client";
import type { AuthSession } from "@/lib/auth/types";

export default function FirstTimeForm() {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [cooldown, setCooldown] = useState(60);
  useEffect(() => { if (!cooldown) return; const timer = window.setTimeout(() => setCooldown(value => value - 1), 1000); return () => window.clearTimeout(timer); }, [cooldown]);
  const [error, setError] = useState("");
  const [activationExpired, setActivationExpired] = useState(false);
  const pending = useRef(false);
  function showError(reason: unknown, fallback: string) {
    if (reason instanceof ApiError && reason.status === 409) {
      setActivationExpired(true);
      setNotice("");
      setCooldown(0);
    }
    setError(reason instanceof Error ? reason.message : fallback);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (pending.current || activationExpired) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    pending.current = true; setBusy(true); setError("");
    try {
      const session = await api<AuthSession>("/pilot-registrations/first-time-login", { method: "POST", body: JSON.stringify({ otp: String(values.get("otp")).trim() }) });
      if (session.account.role !== "uav_operator") {
        await api("/auth/logout", { method: "POST" });
        throw new Error("This activation page is for UAV Operator accounts.");
      }
      window.location.replace("/portal");
    } catch (reason) { showError(reason, "Unable to activate your account. Please try again."); }
    finally {
      pending.current = false; setBusy(false);
    }
  }
  async function resend() {
    if (pending.current || cooldown || activationExpired) return;
    pending.current = true; setBusy(true); setError(""); setNotice("");
    try {
      const result = await api<{ message: string; retryAfterSeconds: number }>("/pilot-registrations/first-time-login/resend-otp", { method: "POST", body: "{}" });
      setNotice(result.message); setCooldown(result.retryAfterSeconds);
    } catch (reason) { showError(reason, "Unable to resend OTP."); }
    finally { pending.current = false; setBusy(false); }
  }
  return <form className="email-login-form" onSubmit={submit} aria-busy={busy}>
    <label htmlFor="activation-otp">FIRST-TIME LOGIN OTP</label><input id="activation-otp" name="otp" type="text" inputMode="text" autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} pattern="[A-Za-z0-9]{6}" minLength={6} maxLength={6} required disabled={busy} placeholder="6-character code" />
    <p className="auth-feedback">A 6-character OTP (letters and digits) was sent to your email when you signed in (expires in 10 minutes). You can request a new code every 60 seconds; requesting a new code immediately expires the previous one. Check Spam/Junk too.</p>
    {notice && <p className="auth-feedback" role="status">{notice}</p>}
    <button type="button" className="button secondary" disabled={busy || cooldown > 0 || activationExpired} onClick={() => void resend()}>{cooldown ? `RESEND OTP IN ${cooldown}s` : "RESEND OTP"}</button>
    {error && <p className="auth-error" role="alert">{error}</p>}
    <button className="button primary email-login-submit" disabled={busy || activationExpired}>{busy ? "VERIFYING…" : "VERIFY OTP & ENTER PORTAL"}</button>
    <Link className="pilot-register-link" href="/login">Back to sign in</Link>
  </form>;
}
