"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/auth/client";

type Review = {
  missionId: string;
  advice: string;
  riskLevel: string;
  risks: string[];
  recommendation: string;
};

const STORAGE_PREFIX = "droneops:ai-review:en:";
const memoryCache = new Map<string, Review>();

function readCachedReview(key: string, missionId: string): Review | null {
  const inMemory = memoryCache.get(key);
  if (inMemory && inMemory.missionId.toLowerCase() === missionId.toLowerCase()) return inMemory;
  try {
    const raw = window.sessionStorage.getItem(`${STORAGE_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Review;
    if (
      parsed &&
      typeof parsed.missionId === "string" &&
      parsed.missionId.toLowerCase() === missionId.toLowerCase() &&
      typeof parsed.advice === "string"
    ) {
      memoryCache.set(key, parsed);
      return parsed;
    }
  } catch {
    // Ignore storage quota / private-mode restrictions.
  }
  return null;
}

function writeCachedReview(key: string, value: Review) {
  memoryCache.set(key, value);
  try {
    window.sessionStorage.setItem(`${STORAGE_PREFIX}${key}`, JSON.stringify(value));
  } catch {
    // Ignore storage quota / private-mode restrictions.
  }
}

function buildCacheKey(missionId: string, cacheKey?: string, weatherExpiresAt?: string | null): string {
  const expiresMs = weatherExpiresAt ? Date.parse(weatherExpiresAt) : Number.NaN;
  const expiryState = Number.isFinite(expiresMs) && expiresMs <= Date.now() ? "expired" : "fresh";
  return `${cacheKey ?? missionId}:${expiryState}`;
}

export default function MissionReviewAdvice({
  missionId,
  cacheKey,
  weatherExpiresAt,
}: {
  missionId: string;
  cacheKey?: string;
  weatherExpiresAt?: string | null;
}) {
  const resolvedKey = buildCacheKey(missionId, cacheKey, weatherExpiresAt);
  const [review, setReview] = useState<Review | null>(null);
  const [failedMessage, setFailedMessage] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const cached = attempt === 0 ? readCachedReview(resolvedKey, missionId) : null;
    const request = cached
      ? Promise.resolve(cached)
      : api<Review>(`/ai/mission-review/${encodeURIComponent(missionId)}`, {
          method: "POST",
          signal: controller.signal,
        });
    void request.then(result => {
      if (controller.signal.aborted) return;
      if (result.missionId.toLowerCase() !== missionId.toLowerCase()) throw new Error("Mission mismatch");
      if (!cached) writeCachedReview(resolvedKey, result);
      setReview(result);
      setFailedMessage(null);
    }).catch(error => {
      if (controller.signal.aborted) return;
      const detail = error instanceof Error && error.message.trim() ? error.message.trim() : "";
      setFailedMessage(detail || "AI review unavailable. You can continue reviewing manually.");
    });
    return () => controller.abort();
  }, [missionId, resolvedKey, attempt]);

  return <section className="approval-request-context" aria-label="AI mission review">
    <strong>AI mission review</strong>
    {review ? <>
      <p>Risk level · {review.riskLevel || "Unavailable"}</p>
      <p>{review.advice}</p>
      {review.risks.length > 0 && <ul>{review.risks.map((risk, index) => <li key={index}>{risk}</li>)}</ul>}
      {review.recommendation && <p><b>Recommendation</b> · {review.recommendation}</p>}
    </> : failedMessage ? <>
      <p role="status">{failedMessage}</p>
      <button type="button" className="module-secondary" onClick={() => { setFailedMessage(null); setAttempt(value => value + 1); }}>Retry AI review</button>
    </> : <p role="status">Preparing AI review…</p>}
  </section>;
}
