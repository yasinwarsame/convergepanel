/**
 * P-1 — which account this browser currently means to be signed in as.
 *
 * A `Set-Cookie` is applied when it arrives, not when it was asked for, so a
 * slow session POST for account A can put A's `__session` back after a logout
 * or after account B signed in. Cancelling the request closes that in the tab
 * that sent it, but not for a tab that has not noticed the change yet. The
 * client therefore also writes this marker, a cookie every tab shares, at the
 * moment the identity changes. The server refuses a valid `__session` that
 * belongs to a different account than the marker names, or to any account
 * after a logout.
 *
 * The marker can only take authority away. It is client-written and proves
 * nothing: `__session` is still fully verified, and an absent marker (older
 * client, non-browser caller) leaves every decision as it was.
 */

export const SESSION_IDENTITY_COOKIE = "cp_session_identity";
export const SIGNED_OUT_MARKER = "0";

export function sessionIdentityMarkerFor(uid: string): string {
  return `1${uid}`;
}

/** True when the browser has moved on from the account a verified `__session` belongs to. */
export function isSessionSuperseded(marker: string | undefined, sessionUid: string): boolean {
  return marker !== undefined && marker !== sessionIdentityMarkerFor(sessionUid);
}

/** Thrown for a genuine cookie the browser has moved on from. Callers treat it as any other invalid cookie (401). */
export class SessionSupersededError extends Error {
  readonly code = "session/superseded";
  constructor() {
    super("The session cookie does not belong to the current identity.");
  }
}
