# `/api/auth/session` caller counter (D-Z7 Gate A) — temporary

**Status:** inert in code. It is active only after a separate, owner-authorized activation commit sets the window.

## What it is

Before `GET /api/auth/session` is retired, this counter measures whether Production traffic depends on cookie-only
authentication there. It counts all three handlers (GET, POST, DELETE), so GET can be compared with normal app
traffic. HEAD, which Next.js serves through the GET handler, is counted under its own `HEAD` key.

- Code: `lib/auth/sessionCallerCounter.ts`, `lib/auth/sessionCallerCounterConfig.ts`, and the wrap at the bottom of
  `app/api/auth/session/route.ts`.
- Tests: `lib/auth/__tests__/sessionCallerCounter*.spec.ts` and
  `app/api/auth/session/__tests__/sessionRouteCallerCounter.spec.ts`.

## What it stores

There is one Firestore document per UTC day, `opsSessionCallerCounts/auth-session_<YYYY-MM-DD>`, with these fields:

| Field | Value |
|---|---|
| `endpoint` | `"/api/auth/session"` |
| `day` | `"YYYY-MM-DD"` |
| `schemaVersion` | `1` |
| `expireAt` | that document's own UTC day (00:00Z) + 7 days |
| `counts` | a map of `<METHOD>__<cred>__<statusClass>` → integer |

The key components:

- **`METHOD`** is one of `GET`, `HEAD`, `POST` or `DELETE`.
- **`cred`** is one of `bearer_only`, `cookie_only`, `both`, `neither`, `other_auth_only` or
  `other_auth_and_cookie`. It records credential presence only.
- **`statusClass`** is one of `2xx`, `3xx`, `4xx`, `5xx` or `other`, from the response actually returned.

It never stores cookie or token values, uid, email, IP, user agent, path, query or body. There is no per-request
record.

A failed or timed-out count logs one line, `[session-caller-counter] count not recorded`, with `reason` (`unavailable`,
`error` or `timeout`) and, when known, the lost closed-enum `key`. Report those failure-log counts alongside the
Firestore totals.

## Access

The collection is written only by the Admin SDK. `firestore.rules` has no rule for it, so the catch-all
`match /{document=**} { allow read, write: if false; }` denies all client access. No API route reads it. Reads are by
the project owner in the Firebase console. The real read boundary is Firebase console / Google Cloud IAM access to the
project, not the rules file.

## Activation preconditions (all verified read-only before the activation commit merges)

1. **TTL policy exists.** A Firestore TTL policy on `opsSessionCallerCounts.expireAt` is active, checked read-only
   (e.g. `gcloud firestore fields ttls list`). Creating it is an owner action. Without it, do not activate.
2. **Live rules checked.** The deployed Firestore ruleset (not just the git file; they have drifted before) is captured
   read-only and confirmed to end in the catch-all deny, with no rule matching `opsSessionCallerCounts`.
3. **No release-candidate deploy during the window.** Order: window → analysis → removal commit → release candidate
   rebased onto the removal commit.

## Activation, removal and data deletion

1. **Activate.** An owner-authorized commit sets `SESSION_CALLER_COUNTER_WINDOW` to a UTC window of at most 7 days.
   It also sets `SESSION_CALLER_COUNTER_REMOVE_BY_UTC` to no later than the window end + 14 days. Tests enforce both
   limits.
2. **Collection stops at the window end on its own.** No deploy is needed to stop it.
3. **Remove the code.** A removal commit deletes both modules, their specs and the route wrap. It restores
   `export async function GET/POST/DELETE`. A test fails once the removal deadline has passed and the code still
   exists.
4. **Delete the data.** The TTL policy deletes each document about 7 days after its day. If any document remains
   (TTL absent or lagging), the owner deletes it in the Firebase console no later than the removal commit day.

Zero counts do not prove that nothing depends on the endpoint. A low-frequency or scheduled consumer may not call it
within 7 days.
