# API-1a contract reconciliation (D-1, C-2)

**Status:** reconciliation record for the API-1 foundation. It was opened for draft PR #327 (`feat/api-1a-foundation`); the consolidated API-1 PR supersedes drafts #326 and #327 (owner decision D-C, R-14). The API-0 docs are reviewed in #325 (CLEAN at `75c2b86`) and were **not** edited by #327. The local API-1 candidate applies the owner-approved amendments (R-12) to them. This file lists every place where the API-1a code and the agreed contract (`docs/product/api-0/tenancy-and-auth.md` and `docs/product/api-platform-prd.md` at #325 `75c2b86`) differ, the resolution, and the exact doc text to amend in a follow-up docs PR after #325 merges.

Source of the findings: the owner's API v1 quality and acceptance contract, §9 (C-2, D-1), kept with the restricted release evidence.

Field names are pinned by `lib/apiPlatform/__tests__/recordShapes.spec.ts`. Changing one is a reviewed change to that spec, to this file and to the doc.

## A. Renamed in code to match the doc (no doc change needed)

| ID | Record | Before (code) | After (code = doc) | Doc reference |
|---|---|---|---|---|
| R-1 | `apiAuditEvents` | `type`, `at`, `subject` | `eventType`, `createdAt`, `target` | tenancy-and-auth §6 |
| R-2 | `apiKeys` | `verifier` | `hash` (with `hashVersion: 1`) | tenancy-and-auth §7; PRD §7.2 |
| R-3 | `apiOrganizations` | `apiPlan` | `plan` | tenancy-and-auth §7; PRD §12.1 |
| R-3a | `apiOrgMemberships` | `createdAt` | `addedAt`, plus `addedBy` and `inviteId` (`null` for the founding owner) | tenancy-and-auth §7 |

The audit `actor` keeps the §6 shape `{ kind: "user", uid } | { kind: "system" }` (`{ kind: "operator", uid }` arrives with the OD-13 support view). `target` stays identifier-only.

A record still carrying a pre-reconciliation name is refused: a key with `verifier` and no `hash` is `invalid_api_key`, and an org with `apiPlan` and no `plan` has no plan (`live_key_requires_plan`). No such record exists, because no API-1a code has run against any real database.

### R-13. Owner ratification for the API-1 foundation (verbatim owner rulings; API1-D1 enacted 2026-12-08T21:47:43Z UTC)

Sources are the owner's own messages, quoted verbatim with UTC timestamps. The draft #325 Addendum 1 is **not** an authority for this foundation: #325 stays a draft, and its other rulings are cited below only as "proposed in draft #325, not ratified".

- **D1, organization isolation (2026-11-17T08:07:58Z):** "Retain OD-2. API organizations remain separate from Team Workspaces, with no API-key access to workspace records in v1." and "API-1 must not read existing Team Workspace data through machine credentials." Confirmed 2026-12-08T21:39:58Z: API keys cannot read Team Workspace or web-session records.
- **D2, DEP-1 (2026-11-17T08:07:58Z):** "Supersede the timing restriction in OD-20 and the current-queue dependency DEP-1 for Enterprise API initiation." and "Do not supersede OD-20's requirement for separate implementation and release authorization." This is an exception to the entry dependency. Queue stability is **not verified**.
- **D3, design authority only (2026-11-17T08:07:58Z):** "Authorize a narrowly defined API secret-configuration design and preparation of an isolated Order 6 environment-boundary correction. No general relaxation of Order 6 constraints is authorized." OQ-1: "Approve a narrow, secret-only Order 6 environment-boundary amendment, subject to independent review and separate merge authorization." D3 is design provenance only. It is not authority for the architecture, for implementation or for merge.
- **SB, secret-reader architecture (2026-11-17T12:10:17Z):** "Approve lib/apiPlatform/secrets.server.ts as the scoped API secret boundary." and "Keep lib/env.ts unchanged and preserve all existing Order 6 pinned invariants." Conditions: lazy reads, no build-time evaluation, importer and secret-name allow-lists, no logging, "No real secret creation or provisioning."
- **Decision C, Order 6 exception (owner 2026-12-08T21:39:58Z; enacted 2026-12-08T21:47:43Z):** the security-policy change that lets only `secrets.server.ts` read `API_KEY_PEPPER` and `API_KEY_PEPPER_PREVIOUS`, with `lib/env.ts` byte-locked. It authorizes code only, never secret provisioning. This is the "separate merge authorization" OQ-1 requires. It is enacted, but it has effect only when a separately authorized API-1 foundation merge lands; it authorizes no other environment-loading change.
- **B (owner 2026-12-08T21:39:58Z; enacted 2026-12-08T21:47:43Z):** this foundation's contract (R-1..R-12; T&A §4–§7; PRD §7.2, §9.2, §10.4, §12, §15; `openapi.yaml /models`) is approved for the API-1 foundation scope. G0-2: CLEAN_WITH_MINOR accepted (MINOR-1, NIT-2, NIT-3 tracked). G0-3: full OpenAPI 3.1 validation PASS.
- **D, export after cancellation (owner 2026-12-08T21:39:58Z; enacted 2026-12-08T21:47:43Z):** a signed-in, recently authenticated, role-authorized management session, read-only and audited, for the org's own data. There is no export API key. This is a design only; implementation is separate.
- **11-24 rule:** the owner's 2026-11-24T21:26:50Z PART 4 NO-GO rule (reaffirmed 2026-11-24T21:45:34Z and 2026-11-25T08:02:58Z) is preserved verbatim as a historical decision. It is superseded only for the API-1 foundation scope (S1), by the API1-D1 amendment enacted 2026-12-08T21:47:43Z (recorded with the restricted release evidence). That amendment authorizes no push, merge, Preview, deployment, secret provisioning or route.

## B. Intentional differences from the API-0 baseline (#325 stays a draft; amended by this foundation under R-13)

### R-4. Key hash construction

- **Code:** `hash = hex(HMAC-SHA256(HKDF-SHA256(pepper, info = "cp-api/key-verifier/v1"), "<mode>:<keyId>:<secret>"))`, with `hashVersion: 1` (`lib/apiPlatform/keys.ts`, `lib/apiPlatform/secrets.server.ts`).
- **Doc:** `hash = HMAC-SHA-256(pepper, secret)`.
- **Why:** the HKDF subkey keeps the raw pepper to one purpose, so the same secret can derive the list-cursor key (`cp-api/list-cursor/v1`) without key reuse (secret-boundary.md §3). Putting `mode` and `keyId` in the MAC input binds a hash to its key, so a stored hash cannot be replayed onto another key ID or mode.
- **Resolution:** keep the code. `hashVersion: 1` names this construction, and the principal refuses any other `hashVersion`.
- **Amend** tenancy-and-auth.md §4.2, first line: replace `` `hash = HMAC-SHA-256(pepper, secret)`, stored as hex with `hashVersion`. `` with `` `hash = hex(HMAC-SHA-256(HKDF-SHA-256(pepper, "cp-api/key-verifier/v1"), "<mode>:<keyId>:<secret>"))`, stored with `hashVersion: 1`. ``
- **Amend** PRD §7.2, Storage bullet: replace `` `hash = HMAC-SHA256(API_KEY_PEPPER, secret)` `` with `` `hash = HMAC-SHA256(HKDF(API_KEY_PEPPER, "cp-api/key-verifier/v1"), "<mode>:<keyId>:<secret>")` (`hashVersion: 1`) ``.

### R-5. Added capabilities

- **Code** (`lib/apiPlatform/orgCapabilities.ts`): adds `keys.orgWide.create` (owner, admin), `keys.revoke.own` (owner, admin, developer) and `settings.pipelineProcessing` (owner, admin; fresh session).
- **Doc §2 matrix:** has none of these. It expresses "developer: own keys" as a cell of `keys.revoke`. It states the org-wide rule only in PRD §7.3 ("unless created org-wide by an owner or admin").
- **Why:** each rule needs a named capability so `roleHasCapability` can enforce it in the store (defence in depth). `keys.revoke.own` makes the developer's "own keys" cell checkable. `keys.orgWide.create` enforces PRD §7.3. `settings.pipelineProcessing` is the owner/admin right to record or withdraw the org's Gemini pipeline-processing acknowledgement (proposed in draft #325 Addendum 1 D6, not ratified; checked by API-3 as `403 pipeline_processing_not_acknowledged`).
- **Not yet implemented from the doc:** `webhooks.manage`, `billing.manage`, `settings.retention`, `settings.modelResponseAccess`, `data.delete`, and the `developersMayCreateLiveKeys` org setting. They arrive with their stages. Until then a developer can never create a live key.
- **Amend** tenancy-and-auth.md §2. In the matrix, add these rows: `keys.orgWide.create` (✅ ✅ — — —); `keys.revoke.own` (✅ ✅ ✅ — —), with the `keys.revoke` row's developer cell changed from "own keys" to "—"; `settings.pipelineProcessing` (✅ ✅ — — —). Add `settings.pipelineProcessing` to the fresh-session list in §3.

### R-6. Rotation semantics

- **Code** (`rotateApiKey`): (a) a key rotates **once**: a second rotation is `already_rotated`, and under 20 parallel rotations exactly one commits (emulator-proven); (b) the successor keeps the original key's `expiresAt`, so it never outlives it; (c) the old key's overlap is capped at 30 days and never extends an earlier expiry; (d) `overlapSeconds = 0` revokes the old key immediately (`revokedAt`/`revokedBy` set); (e) the old key records `rotatedTo`.
- **Doc §4.5:** "create new key → customer deploys → revoke old. Optional `expiresAt` on the old key for overlap (max 30 days)." It says nothing about once-only rotation, successor expiry, overlap 0 or `rotatedTo`.
- **Resolution:** keep the code.
- **Amend** tenancy-and-auth.md §4.5, Rotate bullet, to read: "**Rotate:** one transaction creates the successor (same app, mode, scopes and `appScoped`, and the original's `expiresAt`) and sets the old key's `rotatedTo` and `expiresAt = min(existing expiry, now + overlap)`, with overlap ≤ 30 days. Overlap 0 revokes the old key at once. A key rotates at most once. Audit `api_key.rotated`." Also add `api_key.rotated` to the §6 event table, and add `rotatedTo` to the §7 `apiKeys` key fields.

### R-7. Previous-pepper hashes are not upgraded on use (OWNER RULING: no rehash, read-only authentication)

- **Doc §4.2:** "each successful verify under the old pepper rewrites the hash under the new one."
- **Code:** a key whose hash was made under `API_KEY_PEPPER_PREVIOUS` verifies during the rotation window. Both peppers are always computed, so the timing is equal. Its hash is **never** rewritten. Once the previous pepper is removed, such a key stops working.
- **Owner ruling R-7 (approved credential rotation policy):** automatic lazy rehash-on-read is deferred. Credential authentication stays **read-only** (no write on the auth path). Customers move by explicit key replacement and revocation. Previous-pepper support is bounded to an approved rotation period. The procedure, overlap window, emergency response, audit and rollback constraints are in **[api-key-pepper-rotation.md](api-key-pepper-rotation.md)**. Read-only authentication is pinned by `lib/apiPlatform/__tests__/principalReadOnly.spec.ts` and by the emulator case "R-7: authentication is READ-ONLY against real Firestore".
- `hashVersion` names the algorithm, not the pepper. A pepper-generation marker is a PROPOSAL gate before the first real rotation (api-key-pepper-rotation.md §11).
- **Amend** tenancy-and-auth.md §4.2, **Rotation** sentence, to read: "**Rotation:** `API_KEY_PEPPER_PREVIOUS` is accepted during an owner-approved window (see api-key-pepper-rotation.md). Hashes are not rewritten on use: authentication is read-only. Keys created before the rotation must be replaced (rotate, or create and revoke) before the previous pepper is removed, after which they are refused."

### R-8. Optional key fields are stored as explicit `null`

- **Doc §7:** `expiresAt?`, `revokedAt?`, `revokedBy?` (optional).
- **Code:** they are always present, `null` when unset. The principal **requires** `revokedAt === null` for a usable key, so a record with `revokedAt` missing (malformed) is refused, never treated as unrevoked. `lastUsedAt` is not written in API-1a (no data plane yet).
- **Amend** tenancy-and-auth.md §7, `apiKeys` row: replace `expiresAt?`, `revokedAt?`, `revokedBy?` with `expiresAt`, `revokedAt`, `revokedBy`, `rotatedTo` (each `null` when unset; a missing `revokedAt` is malformed and refused).

### R-9. Extra stored identifiers

The documents also store their own ID (`orgId` on orgs, `appId` on apps, `keyId` on keys, `membershipId` on memberships, `auditId` on audit rows), plus `createdBy` on applications. The guards compare the stored ID with the looked-up one, so a document copied to another path is refused. Audit `target` may also carry `membershipRole` (`member.added`) and `replacedCredentialPrefix` (`api_key.rotated`). Both are identifiers, never secrets.
- **Amend** tenancy-and-auth.md §7: add a sentence under the table: "Each document also stores its own ID field, which the guards compare against the path."

### R-10. Management identity (C-2) and `identity_not_verified`

- **Doc §3:** management routes authenticate "only with the existing Firebase session through `resolveRequestIdentity()`". PRD §7.4 says the same.
- **Code:** `resolveRequestIdentity()` returns no `auth_time` and no account state, and it verifies bearers without revocation checking. So the 15-minute rule could not be fed from it (audit C-2). API-1a adds `lib/auth/resolveManagementIdentity.ts`. It applies the same strict cookie/bearer rules (a parity spec runs both resolvers on every combination), verifies with revocation checking, takes `auth_time` only from the verified token, and reads the live account: `disabled === false`, plus `emailVerified === true` for **every** org management capability. `resolveRequestIdentity()` is unchanged.
- **New error code:** `403 identity_not_verified` ("Verify your email address to perform this action."). A disabled or deleted account returns `401 session_required`, the same as no session, so account existence is not revealed. A `getUser` failure returns `503 api_unavailable`.
- **Amend** tenancy-and-auth.md §3, first bullet: replace "through `resolveRequestIdentity()` (`lib/auth/resolveRequestIdentity.ts`: cookie `__session` or bearer ID token, fails closed on mismatch)" with "through `resolveManagementIdentity()` (`lib/auth/resolveManagementIdentity.ts`): the `resolveRequestIdentity()` cookie/bearer consistency rules, verification with revocation checking, `auth_time` from the verified token, and a live account read requiring `disabled === false` and `emailVerified === true` (`403 identity_not_verified`)". Make the same change in PRD §7.4, and add `identity_not_verified` to the PRD §9.5 error table and the OpenAPI error catalog (audit C-4).

### R-11. Management identity: decisions and deferred items (API-1a validation round)

- **Transient verifier failure → `503 api_unavailable`.** The exact firebase-admin codes are `auth/internal-error`, `app/internal-error`, `app/network-error` and `app/network-timeout`. Every other verification error stays `401 session_required`. Both outcomes are denials (fail closed). The 503 only stops an outage from telling a client to sign in again. Limitation: firebase-admin reports a Google public-key fetch failure as `auth/argument-error`, which cannot be told apart from a forged token, so that outage still answers 401.
- **`reason` is non-enumerable** on a resolver failure. `JSON.stringify`, spread and `Object.keys` carry only `ok` and `code`. Routes respond with `apiErrorResponse(result.code)`.
- **Own fields only.** `authorizeOrgManagement` (identity and membership) and `requireApiPrincipal` (key, org, app, plan) read null-prototype copies of the records' own fields, so an inherited property never satisfies a check.
- **Deferred: type-enforced identity provenance** (a branded type that only the resolver can produce). `lib/apiPlatform` may import nothing outside itself, and the resolver may not import `lib/apiPlatform`, so a shared brand would need an ambient global declaration or a boundary-spec change. It would also be type-only: `as` can forge it, and the jest specs are transpile-only. `authorizeOrgManagement` instead re-checks every identity field at runtime (well-formed uid, integer non-future `auth_time`, `disabled === false`, `emailVerified === true`, freshness), and it always reads membership server-side. Revisit when the first management route is added: the route module is the one place that can import both.

### R-12. API-1 contract closure (owner technical directions, 2026-12-07)

The owner approved these directions on 2026-12-07. They are technical directions: they do not amend the 11-24 governance gate and do not authorize remote integration.

- **DOC-1 Suspension:** every request with a verified key of a suspended org, reads included, gets `403 org_suspended` (PRD §10.4).
- **DOC-2 Cancellation:** access ends when the status change to `canceled` is committed. Every key gets the identical `401`. There is no grace period.
- **DOC-3:** authentication performs no writes, so the data plane does not maintain `lastUsedAt`.
- **DOC-4:** the `GET /v1/models` contract is `ModelCatalogV1`. `ModelList`/`Model` are kept unreferenced for the deferred model-selection and processing-disclosure contract. API-1 ships **no** `/v1/models` implementation (owner decision D-A, R-14): the contract stays the approved design for the later, separately authorized stage that serves it.
- **DOC-5:** IP signals throttle and alert only. There is no IP-only lockout. A limiter outage gives `503`.
- **Q-1:** the `org.canceled` audit event is atomic with the future cancellation transition. The writer is deferred, and no timestamp is back-filled.
- **Q-2:** precedence table in tenancy-and-auth.md §4.3. `429` is future.
- **Q-3:** `pipeline_providers` disclosure is preserved and moves to a versioned contract approved before any endpoint accepts customer content (PRD §9.2).
- **Q-4:** the pepper is read only by `secrets.server.ts`. `lib/env.ts` stays under the Order 6 byte lock, and the exception is subject to governance approval. Amended: T&A §4.2 and PRD §7.2, §14 (webhook KMS fallback) and §15.1. The OD-21 and OQ-1 decision-log rows are historical and left as written; for secrets they are superseded by secret-boundary.md.

Pinned by `lib/apiPlatform/__tests__/contractClosure.spec.ts`, `principalPrecedence.spec.ts` and `docReferences.spec.ts` (contract text).

### R-14. Owner decisions for API-1 final preparation (2026-12-17)

- **D-A, `/v1/models`:** the experimental library-only handler and its static catalog module are removed from API-1. An unused endpoint is not shipped merely because it is disabled. The `ModelCatalogV1` contract (DOC-4) is kept as design; serving it is a later stage with its own authorization, tests and review.
- **D-B, pepper outage:** `503 api_unavailable` for every request while the API-key pepper set is unavailable or misconfigured is accepted (fail closed; no fallback hashing or comparison). The server clock is treated the same way. Precedence: tenancy-and-auth.md §4.3, row 1. Recovery, rotation compatibility and monitoring: api-key-pepper-rotation.md §3a.
- **D-C, pull requests:** one consolidated API-1 PR. Drafts #326 and #327 are closed as superseded only after it exists and its coverage of both scopes is verified.
- **D-D:** Preview B/C preparation only (no execution or external exposure without separate authorization); S4 external-activation gates stay in force; MINOR-1 stays open.

## C. Not differences (checked)

- Collections: `apiOrganizations`, `apiApplications`, `apiKeys`, `apiOrgMemberships`, `apiAuditEvents` match §7.
- Audit is written in the same transaction as the mutation (§6), proven against the emulator (`store.emulator.spec.ts`). The 20-way rotate and revoke races each produce exactly one audit row.
- `plan` has no shape in the doc. API-1a stores `{ planId, status }` and enables live keys only for a compile-time-approved `planId` (`lib/apiPlatform/apiPlans.ts`, currently empty). If the docs PR wants to document the shape, add to §7: "`plan`: `{ planId, status: "active" | "inactive" } | null`".
