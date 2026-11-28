/**
 * D-Z7 Gate A — `/api/auth/session` caller counter: activation window and removal deadline.
 *
 * These are CODE constants, deliberately not environment variables: activating the counter is a reviewed commit that
 * edits the two window dates, never a dashboard toggle. The counter writes NOTHING unless ALL of these hold at the
 * moment of the request (lib/auth/sessionCallerCounter.ts, `isSessionCallerCounterActive`):
 *   - `startUtc <= now < endUtc` (half-open UTC interval);
 *   - `endUtc - startUtc <= 7 days` (re-checked at runtime; a longer window is treated as inert);
 *   - `process.env.VERCEL_ENV === "production"` (Preview shares Production's Firebase project).
 *
 * DEFAULT = INERT. The default window is the empty interval at the Unix epoch, so merging this code collects nothing.
 *
 * REMOVAL. `SESSION_CALLER_COUNTER_REMOVE_BY_UTC` is enforced by
 * lib/auth/__tests__/sessionCallerCounterWindow.spec.ts: once the current date passes it, that test fails for as long
 * as the counter code exists, which forces the scheduled removal commit. When the window is set, the deadline must be
 * no later than `endUtc + 14 days` (also enforced there).
 *
 * RETENTION (owner ruling). EVERY document of a window carries the SAME `expireAt = endUtc + ANALYSIS (7 days)`, so no
 * observation is deleted before analysis can complete; documents EXPIRE at endUtc + 7 days (physical TTL deletion is
 * typically within ~24 h after, not guaranteed, and is verified at expireAt + 72 h). An ACTIVE Firestore TTL policy on
 * `opsSessionCallerCounts.expireAt` is a HARD activation precondition (none exists today); owner-authorized manual
 * deletion is only the escalation if documents remain at the +72 h check.
 */

export const SESSION_CALLER_COUNTER_WINDOW = {
  startUtc: "1970-01-01T00:00:00.000Z",
  endUtc: "1970-01-01T00:00:00.000Z",
} as const;

/** The counter code must be gone by this instant whether or not it was ever activated. */
export const SESSION_CALLER_COUNTER_REMOVE_BY_UTC = "2027-01-31T00:00:00.000Z";

export const SESSION_CALLER_COUNTER_MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_CALLER_COUNTER_REMOVAL_GRACE_MS = 14 * 24 * 60 * 60 * 1000;
/** Analysis period after the window ends; every document of the window expires at endUtc + this. */
export const SESSION_CALLER_COUNTER_ANALYSIS_MS = 7 * 24 * 60 * 60 * 1000;

/** Hard upper bound on how long a counted request may wait for the counter write. */
export const SESSION_CALLER_COUNTER_WRITE_TIMEOUT_MS = 250;

/** Admin-SDK-only collection; the catch-all deny in firestore.rules covers it (no client rule matches it). */
export const SESSION_CALLER_COUNTER_COLLECTION = "opsSessionCallerCounts";
export const SESSION_CALLER_COUNTER_ENDPOINT = "/api/auth/session";
export const SESSION_CALLER_COUNTER_SCHEMA_VERSION = 1;
