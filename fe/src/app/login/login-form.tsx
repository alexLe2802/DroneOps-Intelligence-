"use client";

import RegistrationTemplatePicker from "@/app/registration-template-picker";

import { isLicenseDocument } from "@/lib/license-document";

import Image from "next/image";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { GoogleAuthProvider, signInWithPopup, signOut, type Auth } from "firebase/auth";
import { api } from "@/lib/auth/client";
import { getFirebaseAuth } from "@/lib/auth/firebase";
import type { AccountRole, AuthSession } from "@/lib/auth/types";
import { createPilotRegistration } from "@/lib/pilot-registration";
import LicenseFilePicker from "@/app/license-file-picker";

type Action = "password" | "google" | "reset" | "register";
type AccessMode = "pilot" | "manager";


const roleByMode: Record<AccessMode, AccountRole> = { pilot: "uav_operator", manager: "operation_manager" };
const roleMismatch: Record<AccessMode, string> = {
  pilot: "This account belongs to Manager Access. Use the Manager panel to sign in.",
  manager: "This account belongs to Pilot Access. Use the Pilot panel to sign in.",
};

function googleErrorMessage(value: unknown) {
  const code = value && typeof value === "object" && "code" in value ? String(value.code) : "";
  if (["auth/popup-closed-by-user", "auth/cancelled-popup-request"].includes(code)) return "Google sign-in was cancelled.";
  if (code === "auth/popup-blocked") return "Your browser blocked the Google sign-in window. Allow pop-ups and try again.";
  if (code === "auth/network-request-failed") return "Google sign-in could not reach the authentication service. Check your connection and try again.";
  return value instanceof Error ? value.message : "Unable to sign in with Google.";
}

export default function LoginForm({ emailChanged = false }: { emailChanged?: boolean }) {
  const router = useRouter();
  const [mode, setMode] = useState<AccessMode>("pilot");
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState(emailChanged ? "Email changed successfully. Sign in with your new email address." : "");
  const [showPassword, setShowPassword] = useState(false);
  const [registerOpen, setRegisterOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [resetOtp, setResetOtp] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const inProgress = useRef(false);
  const googleAttempt = useRef(0);
  const googlePhase = useRef<"idle" | "popup" | "exchange">("idle");
  const googleCleanup = useRef<(() => void) | null>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);

  useEffect(() => () => {
    googleCleanup.current?.();
    googleCleanup.current = null;
  }, []);

  function cancelGoogleSignIn(message = "Google sign-in was cancelled.") {
    if (googlePhase.current !== "popup") return;
    googleCleanup.current?.();
    googleCleanup.current = null;
    googleAttempt.current += 1;
    googlePhase.current = "idle";
    inProgress.current = false;
    setBusy(null);
    setError(message);
  }

  async function login(action: Action) {
    if (inProgress.current) return;
    if (action === "reset" && !emailInput.current?.reportValidity()) return;
    inProgress.current = true;
    setBusy(action); setError(""); setNotice("");
    let completed = false;
    try {
      if (action === "reset") {
        const result = await api<{ message?: string; Message?: string }>("/auth/forgot-password", { method: "POST", body: JSON.stringify({ email: emailInput.current!.value.trim() }) });
        setResetOpen(true); setNotice(result.message ?? result.Message ?? "Reset code sent. Check your email.");
        return;
      }
      const session = await api<AuthSession | { code: "first_login_required"; requiresFirstLogin: true }>("/auth/login", {
        method: "POST", body: JSON.stringify({ email: emailInput.current!.value.trim(), password: passwordInput.current!.value }),
      });
      if ("requiresFirstLogin" in session && session.requiresFirstLogin) {
        router.push("/login/first-time"); return;
      }
      if (!("account" in session)) throw new Error("Invalid login response.");
      if (session.account.role !== roleByMode[mode]) {
        await api("/auth/logout", { method: "POST" });
        setError(roleMismatch[mode]); return;
      }
      completed = true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to complete your request.");
    } finally {
      if (passwordInput.current) passwordInput.current.value = "";
      setShowPassword(false);
      inProgress.current = false; setBusy(null);
      if (completed) window.location.replace("/portal");
    }
  }

  async function loginWithGoogle() {
    if (inProgress.current) return;
    inProgress.current = true;
    const attemptId = ++googleAttempt.current;
    googlePhase.current = "popup";
    setBusy("google"); setError(""); setNotice("");
    let firebaseAuth: Auth | null = null;
    let completed = false;
    let focusTimer: number | null = null;

    const clearFocusWatch = () => {
      if (focusTimer !== null) {
        window.clearTimeout(focusTimer);
        focusTimer = null;
      }
      window.removeEventListener("focus", handleWindowReturn);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (googleCleanup.current === clearFocusWatch) googleCleanup.current = null;
    };

    const handleWindowReturn = () => {
      if (googlePhase.current !== "popup" || googleAttempt.current !== attemptId) return;
      if (focusTimer !== null) window.clearTimeout(focusTimer);
      // Give Firebase a short grace window to process a successful OAuth postMessage
      // before unlocking the form when the browser hides popup-closed detection under COOP.
      focusTimer = window.setTimeout(() => {
        if (googlePhase.current === "popup" && googleAttempt.current === attemptId) {
          cancelGoogleSignIn();
        }
      }, 1200);
    };

    const handleVisibilityChange = () => {
      if (!document.hidden) handleWindowReturn();
    };

    googleCleanup.current?.();
    googleCleanup.current = clearFocusWatch;
    window.addEventListener("focus", handleWindowReturn);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    try {
      firebaseAuth = getFirebaseAuth();
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      const result = await signInWithPopup(firebaseAuth, provider);
      clearFocusWatch();
      if (googleAttempt.current !== attemptId) return;
      googlePhase.current = "exchange";
      const credential = GoogleAuthProvider.credentialFromResult(result);
      if (!credential?.idToken) throw new Error("Google did not return a valid identity token. Please try again.");

      const session = await api<AuthSession>("/auth/google-login", {
        method: "POST",
        headers: { "X-Login-Mode": mode },
        body: JSON.stringify({ idToken: credential.idToken }),
      });
      if (googleAttempt.current !== attemptId) return;
      if (!session.account || session.account.role !== roleByMode[mode]) {
        await api("/auth/logout", { method: "POST" });
        throw new Error(roleMismatch[mode]);
      }
      completed = true;
    } catch (value) {
      if (googleAttempt.current === attemptId) {
        setError(googleErrorMessage(value));
      }
    } finally {
      clearFocusWatch();
      if (firebaseAuth) await signOut(firebaseAuth).catch(() => undefined);
      if (googleAttempt.current === attemptId) {
        googlePhase.current = "idle";
        inProgress.current = false;
        setBusy(null);
        if (completed) window.location.replace("/portal");
      }
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); void login("password");
  }

  async function submitRegistration(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inProgress.current) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const read = (name: string) => String(values.get(name) ?? "").trim();
    const password = String(values.get("password") ?? "");
    if (password !== values.get("confirmPassword")) {
      setError("Passwords do not match.");
      return;
    }
    const licenseIssuedDate = read("licenseIssuedDate");
    const licenseExpiredDate = read("licenseExpiredDate");
    const licenseFiles = values.getAll("licenseFiles").filter((value): value is File => value instanceof File && value.size > 0);
    if (licenseFiles.length !== 1 || licenseFiles.some(file => !isLicenseDocument(file) || file.size > 10 * 1024 * 1024)) {
      setError("Attach exactly one PDF or Word (.doc, .docx) file, up to 10 MB."); return;
    }
    if (new Date(licenseExpiredDate) <= new Date(licenseIssuedDate)) {
      setError("License expiration date must be after the issued date.");
      return;
    }
    inProgress.current = true;
    setBusy("register"); setError(""); setNotice("");
    try {
      const result = await createPilotRegistration({
        fullName: read("fullName"), email: read("email"), password,
        phoneNumber: read("phoneNumber"), dateOfBirth: read("dateOfBirth"),
        pilotLicenseNo: read("pilotLicenseNo"), licenseIssuedDate, licenseExpiredDate,
        experienceYears: Number(read("experienceYears") || 0),
        droneType: "Not specified", usagePurpose: "Not specified",
        description: read("description") || null,
      }, licenseFiles);
      form.reset();
      setRegisterOpen(false);
      setNotice(result.message || "Registration submitted. An Operations Manager will review your request.");
    } catch (value) {
      setError(value instanceof Error ? value.message : "Unable to submit your registration request.");
    } finally {
      for (const name of ["password", "confirmPassword"]) {
        const input = form.elements.namedItem(name);
        if (input instanceof HTMLInputElement) input.value = "";
      }
      inProgress.current = false;
      setBusy(null);
    }
  }

  return <div className="login-action">
    <div className="access-tabs" role="tablist" aria-label="Access type">
      <button type="button" role="tab" aria-selected={mode === "pilot"} className={mode === "pilot" ? "active" : ""} disabled={busy !== null} onClick={() => { setMode("pilot"); setError(""); setNotice(""); }}>UAV Operator / Pilot</button>
      <button type="button" role="tab" aria-selected={mode === "manager"} className={mode === "manager" ? "active" : ""} disabled={busy !== null} onClick={() => { setMode("manager"); setError(""); setNotice(""); }}>Operations Manager</button>
    </div>

    <form className="email-login-form" onSubmit={submit} aria-busy={busy !== null}>
      <label htmlFor="login-email">EMAIL</label>
      <input ref={emailInput} id="login-email" name="email" type="email" required maxLength={254} autoComplete="username" placeholder={mode === "pilot" ? "pilot@droneops.com" : "manager@droneops.com"} disabled={busy !== null} />
      <div className="password-label"><label htmlFor="login-password">PASSWORD</label><button type="button" className="text-button" disabled={busy !== null} onClick={() => void login("reset")}>Forgot credentials?</button></div>
      <div className="password-field"><input ref={passwordInput} id="login-password" name="password" type={showPassword ? "text" : "password"} required maxLength={4096} autoComplete="current-password" disabled={busy !== null} /><button type="button" aria-label={showPassword ? "Hide password" : "Show password"} aria-pressed={showPassword} disabled={busy !== null} onClick={() => setShowPassword(!showPassword)}>{showPassword ? "Hide" : "Show"}</button></div>
      <button type="submit" className="button primary email-login-submit" disabled={busy !== null}>{busy === "password" ? "Authenticating..." : "Authenticate & Enter Portal"}<span aria-hidden="true">→</span></button>
    </form>

    <div className="google-login-section">
      <div className="login-divider"><span>OR USE YOUR REGISTERED GMAIL</span></div>
      <button type="button" className="google-login" aria-label="Sign in with Google" disabled={busy !== null} onClick={() => void loginWithGoogle()}>
        {busy === "google"
          ? <span className="google-login-busy">Connecting to Google...</span>
          : <><span className="google-login-mark" aria-hidden="true"><Image src="/google-signin.png" alt="" width={720} height={160} priority /></span><span>Sign in with Google</span></>}
      </button>
      {busy === "google" && <button type="button" className="text-button" onClick={() => cancelGoogleSignIn()}>Cancel Google sign-in</button>}
    </div>

    {mode === "pilot" && <button type="button" className="pilot-register-link" disabled={busy !== null} onClick={() => { setRegisterOpen(true); setNotice(""); setError(""); }}>Request Pilot Registration</button>}

    {busy === "reset" && <p className="auth-feedback" role="status">Requesting a password reset...</p>}
    {resetOpen && <form className="email-login-form" onSubmit={async event => {
      event.preventDefault(); if (inProgress.current) return;
      inProgress.current = true; setBusy("reset"); setError("");
      try {
        if (newPassword !== confirmPassword) throw new Error("Passwords do not match.");
        const result = await api<{ message?: string; Message?: string }>("/auth/reset-password", { method: "POST", body: JSON.stringify({ email: emailInput.current!.value.trim(), otp: resetOtp.trim(), newPassword, confirmPassword }) });
        await api("/auth/logout", { method: "POST" });
        setNotice(result.message ?? result.Message ?? "Password updated. Sign in again."); setResetOpen(false); setResetOtp("");
      } catch (value) { setError(value instanceof Error ? value.message : "Unable to reset password."); }
      finally { setNewPassword(""); setConfirmPassword(""); setBusy(null); inProgress.current = false; }
    }}><h3>Reset password</h3><label>EMAIL OTP<input value={resetOtp} onChange={event => setResetOtp(event.target.value)} required inputMode="numeric" autoComplete="one-time-code" autoCapitalize="none" spellCheck={false} pattern="[0-9]{6}" minLength={6} maxLength={6} placeholder="6-digit code" /></label><label>NEW PASSWORD<input type="password" value={newPassword} onChange={event => setNewPassword(event.target.value)} required minLength={8} autoComplete="new-password" /></label><label>CONFIRM PASSWORD<input type="password" value={confirmPassword} onChange={event => setConfirmPassword(event.target.value)} required minLength={8} autoComplete="new-password" /></label><button className="button primary" disabled={busy !== null}>RESET PASSWORD</button><button type="button" className="text-button" disabled={busy !== null} onClick={() => { setResetOpen(false); setNewPassword(""); setConfirmPassword(""); }}>CANCEL</button></form>}
    {notice && <p className="auth-feedback" role="status">{notice}</p>}
    {error && !registerOpen && <p className="auth-error" role="alert">{error}</p>}


    {registerOpen && <div className="pilot-register-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) { setRegisterOpen(false); setError(""); } }}>
      <form className="pilot-register-modal" aria-label="Pilot registration request" onSubmit={submitRegistration}>
        <header><div><span className="auth-kicker">PILOT ACCESS REQUEST</span><h3>Request Pilot Registration</h3><p>Your request will be reviewed by an Operations Manager.</p></div><button type="button" aria-label="Close registration form" onClick={() => { setRegisterOpen(false); setError(""); }}>×</button></header>
        <RegistrationTemplatePicker kind="pilot" disabled={busy !== null} />
        <div className="pilot-register-grid">
          <label>Full name<input required name="fullName" maxLength={120} placeholder="Nguyen Long" /></label>
          <label>Email<input required name="email" type="email" maxLength={254} placeholder="pilot@example.com" /></label>
          <label>Phone number<input required name="phoneNumber" type="tel" minLength={8} maxLength={20} placeholder="+84..." /></label>
          <label>Date of birth<input required name="dateOfBirth" type="date" /></label>
          <label>Initial password<input required name="password" type="password" minLength={12} maxLength={100} autoComplete="new-password" /></label>
          <label>Confirm password<input required name="confirmPassword" type="password" minLength={12} maxLength={100} autoComplete="new-password" /></label>
          <label>Pilot license number<input required name="pilotLicenseNo" maxLength={80} placeholder="CAAV-UAV-88412" /></label>
          <label>Experience years<input required name="experienceYears" type="number" min={0} max={80} defaultValue={0} /></label>
          <label>License issued date<input required name="licenseIssuedDate" type="date" /></label>
          <label>License expired date<input required name="licenseExpiredDate" type="date" /></label>
          <LicenseFilePicker />
          <label className="pilot-register-wide">Briefly describe your experience<textarea name="description" rows={4} maxLength={500} placeholder="Briefly describe your flight experience." /></label>
        </div>
        {error && <p className="pilot-register-error" role="alert">{error}</p>}
        <footer><p>Your application will remain pending until an Operations Manager reviews it.</p><button type="submit" className="button primary" disabled={busy !== null}>{busy === "register" ? "Sending..." : "Submit Registration Request"}</button></footer>
      </form>
    </div>}
  </div>;
}
