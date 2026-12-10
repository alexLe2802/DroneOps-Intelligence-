import "server-only";
import { sealCookieToken, unsealCookieToken } from "./cookie-crypto";

export const activationCookie = process.env.NODE_ENV === "production" ? "__Host-droneops_activation" : "droneops_activation";
export const activationCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "strict",
  path: "/",
} as const;

// Reject stale cookies from the previous format. The API verifies the ticket's signature and expiry.
export function readActivationToken(value: unknown): string | null {
  return typeof value === "string" && value.length <= 2048 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(value)
    ? value
    : null;
}

export function sealActivationToken(token: string): string {
  return sealCookieToken(token, "droneops:activation");
}

export function unsealActivationToken(value: unknown): string | null {
  return readActivationToken(unsealCookieToken(value, "droneops:activation"));
}
