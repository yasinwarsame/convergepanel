/** P-1 — browser side of `lib/auth/sessionIdentityMarker.ts` (see there for why this exists). */

import { SESSION_IDENTITY_COOKIE, SIGNED_OUT_MARKER, sessionIdentityMarkerFor } from "@/lib/auth/sessionIdentityMarker";

/** Longer than the 5-day `__session`, so a cookie never outlives the marker written before it. */
const MARKER_MAX_AGE_SECONDS = 60 * 60 * 24 * 6;

function readMarker(): string | undefined {
  if (typeof document === "undefined") return undefined;
  const prefix = `${SESSION_IDENTITY_COOKIE}=`;
  const pair = document.cookie.split("; ").find((c) => c.startsWith(prefix));
  if (pair === undefined) return undefined;
  try {
    return decodeURIComponent(pair.slice(prefix.length));
  } catch {
    return undefined;
  }
}

function writeMarker(value: string): void {
  if (typeof document === "undefined") return;
  document.cookie = `${SESSION_IDENTITY_COOKIE}=${encodeURIComponent(value)}; Path=/; Max-Age=${MARKER_MAX_AGE_SECONDS}; SameSite=Lax; Secure`;
}

export function hasSessionIdentityMarker(): boolean {
  return readMarker() !== undefined;
}

export function claimSessionIdentity(uid: string): void {
  writeMarker(sessionIdentityMarkerFor(uid));
}

export function markSessionSignedOut(): void {
  writeMarker(SIGNED_OUT_MARKER);
}

/** Another tab has signed in as a different account. */
export function isClaimedByAnotherIdentity(uid: string): boolean {
  const marker = readMarker();
  return marker !== undefined && marker !== SIGNED_OUT_MARKER && marker !== sessionIdentityMarkerFor(uid);
}

/** Another tab has signed out, or signed in as a different account. */
export function isNoLongerCurrentIdentity(uid: string): boolean {
  const marker = readMarker();
  return marker !== undefined && marker !== sessionIdentityMarkerFor(uid);
}
