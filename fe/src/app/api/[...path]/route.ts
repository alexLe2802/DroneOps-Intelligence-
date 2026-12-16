import { activationCookie, activationCookieOptions, readActivationToken, sealActivationToken, unsealActivationToken } from "@/lib/auth/pending-activation";
import { NextRequest, NextResponse } from "next/server";
import { accessCookie, backendUrl, sealAccessToken, sessionFromToken, unsealAccessToken } from "@/lib/auth/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const allowed = /^(drone-connections(?:\/aircraft|\/[0-9a-f-]{36})?|users\/[0-9a-f-]{36}\/(avatar|credentials)|users\/pilot-update-requests(?:\/[0-9a-f-]{36}(?:\/(?:approve|reject))?)?|users\/change-email\/(request|confirm)|auth\/(login|google-login|forgot-password|reset-password|me|sessions|logout|logout-all)|auth\/sessions\/[0-9a-f-]{36}|notifications(?:\/unread-count|\/read-all|\/[0-9a-f-]{36}\/(?:read|seen))?|accounts|accounts\/[0-9a-f-]{36}\/access|pilot-registrations|pilot-registrations\/with-files|pilot-registrations\/first-time-login(?:\/resend-otp)?|pilot-registrations\/[0-9a-f-]{36}(?:\/(?:approve|reject))?|users(?:\/(profile|pilot-profile|avatar))?|uavs(?:\/myUAV|\/[0-9a-f-]{36}(?:\/image)?)?|admin\/uavs(?:\/(?:pending|[0-9a-f-]{36}(?:\/(?:approve|activate|reject|deactivate))?))?|missions(?:\/my|\/validate|\/pending-approvals|\/[0-9a-f-]{36}(?:\/(?:approve|reject|submit|cancel|confirm-high-risk|cancel-high-risk|telemetry\/latest|start|history|validation(?:\/runs\/[0-9a-f-]{36})?|weather(?:\/refresh)?))?)?|live\/(?:missions|stream)|incidents(?:\/rules|\/alerts\/unread|\/alerts\/[0-9a-f-]{36}\/read|\/[0-9a-f-]{36}(?:\/(?:acknowledge|resolve|history))?)?|mission-suggestions(?:\/analyze|\/mine|\/[0-9a-f-]{36})?|geofences(?:\/[0-9a-f-]{36}(?:\/revisions)?)?|flight-history(?:\/analytics|\/[0-9a-f-]{36}\/(?:finalize|regenerate|report(?:\/revisions|\/[0-9a-f-]{36}\/telemetry)?|telemetry|incidents))?|ai\/mission-review\/[0-9a-f-]{36}|ai\/assessments|ai\/assessments\/mission\/[A-Za-z0-9_-]{1,80})$/;

function expiredActivation() {
  const response = NextResponse.json({
    code: "activation_session_expired",
    message: "Your activation session expired. Return to sign in to continue.",
  }, { status: 409, headers: { "Cache-Control": "no-store" } });
  response.cookies.set(activationCookie, "", { ...activationCookieOptions, maxAge: 0 });
  return response;
}

async function forward(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const path = (await context.params).path.join("/");
  const documentPath = /^(?:documents\/[0-9a-f-]{36}|missions\/[0-9a-f-]{36}\/permits(?:\/review)?)$/.test(path);
  const aircraftUpdate = request.method === "PUT" && /^uavs\/[0-9a-f-]{36}$/.test(path);
  const registryUpload = aircraftUpdate || request.method === "POST" && (path === "missions" || path === "uavs" || /^missions\/[0-9a-f-]{36}\/permits$/.test(path));
  const uavReviewPath = request.method === "GET" && /^uavs\/[0-9a-f-]{36}\/reviews$/.test(path);
  const uavImageReviewPath = request.method === "POST" && /^admin\/uavs\/[0-9a-f-]{36}\/image\/reject$/.test(path);
  const validationRunPath = /^missions\/[0-9a-f-]{36}\/validation\/runs\/[0-9a-f-]{36}$/;
  const automationPath = /^missions\/[0-9a-f-]{36}\/automation(?:\/(?:presence|confirm|cancel|plan|execution|start|manual-start|upload|arm|disarm|end))?$/.test(path);
  const simulationPath = /^missions\/[0-9a-f-]{36}\/simulation\/(?:presets|run)$/.test(path);
  const gatewayForgetPath = /^drone-connections\/aircraft\/[0-9a-f-]{36}\/gateway$/.test(path);
  const automationDuePath = path === "missions/automation/due";
  if (!allowed.test(path) && !documentPath && !uavReviewPath && !uavImageReviewPath && !validationRunPath.test(path) && !automationPath && !simulationPath && !gatewayForgetPath && !automationDuePath) return NextResponse.json({ message: "Not found." }, { status: 404 });
  const token = unsealAccessToken(request.cookies.get(accessCookie)?.value);
  if (!["GET", "HEAD"].includes(request.method)) {
    // Next.js may construct nextUrl with localhost while the browser uses
    // 127.0.0.1 or a LAN hostname. Compare against the actual request Host.
    const host = request.headers.get("host");
    const origin = request.headers.get("origin");
    let sameOrigin = false;
    try {
      const expected = new URL(`${request.nextUrl.protocol}//${host}`);
      sameOrigin = Boolean(host && origin && new URL(origin).origin === origin && origin === expected.origin);
    } catch { /* Missing or malformed origins are rejected. */ }
    if (!sameOrigin) return NextResponse.json({ message: "Request origin is not allowed." }, { status: 403 });
  }
  if (path === "auth/me") {
    const session = token ? await sessionFromToken(token) : null;
    return NextResponse.json(session ?? { message: "Sign in again." }, { status: session ? 200 : 401 });
  }
  if (path === "auth/logout" && request.method === "POST") {
    const response = NextResponse.json({ message: "Signed out of this browser." });
    response.cookies.set(activationCookie, "", { ...activationCookieOptions, maxAge: 0 });
    response.cookies.set(accessCookie, "", { httpOnly: true, sameSite: "strict", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 0 });
    return response;
  }
  if (path === "auth/sessions" || path.startsWith("auth/sessions/") || path === "auth/logout-all")
    return NextResponse.json({ message: "The PostgreSQL login API does not support session listing or revoking all JWTs yet. Sign out of this browser instead." }, { status: 501 });
  const aiRequest = path === "ai/assessments" || path.startsWith("ai/assessments/mission/");
  const uavImageUpload = ["POST", "PUT"].includes(request.method) && /^uavs\/[0-9a-f-]{36}\/image$/.test(path);
  const mediaUpload = uavImageUpload || (request.method === "POST" && ["pilot-registrations/with-files", "users/avatar", "users/pilot-update-requests"].includes(path));
  const liveStream = request.method === "GET" && path === "live/stream";
  const verifyOtp = path === "pilot-registrations/first-time-login";
  const activationRequest = request.method === "POST" && (verifyOtp || path === "pilot-registrations/first-time-login/resend-otp");
  const missionWorkflow = path.startsWith("missions") && ["POST", "PUT"].includes(request.method);
  const timeoutMs = simulationPath && request.method === "POST" ? 120000 : missionWorkflow ? 60000 : mediaUpload ? 180000 : (path.startsWith("ai/mission-review/") || path === "ai/assessments" || path === "mission-suggestions" || path === "mission-suggestions/analyze") && request.method === "POST" ? 60000 : 20000;
  const headers = new Headers();
  for (const name of ["content-type", "origin", "user-agent"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const cookieNames = ["droneops_session", "__Host-droneops_session"];
  headers.set("cookie", request.cookies.getAll().filter(c => cookieNames.includes(c.name)).map(c => `${c.name}=${c.value}`).join("; "));
  try {
    // Stream with a strict cap so oversized requests cannot consume unbounded BFF memory.
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (request.body) {
      const reader = request.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > (mediaUpload ? (path === "users/avatar" || uavImageUpload ? 6 : 106) * 1024 * 1024 : registryUpload ? 3 * 1024 * 1024 : 16384)) { await reader.cancel(); return NextResponse.json({ message: "Request is too large." }, { status: 413 }); }
        chunks.push(value);
      }
    }
    let body = size ? Buffer.concat(chunks) : undefined;
    if (activationRequest) {
      const activationToken = unsealActivationToken(request.cookies.get(activationCookie)?.value);
      if (!activationToken) return expiredActivation();

      let otp: unknown;
      if (verifyOtp) {
        try { otp = JSON.parse(body?.toString() ?? "{}")?.otp; } catch { /* Invalid JSON has no valid OTP. */ }
        if (typeof otp !== "string" || !/^[A-Za-z0-9]{6}$/.test(otp))
          return NextResponse.json({ message: "Enter the 6-character OTP." }, { status: 400 });
      }
      body = Buffer.from(JSON.stringify({ activationToken, otp }));
      headers.set("Content-Type", "application/json");
    }
    const upstream = await fetch(`${backendUrl()}/api/${path}${request.nextUrl.search}`, {
      method: request.method, headers, body,
      cache: "no-store", redirect: "manual", signal: liveStream ? request.signal : AbortSignal.timeout(timeoutMs),
    });
    if (activationRequest && upstream.status === 409) {
      const error = await upstream.clone().json().catch(() => null);
      if (error?.code === "activation_session_expired") return expiredActivation();
    }
    if ((path === "users/avatar" || /^users\/[0-9a-f-]{36}\/avatar$/.test(path) || /^uavs\/[0-9a-f-]{36}\/image$/.test(path)) && request.method === "GET" && upstream.status === 302) {
      const location = upstream.headers.get("location");
      if (!location || !location.startsWith("https://diaswbzjhvzwxcadlias.supabase.co/storage/v1/")) throw new Error("Invalid media redirect");
      return new NextResponse(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });
    }
    if (upstream.ok && request.method === "POST" && ["auth/login", "auth/google-login", "pilot-registrations/first-time-login"].includes(path)) {
      const result = await upstream.json();
      if (result.code === "first_login_required" && result.requiresFirstLogin === true) {
        if (path === "auth/google-login") return NextResponse.json({ message: "Complete your first sign-in with email, password and approval OTP before using Google sign-in." }, { status: 409 });
        const activationToken = readActivationToken(result.activationToken);
        const expires = typeof result.activationExpiresAt === "string" ? new Date(result.activationExpiresAt) : null;
        if (!activationToken || !expires || !(expires.getTime() > Date.now()))
          return NextResponse.json({ message: "Could not start account activation. Try signing in again." }, { status: 502, headers: { "Cache-Control": "no-store" } });

        const response = NextResponse.json({ code: result.code, requiresFirstLogin: true, message: result.message }, { headers: { "Cache-Control": "no-store" } });
        // Keep the sealed ticket in an HTTP-only cookie so different Workers can finish the OTP flow without exposing the JWT.
        response.cookies.set(activationCookie, sealActivationToken(activationToken), { ...activationCookieOptions, expires });
        return response;
      }
      if (typeof result.accessToken !== "string") return NextResponse.json({ message: "Backend returned no access token." }, { status: 502 });
      const session = await sessionFromToken(result.accessToken);
      if (!session) return NextResponse.json({ message: "The account cannot access DroneOps." }, { status: 403 });
      if (path === "auth/google-login") {
        const mode = request.headers.get("X-Login-Mode") ?? "pilot";
        if (mode !== "pilot" && mode !== "manager") return NextResponse.json({ message: "Invalid login mode." }, { status: 400 });
        const expectedRole = mode === "manager" ? "operation_manager" : "uav_operator";
        if (session.account.role !== expectedRole) {
          return NextResponse.json({ message: `This account cannot sign in through the ${mode} panel. Select the panel for your account.` }, { status: 403 });
        }
      }
      const response = NextResponse.json(session);
      response.cookies.set(activationCookie, "", { ...activationCookieOptions, maxAge: 0 });
      response.cookies.set(accessCookie, sealAccessToken(result.accessToken), { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/", expires: new Date(session.expiresAt) });
      return response;
    }
    const responseHeaders = new Headers({ "Cache-Control": liveStream ? "no-cache, no-transform" : "no-store", "X-Content-Type-Options": "nosniff" });
    if (path === "users/change-email/confirm" && request.method === "POST" && upstream.ok) {
      const response = new NextResponse(upstream.body, { status: upstream.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      response.cookies.set(accessCookie, "", { httpOnly: true, sameSite: "strict", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 0 });
      return response;
    }
    if (upstream.headers.has("content-type")) responseHeaders.set("Content-Type", upstream.headers.get("content-type")!);
    if (documentPath && upstream.headers.has("content-disposition"))
      responseHeaders.set("Content-Disposition", upstream.headers.get("content-disposition")!);
    if (liveStream) responseHeaders.set("X-Accel-Buffering", "no");
    const cookies = upstream.headers.getSetCookie();
    if (cookies.length > 0) {
      for (const cookie of cookies) responseHeaders.append("Set-Cookie", cookie);
    } else {
      // Some Node/Next runtimes expose a single Set-Cookie value through get()
      // but return an empty array from getSetCookie(). Login must still forward it
      // to the browser or the subsequent /portal request appears anonymous.
      const cookie = upstream.headers.get("set-cookie");
      if (cookie) responseHeaders.append("Set-Cookie", cookie);
    }
    return new NextResponse(upstream.body, { status: upstream.status, headers: responseHeaders });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("AUTH_COOKIE_SECRET")) {
      console.error("API proxy cookie encryption misconfiguration", { path });
      return NextResponse.json(
        { message: "Authentication cookie encryption is not configured on the web server (AUTH_COOKIE_SECRET must be at least 32 characters)." },
        { status: 500, headers: { "Cache-Control": "no-store" } },
      );
    }
    console.error("API proxy upstream failure", { path, errorName: error instanceof Error ? error.name : "UnknownError" });
    return NextResponse.json({ message: aiRequest
      ? "AI assessment service is temporarily unavailable. Refresh assessment history before retrying."
      : "Backend services are temporarily unavailable. Please try again later." }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
export { forward as GET, forward as POST, forward as PUT, forward as PATCH, forward as DELETE };
