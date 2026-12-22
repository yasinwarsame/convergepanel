/**
 * P-1 — which account this browser currently means to be signed in as.
 *
 * A `Set-Cookie` is applied when it arrives, not when it was asked for, so a
 * slow session POST for account A can put A's `__session` back after a logout
 * or after account B signed in. Cancelling the request closes that in the tab
 * that sent it, but not for a tab that has not noticed the change yet. The
 * client therefore also writes this marker, a cookie every tab shares, when a
 * sign-in or token sync starts and when the user signs out. The server refuses
 * a valid `__session` that belongs to a different account than the marker
 * names, or to any account after a logout.
 *
 * The marker can only take authority away. It is client-written and proves
 * nothing: `__session` is still fully verified.
 *
 * Without a marker, `__session` alone is refused too: it may be a leftover that
 * nothing has superseded in writing (a tab running an older client, a marker
 * the browser dropped). The next sync writes the marker. A request that also
 * carries an ID token is decided by that token, which must verify and name the
 * same account, so older tabs, which send both, keep working. Not once a newer
 * tab has written a marker for another account: an older tab that then switches
 * accounts is refused, token included, until any page loads the current client.
 *
 * The `__Host-` prefix stops a sibling subdomain from planting one. It needs
 * `Secure`, which `__session` always has as well.
 */

export const SESSION_IDENTITY_COOKIE = "__Host-cp_session_identity";
export const SIGNED_OUT_MARKER = "0";

export function sessionIdentityMarkerFor(uid: string): string {
  return `1${uid}`;
}

/**
 * True when a verified `__session` must not be accepted: the browser has moved
 * on from its account, or nothing says that it has not. `idTokenAlsoRequired` is
 * only for a caller that refuses the request unless an ID token in it verifies
 * for the same account.
 */
export function isSessionSuperseded(marker: string | undefined, sessionUid: string, idTokenAlsoRequired = false): boolean {
  if (marker === undefined) return !idTokenAlsoRequired;
  return marker !== sessionIdentityMarkerFor(sessionUid);
}

/** Thrown for a genuine cookie the browser has moved on from. Callers treat it as any other invalid cookie (401). */
export class SessionSupersededError extends Error {
  readonly code = "session/superseded";
  constructor() {
    super("The session cookie does not belong to the current identity.");
  }
}
