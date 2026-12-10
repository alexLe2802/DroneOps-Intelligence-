import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const compile = source =>
  `data:text/javascript;base64,${Buffer.from(
    ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText,
  ).toString("base64")}`;

const cookieCryptoSource = (
  await readFile(new URL("../src/lib/auth/cookie-crypto.ts", import.meta.url), "utf8")
).replace('import "server-only";', "");

const { sealCookieToken, unsealCookieToken } = await import(compile(cookieCryptoSource));

const sampleJwt = [
  Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
  Buffer.from(JSON.stringify({ sub: "user-123", email: "pilot@droneops.click", role: "uav_operator", exp: 1999999999 })).toString("base64url"),
  "signature-part-example",
].join(".");

test("sealed cookie hides JWT header/payload and round-trips with randomized IV", () => {
  const first = sealCookieToken(sampleJwt, "droneops:access");
  const second = sealCookieToken(sampleJwt, "droneops:access");

  assert.notEqual(first, second);
  assert.ok(first.startsWith("v1."));
  assert.doesNotMatch(first, /eyJhbGci/);
  assert.ok(!first.includes(sampleJwt));
  for (const segment of first.split(".").slice(1)) {
    const decoded = Buffer.from(segment, "base64url").toString("utf8");
    assert.ok(!decoded.includes("pilot@droneops.click"));
    assert.ok(!decoded.includes("uav_operator"));
    assert.ok(!decoded.includes("HS256"));
  }

  assert.equal(unsealCookieToken(first, "droneops:access"), sampleJwt);
  assert.equal(unsealCookieToken(second, "droneops:access"), sampleJwt);
});

test("unseal rejects plaintext JWTs, tampered cookies, and cross-purpose replay", () => {
  const sealedAccess = sealCookieToken(sampleJwt, "droneops:access");
  assert.equal(unsealCookieToken(sampleJwt, "droneops:access"), null);
  assert.equal(unsealCookieToken(sealedAccess, "droneops:activation"), null);

  const parts = sealedAccess.split(".");
  const tamperedCiphertext = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}AA.${parts[3]}`;
  const tamperedTag = `${parts[0]}.${parts[1]}.${parts[2]}.${parts[3].slice(0, -2)}AA`;
  assert.equal(unsealCookieToken(tamperedCiphertext, "droneops:access"), null);
  assert.equal(unsealCookieToken(tamperedTag, "droneops:access"), null);
});

test("production fails closed when AUTH_COOKIE_SECRET is missing or too short", () => {
  const previousEnv = process.env.NODE_ENV;
  const previousSecret = process.env.AUTH_COOKIE_SECRET;
  try {
    process.env.NODE_ENV = "production";
    delete process.env.AUTH_COOKIE_SECRET;
    assert.throws(() => sealCookieToken(sampleJwt, "droneops:access"), /AUTH_COOKIE_SECRET/);

    process.env.AUTH_COOKIE_SECRET = "too-short-secret";
    assert.throws(() => sealCookieToken(sampleJwt, "droneops:access"), /AUTH_COOKIE_SECRET/);

    process.env.AUTH_COOKIE_SECRET = "a-valid-production-cookie-secret-with-at-least-32-chars";
    const sealed = sealCookieToken(sampleJwt, "droneops:access");
    assert.equal(unsealCookieToken(sealed, "droneops:access"), sampleJwt);
  } finally {
    process.env.NODE_ENV = previousEnv;
    if (previousSecret === undefined) delete process.env.AUTH_COOKIE_SECRET;
    else process.env.AUTH_COOKIE_SECRET = previousSecret;
  }
});
