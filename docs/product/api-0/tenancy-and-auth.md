# Tenancy and authentication (API-0)

**Status:** design. Implemented in API-1 only after separate authorization and after the Order 6 boundary change for secrets (OD-21, OQ-1). All modules named here are **new** unless a path on the baseline is cited.

## 1. Tenancy model

```
Firebase user (uid) ──member of──▶ API Organization (org_…)   [billing + tenancy boundary]
                                        ├── Application (app_…)  [grouping: keys, webhooks, usage]
                                        │       ├── API key (cpk_live_/cpk_test_…)
                                        │       └── Webhook endpoint (whe_…)
                                        ├── Verifications (ver_…)  [stored under the org]
                                        └── Ledger, periods, settings
```

- **Organization** is the tenant. Every data-plane record lives under `apiOrganizations/{orgId}/…` or carries `orgId` and is only reachable through a key of that org.
- **Separate from Team Workspaces** (OD-2). No v1 code path reads `workspaces/`, `teams/`, `runs/` or `users/` data from an API credential. An optional org→workspace link is a future, separately authorized stage.
- **Separate from consumer billing** (OD-1). A consumer subscription on `users/{uid}` grants no API entitlement; an API subscription grants no consumer entitlement.
- **Applications** are not tenants; they partition keys, webhooks and usage inside one org. Any key in an org can read verifications of any application in that org only if it holds `verifications:read`; per-application read restriction is a key option (`app_scoped: true`, default **true**: a key reads only its own application's verifications).
- **Identifiers are not secrets.** `org_`, `app_`, `ver_`, `whe_` IDs may appear in logs and support tickets. Customer ID ≠ credential.

## 2. Roles (management plane)

Roles follow the pattern of `lib/workspaces/capabilities.ts` (`ROLE_CAPABILITIES`, `roleHasCapability`) in a **new** `lib/apiPlatform/orgCapabilities.ts`.

| Capability | owner | admin | developer | billing | viewer |
|---|---|---|---|---|---|
| `org.manage` (rename, delete org) | ✅ | — | — | — | — |
| `members.manage` | ✅ | non-owner only | — | — | — |
| `keys.test.create` | ✅ | ✅ | ✅ | — | — |
| `keys.live.create` | ✅ | ✅ | only if org setting `developersMayCreateLiveKeys` | — | — |
| `keys.revoke` | ✅ | ✅ | own keys | — | — |
| `webhooks.manage` | ✅ | ✅ | ✅ | — | — |
| `billing.manage` (plan, payment, spend limit) | ✅ | view | — | ✅ | — |
| `usage.view` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `settings.retention` (OD-10) | ✅ | ✅ | — | — | — |
| `settings.modelResponseAccess` (OD-19) | ✅ | ✅ | — | — | — |
| `data.delete` (dashboard deletion) | ✅ | ✅ | — | — | — |
| `audit.view` | ✅ | ✅ | — | — | — |

Every org has at least one `owner` at all times; the last owner cannot be removed or demoted. Role changes are audited.

### 2.1 Joining an org (invite flow)

Membership is created **only** by accepting an invitation. The flow mirrors the Team Workspace invitation modules (`lib/workspaces/invitationEmail.ts`, `invitationKey.ts`, `invitationToken.ts`, `invitationRoleAuthority.ts`, `lib/firestore/workspaceInvitations.ts`), implemented as **new** API-specific modules with their own domain separators.

1. **Invite.** An owner (any role), or an admin (non-owner roles only, checked like `invitationRoleAuthority.ts`), with a fresh session, invites an email address with a role. The email is normalized with trim + lowercase only (no dot or plus stripping, as `invitationEmail.ts`). The server writes `apiOrgInvites/{inviteId}` (`orgId`, `role`, `emailNormalized`, `tokenHash` = SHA-256 of a 256-bit random token, `invitedBy`, `expiresAt` = now + 7 days placeholder, `status: pending`) and a guard document keyed by `(orgId, emailNormalized)`, so there is at most one pending invite per address. Audit `member.invited`.
2. **Delivery.** The raw token is sent only in the invitation email (existing `RESEND_API_KEY` path). It is never persisted, logged or shown in the dashboard.
3. **Accept.** Allowed only when **all** of these hold:
   - the invitee is signed in with a fresh session (`auth_time` ≤ 15 min);
   - the Firebase account is not disabled;
   - the server-read Firebase user record has `emailVerified === true` (the same check `lib/firestore/workspaceInvitations.ts` makes);
   - the account's normalized email **equals** `emailNormalized`;
   - the presented token's SHA-256 equals `tokenHash`;
   - the invite is `pending` and not expired.

   One transaction sets the invite to `accepted` and creates `apiOrgMemberships/{membershipId}` with `tx.create()`. A replayed or concurrent acceptance fails. Audit `member.added`.
4. **Revoke / expire.** Inviters can revoke a pending invite (`member.invite_revoked`). Expired invites cannot be accepted, and a new invite replaces the guard.
5. **Limits.** An invite never grants `owner`. Ownership moves only by an existing owner promoting an existing member, with a fresh session (`member.role_changed`). There is no domain auto-join and no link-only join without the email match.

## 3. Management-plane authentication

- Routes under `/api/developer/*` (**new**) on the main app domain authenticate **only** with the existing Firebase session through `resolveRequestIdentity()` (`lib/auth/resolveRequestIdentity.ts`: cookie `__session` or bearer ID token, fails closed on mismatch).
- Any `Authorization: Bearer cpk_…` on a management route is rejected with 401 before identity resolution. A leaked API key can never create keys, webhooks or change settings.
- **Disabled Firebase accounts** obtain nothing (consistent with `docs/operations/admin-authority-tiers.md`).
- **Fresh session** (`auth_time` ≤ 15 min) for: live key creation, webhook create/update, spend-limit change, retention change, enabling model-response access, deletion, member invite, invite acceptance, member role change, ownership transfer, org deletion.
- Membership is read server-side from `apiOrgMemberships/{membershipId}`, where the ID is a domain-separated, length-prefixed SHA-256 of `(orgId, uid)`, the construction of `lib/workspaces/membershipId.ts` with its own domain separator. Client-supplied org or role values are ignored.
- The platform admin tiers do not grant org roles. SYSTEM_ADMIN has a separate metadata-only support view (OD-13) and no org membership.

## 4. API keys

### 4.1 Format
`cpk_{mode}_{keyId}_{secret}`

| Part | Content | Purpose |
|---|---|---|
| `cpk_` | fixed | Recognizable for secret scanning (OD-17) |
| `mode` | `live` or `test` | Prevents test keys reaching providers |
| `keyId` | 12 base62 chars from `crypto.randomBytes(9)` | Public lookup handle; shown as the key's prefix |
| `secret` | 43 base62 chars from `crypto.randomBytes(32)` (256 bits) | The credential |

Example prefix shown in dashboards and logs: `cpk_live_7Hk2mQ9xLp3A`.

### 4.2 Hashing: HMAC-SHA-256 with a server pepper (decided)

`hash = hex(HMAC-SHA-256(HKDF-SHA-256(pepper, "cp-api/key-verifier/v1"), "<mode>:<keyId>:<secret>"))`, stored with `hashVersion: 1`.

**Why not Argon2id.** Argon2id and other slow password hashes exist to resist offline guessing of **low-entropy** secrets. An API key secret is 256 bits from a CSPRNG; offline guessing is infeasible at any hash speed. A slow hash would add tens of milliseconds and memory pressure on every request at API volume for no security gain. **Why a pepper.** If the Firestore `apiKeys` collection leaks, hashes without the pepper are useless for verifying guesses; the pepper is held outside Firestore. **Pepper storage:** read only by the server-only secret reader `lib/apiPlatform/secrets.server.ts` (`secret-boundary.md`, owner ruling SB, reconciliation R-13), never through `lib/env.ts`. `lib/env.ts` stays byte-identical under the Order 6 lock. This reader is a scoped exception to the `CLAUDE.md` single-source rule. It takes effect only with the governance approval of the API-1 merge. A managed KMS MAC key remains an option (OD-12 alignment). **Rotation:** `API_KEY_PEPPER_PREVIOUS` is accepted during an owner-approved window (see api-key-pepper-rotation.md). Hashes are not rewritten on use: authentication is read-only. Keys created before the rotation must be replaced (rotate, or create and revoke) before the previous pepper is removed, after which they are refused.

### 4.3 Verification (constant-time)
1. Parse the bearer with a strict regex; reject on mismatch (same 401).
2. Single read `apiKeys/{keyId}`; if missing, still compute an HMAC over a dummy value so timing does not reveal existence.
3. Compute HMAC of the presented secret; compare with `crypto.timingSafeEqual` on equal-length buffers.
4. Reject with `401 invalid_api_key` unless `revokedAt` is exactly `null` (a timestamp, or a missing or malformed value, is refused), if `expiresAt` is not `null` and is not a timestamp still in the future (a missing or malformed value is refused), the key's `mode` does not match the operation (e.g. a test key on a live-only operation), the org is `canceled`, or the application is disabled.
5. Every failure in steps 1–4 returns the same `401 invalid_api_key`. After a successful match, three states return a `403` that reveals only what the key holder already knows, in this order: `403 org_suspended`; for a **live** key whose org has no active API plan, `403 live_key_requires_plan` (the same response on every data-plane route; test keys are unaffected); then `403 insufficient_scope`. The full order is the precedence table below.
6. Verification performs no writes (owner ruling R-7; `api-1a-contract-reconciliation.md`). The data plane does not maintain `lastUsedAt`.

**Precedence (owner direction Q-2, 2026-12-07).** The first matching row decides the response:

| # | Condition | Response |
|---|---|---|
| 0 | Endpoint disabled | `404`, no body; no header, secret or store read |
| 1 | A dependency the request actually needs is unavailable (the pepper set and the server clock for every request, checked before the credential is parsed; the store only once the request reaches a store read) | `503 api_unavailable`, generic |
| 2 | Credential failure (steps 1–4), including a verified key of a `canceled` org | identical `401 invalid_api_key` |
| 3 | Verified key, org `suspended` | `403 org_suspended` |
| 4 | Verified live key, no active API plan | `403 live_key_requires_plan` |
| 5 | Verified key without the route's scope | `403 insufficient_scope` |
| 6 | Unexpected failure after authentication | `500 internal_error`, generic |

No response carries a tenant identifier, account-existence signal, credential material or internal state. A malformed or missing credential never causes a store read. `429` rate limiting is a future requirement (§9.3 of the PRD), not part of API-1.

### 4.4 Scopes

| Scope | Grants | Default |
|---|---|---|
| `verifications:write` | create, cancel | ✅ |
| `verifications:read` | get result, report, compact models | ✅ |
| `verifications:delete` | `DELETE /v1/verifications/{id}` (OD-11) | — |
| `model_responses:read` | full model text with `?include=response_text`; grantable only while org model-response access is enabled (OD-19) | — |
| `usage:read` | `GET /v1/usage` | — |
| `models:read` | `GET /v1/models` (contract only: no endpoint in API-1, owner decision D-A; the scope grants nothing until that stage ships) | ✅ |

`model_responses:read` is effective only while the org's `modelResponseAccess` is enabled. Every `include=response_text` read checks the org setting at **read time**, a single org-document read the request already makes. Disabling access therefore takes effect on the next request, with no key documents edited and no bound on key count. The scope stays on the keys and becomes effective again only if an owner/admin re-enables access (audited `settings.model_response_access_changed`). Stored full text is purged within 24 h of disabling (`retention-and-deletion.md` §1(b)).

### 4.5 Lifecycle
- **Create:** secret shown once; never retrievable; audit event `api_key.created`.
- **Rotate:** one transaction creates the successor (same app, mode, scopes and `appScoped`, and the original's `expiresAt`) and sets the old key's `rotatedTo` and `expiresAt = min(existing expiry, now + overlap)`, with overlap ≤ 30 days. Overlap 0 revokes the old key at once. A key rotates at most once (`already_rotated`); a revoked, expired or malformed key is not rotated. Audit `api_key.rotated`. The customer deploys the successor within the overlap; create-and-revoke remains available.
- **Revoke:** immediate. No positive cache. A negative cache of ≤ 30 s for revoked IDs only. Webhook event `api_key.revoked`.
- **Expire:** optional `expiresAt` at creation.
- **Leak:** prefix-based scanning partners (before GA); auto-revoke on confirmed partner report, with owner notification.

## 5. Data-plane isolation rules

1. `orgId`, `appId`, `keyId`, `mode` come only from the verified key record.
2. Every Firestore path is built by one helper (**new** `lib/apiPlatform/tenantPaths.ts`) that takes the authenticated context, never a request parameter.
3. A foreign or non-existent ID returns `404 verification_not_found`.
4. Test-mode keys read only test-mode verifications, live only live.
5. Firestore rules deny all client access to every `api*` collection; Admin SDK only.
6. The data plane ignores cookies entirely (dedicated host, OD-4).

## 6. Audit events (`apiAuditEvents`)

Written in the **same transaction** as the mutation. Fields: `eventType`, `orgId`, `actor` (`{ kind: "user", uid } | { kind: "system" } | { kind: "operator", uid }`), `target` (key prefix, endpoint ID, verification ID), `before`/`after` for settings (no secrets), `requestId`, `createdAt`. Never secrets, never input or model text.

| Event | Trigger |
|---|---|
| `org.created`, `org.deleted`, `org.suspended`, `org.reactivated`, `org.canceled` | management, billing, abuse controls. `org.canceled` is written in the same transaction as the status change to `canceled`. The writer is deferred to the organization-lifecycle stage (owner direction Q-1) |
| `member.invited`, `member.invite_revoked`, `member.added`, `member.role_changed`, `member.removed` | management |
| `app.created` | management |
| `api_key.created`, `api_key.rotated`, `api_key.revoked`, `api_key.expired`, `api_key.auto_revoked` | management, system. `api_key.rotated` is written in the same transaction as the successor and the old key's update |
| `webhook.created`, `webhook.updated`, `webhook.disabled`, `webhook.secret_rotated` | management, dispatcher |
| `settings.spend_limit_changed`, `settings.retention_changed`, `settings.model_response_access_changed` | management |
| `verification.deleted`, `org.data_purged` | data plane, sweeper |
| `operator.metadata_viewed`, `operator.content_access_granted` | SYSTEM_ADMIN support view (OD-13) |
| `abuse.threshold_crossed`, `abuse.suspended` | cost-abuse controls (OD-8) |

Retention: 7 years placeholder (counsel to confirm).

## 7. Proposed Firestore collections (all new)

| Path | Key fields | Writers |
|---|---|---|
| `apiOrganizations/{orgId}` | `name`, `status`, `plan`, `stripeCustomerId`, `spendLimitUsd`, `retention { inputsRetainAllowed, resultsDays, evidenceDays }`, `modelResponseAccess`, `developersMayCreateLiveKeys`, `abuseState`, `createdBy`, `createdAt` | management, billing webhook, abuse controls |
| `apiOrgMemberships/{membershipId}` | `orgId`, `uid`, `role`, `status`, `addedBy`, `addedAt`, `inviteId` | management (invite acceptance) |
| `apiOrgInvites/{inviteId}` + guard doc per `(orgId, emailNormalized)` | `orgId`, `role`, `emailNormalized`, `tokenHash`, `invitedBy`, `expiresAt`, `status` | management |
| `apiApplications/{appId}` | `orgId`, `name`, `status`, `createdAt` | management |
| `apiKeys/{keyId}` | `keyId`, `orgId`, `appId`, `mode`, `scopes[]` (canonical: unique, sorted), `appScoped`, `hash`, `hashVersion` (`1`), `prefix`, `createdBy`, `createdAt`, `expiresAt` (`null` = no expiry, else an integer ms timestamp), `revokedAt` (`null` while active), `revokedBy` (`null` until revoked), `rotatedTo` (`null` until rotated). `expiresAt`, `revokedAt` and `rotatedTo` must be present with an explicit `null` when unset: a record missing any of them is invalid and is refused by authentication (`expiresAt`, `revokedAt`) and by rotation (all three) | management only (authentication is read-only, R-7) |
| `apiWebhookEndpoints/{endpointId}` | `orgId`, `appId`, `url`, `events[]`, `secretCiphertext`, `kmsKeyVersion`, `status`, `failureSince` | management, dispatcher |
| `apiAuditEvents/{autoId}` | §6 | same transaction as mutation |
| `apiOrganizations/{orgId}/…` | verifications, ledger, periods, idempotency, webhookDeliveries | see PRD §12.1 |

Indexes are added one at a time to `firestore.indexes.json` in the stage that needs them (PRD §12.2).
