# `/api/auth/session` caller counter (D-Z7 Gate A) — REMOVED

**Status:** the code is removed. The route is back to its pre-counter source; the counter module, its config and its
specs are deleted. No request writes to `opsSessionCallerCounts` any more. `app/api/auth/session/__tests__/
sessionCallerCounterRemoved.spec.ts` guards the removal.

**Collection ends when the removal is deployed.** The configured window was 2026-12-02T00:00Z → 2026-12-09T00:00Z. If
the removal is deployed before 2026-12-09T00:00Z, collection stops early, at the deploy time, and the observation
record must say so. The "Ordering" item below (window → analysis → removal) describes the original plan. The removal
may land before the analysis; the analysis still reads the documents that remain.

**Still open after removal:** the removal deletes no data. Documents written during the window stay until their
`expireAt` = **2026-12-16T00:00Z** (window end + 7 days; the TTL policy on `opsSessionCallerCounts.expireAt` is the
deletion mechanism). The post-expiration verification is due at **2026-12-19T00:00Z** (expireAt + 72 h). Steps 1–4 of
"Analysis, deletion and removal" below (analysis, expiry, post-expiration verification, controlled cleanup escalation)
still apply. The rest of this page is kept as the historical design record.

## What it is

Before `GET /api/auth/session` is retired, this counter **observes request occurrence and credential presence** on all
handlers of that route (GET, HEAD via the GET export, POST, DELETE). It does not establish who called, whether any
request authenticated, or whether anything depends on the endpoint.

- Code (removed): `lib/auth/sessionCallerCounter.ts`, `lib/auth/sessionCallerCounterConfig.ts`, and the wrap at the
  bottom of `app/api/auth/session/route.ts`.
- Tests (removed): `lib/auth/__tests__/sessionCallerCounter*.spec.ts` (unit, window/static, real-logger, latency) and
  `app/api/auth/session/__tests__/sessionRouteCallerCounter.spec.ts`.

## What it stores

One Firestore document per UTC day, `opsSessionCallerCounts/auth-session_<YYYY-MM-DD>`:

| Field | Value |
|---|---|
| `endpoint` | `"/api/auth/session"` |
| `day` | `"YYYY-MM-DD"` |
| `schemaVersion` | `1` |
| `expireAt` | the same instant for every document of a window: window end + 7 days |
| `counts` | map of `<METHOD>__<cred>__<statusClass>` → integer |

The key components are all closed enums:

- **`METHOD`:** `GET`, `HEAD`, `POST` or `DELETE`.
- **`cred`:** `bearer_only`, `cookie_only`, `both`, `neither`, `other_auth_only` or `other_auth_and_cookie`. This is
  credential presence only.
- **`statusClass`:** `2xx`, `3xx`, `4xx`, `5xx` or `other`.

It never stores or logs cookie or token values, uid, email, IP, user agent, path, query or body.

**Write semantics.** Each request makes one `set({...}, { merge: true })` with `FieldValue.increment(1)`. This is a
server-side atomic increment with no read-modify-write, so no updates are lost under concurrency.

**Hot document.** There is one document per day. Firestore's soft limit is about 1 sustained write/s per document,
against observed traffic of about 1.3 req/min, so sharding is not needed. Above the limit, latency rises and the
250 ms budget applies.

**Failure logs.** These are written through the real logger. The field is named `bucket` because the logger redacts
any field containing "key".

| Log line | Reasons | Meaning |
|---|---|---|
| `[session-caller-counter] count lost` `{reason, bucket}` | `unavailable`, `error` | The count was not stored. |
| `[session-caller-counter] count indeterminate` `{reason: "timeout", bucket}` | `timeout` | The write was not confirmed in 250 ms and may still land. |

Per bucket: stored ≤ true count ≤ stored + lost + indeterminate. An `error` after a server-side commit is treated as a
loss, which only widens that bound.

## Access

**Client access.** The collection is written only by the Admin SDK. The git `firestore.rules` has no rule for it, so
the catch-all `match /{document=**} { allow read, write: if false; }` would deny every Web SDK client. That proves
nothing about the DEPLOYED ruleset; see the preflight below.

**Reads.** No API route reads the collection. The real read boundary is Firebase console and Google Cloud IAM access
to the project.

## Activation preflight

Every item must be recorded as VERIFIED, with evidence, before the activation commit merges. All checks are
read-only. Until then each item is **NOT VERIFIED**.

1. **TTL policy ACTIVE (hard precondition).** Record the output of
   `gcloud firestore fields ttls list --project=<production project>`, showing:
   - collection group `opsSessionCallerCounts`;
   - field `expireAt`;
   - state `ACTIVE`.

   Today none exists (the only one is `admin_sessions.expiresAt`). Creating it needs separate owner authorization.
   Manual deletion is NOT an alternative; it is only the escalation path below.
2. **Live ruleset.** The owner, or an authorized reader, opens Firebase console → Firestore Database → Rules. Record:
   - the release name, ruleset id and last-update time of the published ruleset;
   - that the catch-all deny is present;
   - that no `match` names or wildcards `opsSessionCallerCounts` other than the catch-all.

   From that, anonymous and ordinary signed-in clients cannot read, create, update or delete in the collection. Do
   not infer PASS from the git file.
3. **Server identity roles.** In Google Cloud console → IAM, find the principal whose email is the Production Firebase
   Admin service account. Identify it by name only, never by reading the key. Record its roles:
   - it needs Firestore write, e.g. `roles/datastore.user`;
   - no broader role may be introduced for this counter.
4. **Ordering.** The sequence is: window → analysis → removal commit → release candidate rebased onto the removal.
   There is no release-candidate deploy during the window.

## Post-activation verification (metadata only; no test writes)

1. **Deployment.** The Production deployment's commit SHA contains the activation commit (GitHub deployment statuses).
2. **Day 1.** The document `auth-session_<startUtc day>` exists, with a `counts` map. Read only.
3. **Zero traffic vs not running.**
   - If no document exists by the end of day 1, check the runtime logs for `count lost` / `count indeterminate`.
   - Failure lines mean the counter runs but cannot write (for example, IAM).
   - No document and no lines means zero traffic, or the counter is not active (for example, `VERCEL_ENV` is not
     exposed).
   - Resolve which, before trusting a zero.

## Analysis, deletion and removal

1. **Analysis.** Done by the owner or an authorized reader, within 7 days after the window end.
   - Export only the per-day `counts` maps, aggregated per bucket.
   - Record counts only in the D-Z7 evidence record, alongside the lost and indeterminate log counts per bucket.
2. **Expiry.** All documents expire at window end + 7 days. TTL deletion is typically within about 24 h after that,
   and is not guaranteed.
3. **Post-expiration verification.** At `expireAt` + 72 h, confirm read-only that `opsSessionCallerCounts` holds 0
   documents. Record the count and the date.
4. **Controlled cleanup escalation.** Only if documents remain at +72 h:
   - the owner authorizes deleting them in the Firebase console;
   - record who deleted them, when, and how many.
5. **Remove the code.** Done: the removal commit deletes both modules, their specs and the route wrap.

## Interpretation

Each count establishes only that requests of that method, carrying those credential forms, reached the handler and
returned that status class. It never establishes:

- caller identity;
- that any credential was valid;
- that any request authenticated;
- that anything depends on the endpoint.

Specific points:

- **GET reads only the cookie and always returns 200,** so its status says nothing about authentication.
- **A cookie with a malformed Authorization header** establishes only that both were present.
- **Other routes are not observed.**
- **Zero in 7 days is not proof of absence.** A low-frequency or scheduled consumer may not call within the window.
