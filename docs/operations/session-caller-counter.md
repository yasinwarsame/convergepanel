# `/api/auth/session` caller counter (D-Z7 Gate A) — temporary

**Status:** inert in code. It is active only after a separate, owner-authorized activation commit sets the window.

## What it is

Before `GET /api/auth/session` is retired, this counter measures whether Production traffic depends on cookie-only
authentication there. It counts all three handlers (GET, POST, DELETE), so GET can be compared with normal app
traffic.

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
| `expireAt` | window end + 7 days |
| `counts` | a map of `<METHOD>__<cred>__<statusClass>` → integer |

The key components:

- **`METHOD`** is one of `GET`, `POST` or `DELETE`.
- **`cred`** is one of `bearer_only`, `cookie_only`, `both`, `neither`, `other_auth_only` or
  `other_auth_and_cookie`. It records credential presence only.
- **`statusClass`** is one of `2xx`, `3xx`, `4xx`, `5xx` or `other`, from the response actually returned.

It never stores cookie or token values, uid, email, IP, user agent, path, query or body. There is no per-request
record.

## Access

The collection is written only by the Admin SDK. `firestore.rules` has no rule for it, so the catch-all
`match /{document=**} { allow read, write: if false; }` denies all client access. No API route reads it. Reads are by
the project owner in the Firebase console.

## Activation, removal and data deletion

1. **Activate.** An owner-authorized commit sets `SESSION_CALLER_COUNTER_WINDOW` to a UTC window of at most 7 days.
   It also sets `SESSION_CALLER_COUNTER_REMOVE_BY_UTC` to no later than the window end + 14 days. Tests enforce both
   limits.
2. **Collection stops at the window end on its own.** No deploy is needed to stop it.
3. **Remove the code.** A removal commit deletes both modules, their specs and the route wrap. It restores
   `export async function GET/POST/DELETE`. A test fails once the removal deadline has passed and the code still
   exists.
4. **Delete the data.** After analysis, the owner deletes the `opsSessionCallerCounts` documents. An optional
   Firestore TTL policy on `expireAt` can do this automatically, but only if the owner creates that policy.

Zero counts do not prove that nothing depends on the endpoint. A low-frequency or scheduled consumer may not call it
within 7 days.
