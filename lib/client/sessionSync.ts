/**
 * Auth Lifecycle Hardening, Step 6.4/6.5/6.9 — client-side session-cookie
 * synchronization primitives.
 *
 * These are the ONLY functions in the app that call `POST`/`DELETE`/`GET
 * /api/auth/session`. `AuthProvider.tsx`, `app/login/page.tsx`, and
 * `app/signup/page.tsx` all go through this module rather than calling
 * `fetch` directly, so the synchronization contract (always verify the
 * server-returned uid; always fail closed by clearing the session on any
 * mismatch or error; never leave a half-established cookie) is enforced in
 * exactly one place.
 *
 * Deliberately framework-agnostic: `MinimalAuthUser` is a structural subset
 * of Firebase's `User` (just `uid` + `getIdToken`), so these functions are
 * fully unit-testable with a plain mock object — no Firebase SDK, no DOM.
 */

import { logAuthSessionClientEvent } from "./authSessionTelemetry";
import { claimSessionIdentity, isClaimedByAnotherIdentity, isNoLongerCurrentIdentity, markSessionSignedOut } from "./sessionIdentityMarker";

const SESSION_ENDPOINT = "/api/auth/session";

export interface MinimalAuthUser {
  readonly uid: string;
  getIdToken(forceRefresh?: boolean): Promise<string>;
}

export type SessionSyncOutcome =
  | { ok: true; uid: string }
  | { ok: false; reason: "network_error" | "timeout" | "server_error" | "invalid_response" | "uid_mismatch" | "superseded" };

/**
 * Longest wait for one session POST, answer body included. The route has no
 * deadline of its own. Its slowest step, firebase-admin's createSessionCookie
 * call, is limited to 25 s by that SDK; a cold instance also exchanges a token
 * and fetches public keys, which have no limit but normally take well under a
 * second. 60 s is more than twice the 25 s, so a slow but healthy answer is
 * not cut off.
 */
export const SESSION_POST_TIMEOUT_MS = 60_000;

/**
 * Longest wait for the ID token. The Firebase SDK gives up by itself after
 * 30 s (60 s on mobile) and that stays a network error; this only covers a
 * promise that never settles, so it is deliberately longer than the SDK's.
 */
export const ID_TOKEN_TIMEOUT_MS = 75_000;

/**
 * Longest wait for the cookie clear inside a sync. The DELETE does no work
 * beyond expiring the cookie. An unconfirmed clear before a POST is repeated
 * by the next sync unless the POST succeeds; an unconfirmed clear after the
 * last timeout ends in a sign-out, which sends a DELETE without a limit.
 */
export const SESSION_CLEAR_TIMEOUT_MS = 10_000;

class SyncTimeoutError extends Error {}

async function withTimeout<T>(work: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new SyncTimeoutError());
      onTimeout?.();
    }, ms);
  });
  try {
    return await Promise.race([work, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * P-1 — the session requests this tab still has open. The latest intent wins:
 * a clear cancels every pending sync, and a sync cancels every pending clear and
 * any sync of another account. Syncs of ONE account leave each other alone:
 * either answer is right, and cancelling would starve a sync whose own token
 * refresh starts the next one. A cancelled request can no longer change the
 * cookie in this tab; the marker (`lib/auth/sessionIdentityMarker.ts`) covers
 * the other tabs.
 */
const pendingSyncs = new Map<AbortController, string>();
const pendingClears = new Set<AbortController>();

export function cancelPendingSessionSync(exceptUid?: string): void {
  for (const [controller, uid] of pendingSyncs) {
    if (uid !== exceptUid) controller.abort();
  }
}

interface SessionSyncOptions {
  /** Non-sensitive operation-generation number (see `authGeneration.ts`), logged only for correlating client/server telemetry — never an identity value. */
  generation?: number;
  /**
   * False for a token refresh of an account this tab already had. A refresh
   * must not bring an account back that another tab has signed out or
   * replaced; only a new sign-in (default) may claim the browser's session.
   */
  newIdentity?: boolean;
  /**
   * Whether the FIRST attempt forces a new ID token (default true, Step 6.5).
   * A forced refresh fires `onIdTokenChanged` here and in every other tab of
   * this browser, so AuthProvider forces only the first sync of a Firebase
   * User object; later ones send the token Firebase already delivered. The
   * bounded 401 retry always forces, whatever this says.
   */
  forceRefresh?: boolean;
  /**
   * Asked once, before a refused or unusable answer clears the cookie. `true`
   * means the caller holds a newer token and syncs it next, so a plain error
   * status leaves the cookie alone. A 2xx answer that cannot be trusted
   * (malformed, or another uid) is cleared whatever this says, because it may
   * have set a cookie.
   */
  beforeFailClosed?: (reason: "server_error" | "invalid_response" | "uid_mismatch") => Promise<boolean>;
}

function isValidSessionBody(body: unknown): body is { authenticated: true; uid: string } {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { authenticated?: unknown }).authenticated === true &&
    typeof (body as { uid?: unknown }).uid === "string" &&
    (body as { uid: string }).uid.length > 0
  );
}

/**
 * Establishes (or re-establishes) the server `__session` cookie for `user`.
 * Fetches a FORCE-REFRESHED ID token (Step 6.5) unless the caller opts out, so
 * a just-completed sign-in or account switch can never send a stale token. A single, bounded
 * retry (Step 6.5's documented exception to "no infinite retry") covers the
 * one legitimate race this can hit: the token was valid when read but
 * expired in the few hundred milliseconds before the server verified it.
 *
 * On ANY failure — non-2xx, malformed body, or (critically)
 * a server-returned uid that does not match `user.uid` — this function
 * clears the cookie itself before returning failure, so a
 * caller can never accidentally leave a mismatched or half-established
 * cookie in place just by forgetting to handle the failure branch.
 *
 * The one exception is a newer sync of the same account still under way: its
 * own answer replaces or clears the cookie, and a clear could remove it.
 *
 * `superseded` is not a failure: a newer sign-in or sign-out owns the session,
 * so nothing is cleared and the caller must leave all state alone.
 *
 * Exceptions, none of which is evidence about the session: a network error
 * (pre-existing), a timeout (no answer within SESSION_POST_TIMEOUT_MS; the
 * POST is aborted, and the caller decides about the cookie), and an error status while the caller has a newer token to
 * sync (`beforeFailClosed`).
 */
export async function establishServerSession(user: MinimalAuthUser, options: SessionSyncOptions = {}): Promise<SessionSyncOutcome> {
  if (options.newIdentity === false && isNoLongerCurrentIdentity(user.uid)) {
    cancelPendingSessionSync();
    return supersededOutcome(options);
  }
  cancelPendingSessionSync(user.uid);
  for (const clear of pendingClears) clear.abort();
  claimSessionIdentity(user.uid);
  const controller = new AbortController();
  pendingSyncs.set(controller, user.uid);
  try {
    return await runSync(user, options, controller);
  } finally {
    pendingSyncs.delete(controller);
  }
}

function supersededOutcome(options: SessionSyncOptions): SessionSyncOutcome {
  logAuthSessionClientEvent("stale_auth_operation_discarded", { route: SESSION_ENDPOINT, operationGeneration: options.generation });
  return { ok: false, reason: "superseded" };
}

async function runSync(user: MinimalAuthUser, options: SessionSyncOptions, controller: AbortController): Promise<SessionSyncOutcome> {
  const isSuperseded = () => controller.signal.aborted || isClaimedByAnotherIdentity(user.uid);

  logAuthSessionClientEvent("session_sync_started", { route: SESSION_ENDPOINT, operationGeneration: options.generation });

  /** `body` is undefined when the answer is not JSON. It is read inside the timeout: a stalled body hangs like a stalled POST. */
  const attempt = async (forceRefresh: boolean): Promise<{ res: Response; body: unknown }> => {
    const idToken = await withTimeout(user.getIdToken(forceRefresh), ID_TOKEN_TIMEOUT_MS);
    // Never send a sync that a sign-out or switch overtook during the token read.
    if (isSuperseded()) throw new Error("superseded");
    const post = async () => {
      const res = await fetch(SESSION_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify({ idToken }),
        signal: controller.signal,
      });
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        body = undefined;
      }
      return { res, body };
    };
    return withTimeout(post(), SESSION_POST_TIMEOUT_MS, () => controller.abort());
  };
  const failClosed = async (reason: "server_error" | "invalid_response" | "uid_mismatch"): Promise<SessionSyncOutcome> => {
    const newerTokenNext = (await options.beforeFailClosed?.(reason)) ?? false;
    const open = [...pendingSyncs.keys()];
    const newerSyncOpen = open.indexOf(controller) < open.length - 1; // a Map keeps the order of starting
    if (!newerSyncOpen && !(newerTokenNext && reason === "server_error")) await clearSessionCookie(SESSION_CLEAR_TIMEOUT_MS);
    return { ok: false, reason };
  };

  let res: Response;
  let body: unknown;
  try {
    ({ res, body } = await attempt(options.forceRefresh ?? true));
    if (res.status === 401) {
      // Bounded, single retry — documented token-expiration race only.
      ({ res, body } = await attempt(true));
    }
  } catch (err) {
    // Our own timeout aborts the controller too, but another account's claim still outranks it.
    if (err instanceof SyncTimeoutError ? isClaimedByAnotherIdentity(user.uid) : isSuperseded()) return supersededOutcome(options);
    if (err instanceof SyncTimeoutError) {
      logAuthSessionClientEvent("session_sync_failed", { route: SESSION_ENDPOINT, failureCategory: "timeout", operationGeneration: options.generation });
      return { ok: false, reason: "timeout" };
    }
    logAuthSessionClientEvent("session_sync_failed", { route: SESSION_ENDPOINT, failureCategory: "network_error", operationGeneration: options.generation });
    return { ok: false, reason: "network_error" };
  }

  if (isSuperseded()) return supersededOutcome(options);

  if (!res.ok) {
    logAuthSessionClientEvent("session_sync_failed", { route: SESSION_ENDPOINT, failureCategory: `http_${res.status}`, operationGeneration: options.generation });
    return failClosed("server_error");
  }

  if (isSuperseded()) return supersededOutcome(options);

  if (!isValidSessionBody(body)) {
    logAuthSessionClientEvent("session_sync_failed", { route: SESSION_ENDPOINT, failureCategory: "invalid_response", operationGeneration: options.generation });
    return failClosed("invalid_response");
  }

  if (body.uid !== user.uid) {
    // The exact desync this whole step exists to prevent — the server
    // verified SOME valid token, but not the one belonging to the uid the
    // client believes is now signed in. Never trust it; never leave it.
    logAuthSessionClientEvent("session_identity_mismatch", { route: SESSION_ENDPOINT, operationGeneration: options.generation });
    return failClosed("uid_mismatch");
  }

  logAuthSessionClientEvent("session_sync_succeeded", { route: SESSION_ENDPOINT, operationGeneration: options.generation });
  return { ok: true, uid: body.uid };
}

/**
 * Signs the browser out: clears the server `__session` cookie. Idempotent — a cookie that is
 * already absent still resolves as success (the DELETE route always
 * returns 2xx). Awaited by every caller (Step 6.7's core requirement):
 * logout and account switching. Clean-up that is not a sign-out uses
 * `clearSessionCookie`.
 *
 * P-1: the browser is marked signed out, and a pending sync is cancelled,
 * before the DELETE is sent, so a late answer cannot bring the session back.
 */
export async function clearServerSession(timeoutMs?: number): Promise<boolean> {
  markSessionSignedOut();
  cancelPendingSessionSync();
  return clearSessionCookie(timeoutMs);
}

/**
 * Removes the cookie and nothing else, for a cookie that cannot be trusted while
 * the account stays signed in. Recording a sign-out here would make every open
 * tab of that account refuse to renew its session.
 *
 * With `timeoutMs`, an unanswered DELETE is aborted and reported as not
 * cleared. The abort matters: a late answer could otherwise remove the cookie
 * a newer sync has set meanwhile.
 */
export async function clearSessionCookie(timeoutMs?: number): Promise<boolean> {
  const controller = new AbortController();
  pendingClears.add(controller);
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(SESSION_ENDPOINT, { method: "DELETE", credentials: "same-origin", cache: "no-store", signal: controller.signal });
    if (res.ok) {
      logAuthSessionClientEvent("session_cleared", { route: SESSION_ENDPOINT });
      return true;
    }
    logAuthSessionClientEvent("logout_clear_failed", { route: SESSION_ENDPOINT, failureCategory: `http_${res.status}` });
    return false;
  } catch {
    logAuthSessionClientEvent("logout_clear_failed", { route: SESSION_ENDPOINT, failureCategory: controller.signal.aborted ? "timeout" : "network_error" });
    return false;
  } finally {
    clearTimeout(timer);
    pendingClears.delete(controller);
  }
}

/**
 * Reads the server's current session identity without mutating anything.
 * Returns `{ authenticated: false }` on any error — never throws — since
 * every caller uses this for a safety check, not a hard dependency.
 */
export async function getServerSessionIdentity(): Promise<{ authenticated: boolean; uid?: string }> {
  try {
    const res = await fetch(SESSION_ENDPOINT, { method: "GET", credentials: "same-origin", cache: "no-store" });
    if (!res.ok) return { authenticated: false };
    const body = await res.json();
    if (isValidSessionBody(body)) return { authenticated: true, uid: body.uid };
    return { authenticated: false };
  } catch {
    return { authenticated: false };
  }
}

/**
 * Step 6.9 — the client/server identity consistency assertion. Compares
 * the CURRENT Firebase client uid against what the server's `__session`
 * cookie actually resolves to. Intended for use right after login/switch
 * synchronization (defense in depth on top of `establishServerSession`'s
 * own check) and, optionally, on entry to an especially sensitive
 * protected route. Never logs either uid — only the fact of a mismatch.
 */
export async function verifyClientServerIdentityMatch(clientUid: string): Promise<boolean> {
  const server = await getServerSessionIdentity();
  const match = server.authenticated && server.uid === clientUid;
  if (!match) {
    logAuthSessionClientEvent("session_identity_mismatch", { route: SESSION_ENDPOINT });
  }
  return match;
}
