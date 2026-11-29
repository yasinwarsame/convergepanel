/**
 * D-Z7 Gate A — temporary AGGREGATE caller counter for `/api/auth/session` (GET, POST, DELETE).
 *
 * Purpose: before `GET /api/auth/session` is retired, observe request occurrence and credential presence there,
 * compared with the app's normal POST/DELETE traffic. It establishes neither caller identity, nor successful
 * authentication, nor dependence on the endpoint. TEMPORARY: inert by default, active only
 * inside the code-constant window in ./sessionCallerCounterConfig.ts, and scheduled for removal by a failing test.
 *
 * WHAT IS STORED — nothing but fixed-enum counts. One Firestore document per UTC day,
 * `opsSessionCallerCounts/auth-session_<YYYY-MM-DD>`, merged with
 *   { endpoint: "/api/auth/session", day: "<YYYY-MM-DD>", schemaVersion: 1, expireAt: <window end + 7 days>,
 *     counts: { "<METHOD>__<cred>__<statusClass>": FieldValue.increment(1) } }
 * Every component of the key comes from a closed enum below; no request-derived string is ever placed in a key, a
 * value, a document id or a log call. There is no per-request record.
 *
 * WHAT IS NEVER READ OR STORED — cookie or token values, uid, email, IP, user agent, path/query, bodies. Credential
 * classification inspects PRESENCE only: the `__session` cookie is "present" when the same accessor the route's own
 * auth uses (`request.cookies.get("__session")?.value`) yields a non-empty string; the Authorization header is tested
 * against /^Bearer\s+\S+/i and nothing else. The token is never split, decoded or measured.
 *
 * RESPONSE INVARIANCE — the wrapped handler's Response object is returned unchanged (same object). Outside the window
 * the wrapper is a pass-through that touches nothing. Inside it, the write is awaited for at most
 * SESSION_CALLER_COUNTER_WRITE_TIMEOUT_MS (awaited, not fire-and-forget, because Vercel may freeze the function after
 * the response and drop an unawaited write). Every counter failure — classification, Firestore unavailable, a thrown
 * or rejected write, a hung write — is caught, logged as a fixed enum reason, and never reaches the response. A
 * handler that throws still throws the same error, after being counted as 5xx.
 */

import "server-only";
import { FieldValue } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase/admin";
import { logger } from "@/lib/logger";
import {
  SESSION_CALLER_COUNTER_COLLECTION,
  SESSION_CALLER_COUNTER_ENDPOINT,
  SESSION_CALLER_COUNTER_MAX_WINDOW_MS,
  SESSION_CALLER_COUNTER_ANALYSIS_MS,
  SESSION_CALLER_COUNTER_SCHEMA_VERSION,
  SESSION_CALLER_COUNTER_WINDOW,
  SESSION_CALLER_COUNTER_WRITE_TIMEOUT_MS,
} from "./sessionCallerCounterConfig";

/**
 * HEAD is recorded separately: Next.js serves HEAD through the exported GET handler when no HEAD export exists, so the
 * GET wrapper sees both. `request.method` is only ever compared to the literal "HEAD"; it is never stored.
 */
export const COUNTED_METHODS = ["GET", "HEAD", "POST", "DELETE"] as const;
export type CountedMethod = (typeof COUNTED_METHODS)[number];

/**
 * Credential PRESENCE category — what credential FORMS the request carried, nothing more.
 * - bearer_only / cookie_only / both / neither: as named, with "bearer" meaning the strict /^Bearer\s+\S+/i form.
 * - other_auth_only / other_auth_and_cookie: an Authorization header is present (non-blank) but is NOT the strict
 *   Bearer form (e.g. "Basic …", "Bearer" with no token). Kept separate so a malformed bearer caller is visible.
 *   other_auth_and_cookie establishes only that a cookie and a non-Bearer Authorization header were both present.
 * No category establishes that any credential was valid, that the request authenticated, or who sent it.
 */
export const CREDENTIAL_CATEGORIES = [
  "bearer_only",
  "cookie_only",
  "both",
  "neither",
  "other_auth_only",
  "other_auth_and_cookie",
] as const;
export type CredentialCategory = (typeof CREDENTIAL_CATEGORIES)[number];

export const STATUS_CLASSES = ["2xx", "3xx", "4xx", "5xx", "other"] as const;
export type StatusClass = (typeof STATUS_CLASSES)[number];

/**
 * unavailable / error: the count is LOST (no write was issued, or the write was rejected).
 * timeout: the count is INDETERMINATE — the write was not confirmed within the budget and may still land later.
 */
type FailureReason = "unavailable" | "error" | "timeout";

const BEARER_PRESENT = /^Bearer\s+\S+/i;
const SESSION_COOKIE_NAME = "__session";

function parseUtc(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : NaN;
}

/** True only inside the configured window (half-open), for a window of at most 7 days, in Vercel Production. */
export function isSessionCallerCounterActive(nowMs: number): boolean {
  if (process.env.VERCEL_ENV !== "production") return false;
  const start = parseUtc(SESSION_CALLER_COUNTER_WINDOW.startUtc);
  const end = parseUtc(SESSION_CALLER_COUNTER_WINDOW.endUtc);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  if (end <= start || end - start > SESSION_CALLER_COUNTER_MAX_WINDOW_MS) return false;
  return nowMs >= start && nowMs < end;
}

/** Presence-only classification. Reads no value beyond "is it a non-empty string" / the fixed Bearer pattern. */
export function classifyCredentialPresence(authorization: string | null, sessionCookieValue: string | undefined): CredentialCategory {
  const cookie = typeof sessionCookieValue === "string" && sessionCookieValue.length > 0;
  const authPresent = typeof authorization === "string" && authorization.trim().length > 0;
  const bearer = authPresent && BEARER_PRESENT.test(authorization as string);
  if (bearer) return cookie ? "both" : "bearer_only";
  if (authPresent) return cookie ? "other_auth_and_cookie" : "other_auth_only";
  return cookie ? "cookie_only" : "neither";
}

export function statusClassOf(status: number | null): StatusClass {
  if (status === null) return "5xx"; // the handler threw; Next.js answers 500
  if (!Number.isInteger(status)) return "other";
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 300 && status < 400) return "3xx";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500 && status < 600) return "5xx";
  return "other";
}

function assertEnum(allowed: readonly string[], value: string): void {
  if (!allowed.includes(value)) throw new Error("session-caller-counter: value outside its enum");
}

/** The only string ever used as a counter field name. Every component is re-validated against its closed enum. */
export function counterKey(method: CountedMethod, cred: CredentialCategory, status: StatusClass): string {
  assertEnum(COUNTED_METHODS, method);
  assertEnum(CREDENTIAL_CATEGORIES, cred);
  assertEnum(STATUS_CLASSES, status);
  return `${method}__${cred}__${status}`;
}

export function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function counterDocId(nowMs: number): string {
  return `auth-session_${utcDay(nowMs)}`;
}

/**
 * Window-wide expiry: the SAME instant for every document of the window — window end + the analysis period — so a
 * day-1 observation is never deleted before the window closes and analysis completes (owner ruling).
 */
export function windowExpireAt(): Date {
  return new Date(parseUtc(SESSION_CALLER_COUNTER_WINDOW.endUtc) + SESSION_CALLER_COUNTER_ANALYSIS_MS);
}

export const COUNTER_LOG_LOST = "[session-caller-counter] count lost";
export const COUNTER_LOG_INDETERMINATE = "[session-caller-counter] count indeterminate";

/**
 * `bucket`, when known, is the closed-enum counter key affected; no other field is ever logged. The field is named
 * `bucket` (not `key`) because lib/logger.ts redacts any field whose name contains "key"/"secret"/"token"/"password";
 * the sanitizer is deliberately left untouched.
 */
function logFailure(reason: FailureReason, bucket?: string): void {
  try {
    const message = reason === "timeout" ? COUNTER_LOG_INDETERMINATE : COUNTER_LOG_LOST;
    logger.warn(message, bucket === undefined ? { reason } : { reason, bucket });
  } catch {
    // Logging must never be the thing that breaks a response.
  }
}

function writeIncrement(key: string, nowMs: number): Promise<void> {
  return Promise.resolve().then(async () => {
    const db = adminDb;
    if (!db) {
      logFailure("unavailable", key);
      return;
    }
    await db
      .collection(SESSION_CALLER_COUNTER_COLLECTION)
      .doc(counterDocId(nowMs))
      .set(
        {
          endpoint: SESSION_CALLER_COUNTER_ENDPOINT,
          day: utcDay(nowMs),
          schemaVersion: SESSION_CALLER_COUNTER_SCHEMA_VERSION,
          expireAt: windowExpireAt(),
          counts: { [key]: FieldValue.increment(1) },
        },
        { merge: true },
      );
  });
}

/** The method recorded for a call into the `method` wrapper: GET is split into GET and HEAD, nothing else changes. */
export function recordedMethod(method: CountedMethod, requestMethod: unknown): CountedMethod {
  return method === "GET" && requestMethod === "HEAD" ? "HEAD" : method;
}

async function recordBounded(method: CountedMethod, request: Request & { cookies?: { get(name: string): { value?: string } | undefined } }, status: number | null): Promise<void> {
  let key: string | undefined;
  try {
    const nowMs = Date.now();
    const authorization = request.headers.get("authorization");
    const cookieValue = request.cookies?.get(SESSION_COOKIE_NAME)?.value;
    key = counterKey(recordedMethod(method, request.method), classifyCredentialPresence(authorization, cookieValue), statusClassOf(status));
    const write = writeIncrement(key, nowMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), SESSION_CALLER_COUNTER_WRITE_TIMEOUT_MS);
      (timer as { unref?: () => void }).unref?.();
    });
    const outcome = await Promise.race([
      write.then(
        () => "ok" as const,
        () => "error" as const,
      ),
      timeout,
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (outcome === "timeout") {
      // The late write may still settle; make sure a late rejection is never unhandled.
      write.catch(() => undefined);
      logFailure("timeout", key);
    } else if (outcome === "error") {
      logFailure("error", key);
    }
  } catch {
    logFailure("error", key);
  }
}

/**
 * Wraps a route handler. Outside the active window this is an exact pass-through: the handler's own promise is
 * returned and nothing about the request is read. Inside it, the handler runs first and unchanged; its Response is
 * returned as the same object after a bounded, fully caught count.
 */
export function withSessionCallerCounter<Req extends Request, Res extends Response>(
  method: CountedMethod,
  handler: (request: Req) => Promise<Res>,
): (request: Req) => Promise<Res> {
  return function countedHandler(request: Req): Promise<Res> {
    let active = false;
    try {
      active = isSessionCallerCounterActive(Date.now());
    } catch {
      active = false;
    }
    if (!active) return handler(request);
    return (async () => {
      let response: Res;
      try {
        response = await handler(request);
      } catch (err) {
        await recordBounded(method, request, null);
        throw err;
      }
      await recordBounded(method, request, response.status);
      return response;
    })();
  };
}
