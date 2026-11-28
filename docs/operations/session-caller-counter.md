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
| `expireAt` | the SAME instant for every document of a window: window end + 7 days (analysis period) |
| `counts` | a map of `<METHOD>__<cred>__<statusClass>` → integer |

The key components:

- **`METHOD`** is one of `GET`, `HEAD`, `POST` or `DELETE`.
- **`cred`** is one of `bearer_only`, `cookie_only`, `both`, `neither`, `other_auth_only` or
  `other_auth_and_cookie`. It records credential presence only.
- **`statusClass`** is one of `2xx`, `3xx`, `4xx`, `5xx` or `other`, from the response actually returned.

Each request makes one `set({...}, { merge: true })` with `FieldValue.increment(1)`: a server-side atomic increment
with no read-modify-write, so concurrent requests do not lose updates. Firestore's soft limit is about 1 sustained
write per second per document. Bursts above it raise write latency; past the 250 ms budget the count is abandoned
(undercount) and logged with its key.

It never stores cookie or token values, uid, email, IP, user agent, path, query or body. There is no per-request
record.

A failed or timed-out count logs one line, `[session-caller-counter] count not recorded`, with `reason` (`unavailable`,
`error` or `timeout`) and, when known, the lost closed-enum `key`. Report those failure-log counts alongside the
Firestore totals.

## Access

The collection is written only by the Admin SDK. `firestore.rules` has no rule for it, so the catch-all
`match /{document=**} { allow read, write: if false; }` denies all client access. No API route reads it. Reads are by
the project owner (or an owner-authorized reader) in the Firebase console. The real read boundary is Firebase console / Google Cloud IAM access to the
project, not the rules file.

## Activation preconditions (all checked read-only before the activation commit merges)

1. **Deletion mechanism fixed.** Either:
   - an ACTIVE Firestore TTL policy on `opsSessionCallerCounts.expireAt` exists, checked read-only (e.g.
     `gcloud firestore fields ttls list`); or
   - the owner commits to deleting the documents manually by window end + 7 days.

   None exists today: the only Production TTL policy is `admin_sessions.expiresAt`. Creating one needs separate owner
   authorization.
2. **Live rules checked.** The owner, or an authorized reader, captures the live ruleset in the Firebase console, not
   just the git file (they have drifted before). Confirm that the catch-all deny is present and that no rule matches
   `opsSessionCallerCounts`.
3. **Service identity can write.** Confirm that the Production Admin service identity (the account in
   `FIREBASE_SERVICE_ACCOUNT_*`) has Firestore write, e.g. `roles/datastore.user`.
4. **No release-candidate deploy during the window.** Order: window → analysis → removal commit → release candidate
   rebased onto the removal commit.

## Analysis (privacy-minimised)

- **Who reads:** the owner, or an owner-authorized reader, in the Firebase console under existing IAM. No app route
  reads the data.
- **What is exported:** only each day's `counts` map, aggregated per key over the window. Nothing else is exported.
- **Where results go:** the D-Z7 evidence record, as counts only, next to the per-key "count not recorded" log counts.

## Activation, removal and data deletion

1. **Activate.** An owner-authorized commit sets `SESSION_CALLER_COUNTER_WINDOW` to a UTC window of at most 7 days.
   It also sets `SESSION_CALLER_COUNTER_REMOVE_BY_UTC` to no later than the window end + 14 days. Tests enforce both
   limits.
2. **Collection stops at the window end on its own.** No deploy is needed to stop it.
3. **Analysis** runs within 7 days after the window end. All documents expire together at window end + 7 days, so no
   observation is deleted before analysis.
4. **Delete the data.** If an ACTIVE TTL policy exists, it deletes the documents, typically within 24 h after
   `expireAt`. Otherwise the owner deletes them in the Firebase console by window end + 7 days.
5. **Remove the code.** A removal commit deletes both modules, their specs and the route wrap. It restores
   `export async function GET/POST/DELETE`. A test fails once the removal deadline has passed and the code still
   exists.

## Interpretation

Carrying a cookie never implies that a request was authenticated. A cookie-presenting GET/HEAD shows that the request
was observed and that the credential type was present. It does not show cookie dependency.

Cookie dependency is PROVEN only by identifying the caller, which this counter cannot do. Otherwise dependency stays
UNKNOWN.

Zero counts do not prove that nothing depends on the endpoint. A low-frequency or scheduled consumer may not call it
within 7 days.
