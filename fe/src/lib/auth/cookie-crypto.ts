import "server-only";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const VERSION = "v1";
const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MIN_SECRET_LENGTH = 32;
const MAX_COOKIE_LENGTH = 4096;

export type CookieTokenPurpose = "droneops:access" | "droneops:activation";

const devKeyGlobal = globalThis as typeof globalThis & { __droneopsDevCookieKey?: Buffer };

function resolveEncryptionKey(): Buffer {
  const secret = process.env.AUTH_COOKIE_SECRET?.trim() ?? "";
  if (secret.length >= MIN_SECRET_LENGTH) {
    return createHash("sha256").update(`droneops-cookie-key:${VERSION}:${secret}`, "utf8").digest();
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error(`AUTH_COOKIE_SECRET must be set to at least ${MIN_SECRET_LENGTH} characters in production.`);
  }
  // Ephemeral per-process key for local development when AUTH_COOKIE_SECRET is unset.
  // Never persists secrets in code or client storage; dev sessions simply reset on server restart.
  if (!devKeyGlobal.__droneopsDevCookieKey) {
    devKeyGlobal.__droneopsDevCookieKey = randomBytes(32);
  }
  return devKeyGlobal.__droneopsDevCookieKey;
}

export function sealCookieToken(token: string, purpose: CookieTokenPurpose): string {
  if (!token) throw new Error("Cannot seal an empty token.");
  const key = resolveEncryptionKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(purpose, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${VERSION}.${iv.toString("base64url")}.${ciphertext.toString("base64url")}.${tag.toString("base64url")}`;
}

export function unsealCookieToken(cookieValue: unknown, purpose: CookieTokenPurpose): string | null {
  if (typeof cookieValue !== "string" || cookieValue.length === 0 || cookieValue.length > MAX_COOKIE_LENGTH) {
    return null;
  }
  const parts = cookieValue.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  const [, ivPart, ciphertextPart, tagPart] = parts;
  if (!ivPart || !ciphertextPart || !tagPart) return null;
  try {
    const iv = Buffer.from(ivPart, "base64url");
    const ciphertext = Buffer.from(ciphertextPart, "base64url");
    const tag = Buffer.from(tagPart, "base64url");
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES || ciphertext.length === 0) return null;
    const key = resolveEncryptionKey();
    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(purpose, "utf8"));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return plaintext.length > 0 ? plaintext : null;
  } catch {
    return null;
  }
}
