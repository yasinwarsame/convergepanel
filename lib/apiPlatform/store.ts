/**
 * API platform identity store (API-1a). Every mutation and its security audit event are written in the
 * SAME Firestore transaction (PRD §12.1 `apiAuditEvents`: "in same transaction as the mutation"), so a
 * mutation can never commit without its audit row, and vice versa.
 *
 * Callers are management routes that have ALREADY authorized the actor (management.ts). These functions
 * still enforce org binding (an app/key of another org is "not_found") and never trust caller-supplied
 * org, plan or scope beyond validation.
 */
import { newAppId, newAuditId, newOrgId, isAppId, isKeyId, isOrgId } from "@/lib/apiPlatform/ids";
import { mintApiKey, type KeyMode, type PepperSet } from "@/lib/apiPlatform/keys";
import { roleHasCapability } from "@/lib/apiPlatform/orgCapabilities";
import { appPath, auditPath, computeApiOrgMembershipId, keyPath, membershipPath, orgPath } from "@/lib/apiPlatform/tenantPaths";
import type { FirestoreLike, TransactionLike } from "@/lib/apiPlatform/firestorePort";
import {
  API_SCOPES,
  DEFAULT_KEY_SCOPES,
  isPlausibleEpochMs,
  type ApiAuditEventRecord,
  type ApiScope,
  type AuditEventType,
  type OrgRole,
} from "@/lib/apiPlatform/types";

/**
 * Scopes that cannot be granted yet: `model_responses:read` is grantable only while the org's model-response
 * access is enabled (PRD §7.3, OD-19); that setting does not exist in API-1a, so the scope is refused.
 */
const UNGRANTABLE_SCOPES: ReadonlySet<ApiScope> = new Set<ApiScope>(["model_responses:read"]);

export type StoreFailure =
  | "invalid_input"
  | "not_found"
  | "org_not_active"
  | "app_not_active"
  | "already_revoked"
  | "already_rotated"
  | "not_permitted"
  | "peppers_unavailable"
  /** Server fault, not caller input: ctx.now is not a plausible epoch-millisecond clock. Nothing is read or written. */
  | "clock_unavailable";

export type StoreResult<T> = { ok: true; value: T } | { ok: false; reason: StoreFailure };

export interface StoreContext {
  readonly db: FirestoreLike;
  readonly actorUid: string;
  readonly requestId: string;
  readonly now: number;
}

/** Max rotation overlap (tenancy-and-auth.md §4.5). */
export const MAX_ROTATION_OVERLAP_SECONDS = 30 * 24 * 3600;
const NAME_RE = /^[\p{L}\p{N} ._\-–—()&,'/]{1,80}$/u;

function audit(
  tx: TransactionLike,
  ctx: StoreContext,
  eventType: AuditEventType,
  orgId: string,
  target: ApiAuditEventRecord["target"],
): void {
  const auditId = newAuditId();
  const row: ApiAuditEventRecord = {
    auditId,
    eventType,
    orgId,
    actor: { kind: "user", uid: ctx.actorUid },
    createdAt: ctx.now,
    requestId: ctx.requestId,
    target,
  };
  tx.create(ctx.db.doc(auditPath(auditId)), row as unknown as Record<string, unknown>);
}

const validUid = (uid: unknown): uid is string => typeof uid === "string" && uid.length > 0 && uid.length <= 128;
const CLOCK_UNAVAILABLE = { ok: false, reason: "clock_unavailable" } as const;

/** Creates an org (status active, no API plan) with the actor as its single owner. */
export async function createOrganization(ctx: StoreContext, input: { name: string }): Promise<StoreResult<{ orgId: string }>> {
  if (!isPlausibleEpochMs(ctx.now)) return CLOCK_UNAVAILABLE;
  if (!validUid(ctx.actorUid) || typeof input.name !== "string" || !NAME_RE.test(input.name)) return { ok: false, reason: "invalid_input" };
  const orgId = newOrgId();
  const membershipId = computeApiOrgMembershipId(orgId, ctx.actorUid);
  await ctx.db.runTransaction(async (tx) => {
    tx.create(ctx.db.doc(orgPath(orgId)), {
      orgId, name: input.name, status: "active", plan: null, createdBy: ctx.actorUid, createdAt: ctx.now,
    });
    tx.create(ctx.db.doc(membershipPath(membershipId)), {
      membershipId, orgId, uid: ctx.actorUid, role: "owner", status: "active", addedBy: ctx.actorUid, addedAt: ctx.now, inviteId: null,
    });
    audit(tx, ctx, "org.created", orgId, {});
    audit(tx, ctx, "member.added", orgId, { membershipRole: "owner" });
  });
  return { ok: true, value: { orgId } };
}

export async function createApplication(ctx: StoreContext, input: { orgId: string; name: string }): Promise<StoreResult<{ appId: string }>> {
  if (!isPlausibleEpochMs(ctx.now)) return CLOCK_UNAVAILABLE;
  if (!isOrgId(input.orgId) || typeof input.name !== "string" || !NAME_RE.test(input.name)) return { ok: false, reason: "invalid_input" };
  const appId = newAppId();
  return ctx.db.runTransaction(async (tx) => {
    const org = await tx.get(ctx.db.doc(orgPath(input.orgId)));
    if (!org.exists) return { ok: false, reason: "not_found" } as const;
    if (org.data()?.status !== "active") return { ok: false, reason: "org_not_active" } as const;
    tx.create(ctx.db.doc(appPath(appId)), {
      appId, orgId: input.orgId, name: input.name, status: "active", createdBy: ctx.actorUid, createdAt: ctx.now,
    });
    audit(tx, ctx, "app.created", input.orgId, { appId });
    return { ok: true, value: { appId } } as const;
  });
}

export function normalizeScopes(requested: readonly unknown[] | undefined): readonly ApiScope[] | null {
  if (requested === undefined) return [...DEFAULT_KEY_SCOPES].sort();
  if (!Array.isArray(requested) || requested.length === 0 || requested.length > API_SCOPES.length) return null;
  const set = new Set<ApiScope>();
  for (const s of requested) {
    if (typeof s !== "string" || !(API_SCOPES as readonly string[]).includes(s)) return null;
    set.add(s as ApiScope);
  }
  return [...set].sort();
}

/**
 * N2: true iff a STORED scopes field is already in the canonical form createApiKey writes (a non-empty array of
 * known scopes, unique and sorted). A stored record is never normalized: anything else is refused, not repaired.
 */
export function isCanonicalStoredScopes(stored: unknown): stored is readonly ApiScope[] {
  if (!Array.isArray(stored)) return false;
  const canonical = normalizeScopes(stored as unknown[]);
  return canonical !== null && canonical.length === stored.length && canonical.every((s, i) => s === stored[i]);
}

/** Shape of a hashVersion-1 key hash (hex HMAC-SHA256); authentication never matches anything else. */
const HASH_V1_RE = /^[0-9a-f]{64}$/;

export interface CreatedKey {
  readonly keyId: string;
  readonly prefix: string;
  /** Returned ONCE to the caller for display; never stored. */
  readonly displaySecret: string;
}

interface KeyInput {
  /** The actor's org role, already resolved by authorizeOrgManagement; re-checked here (defence in depth). */
  readonly actorRole: OrgRole;
  readonly orgId: string;
  readonly appId: string;
  readonly mode: KeyMode;
  readonly scopes?: readonly unknown[];
  readonly appScoped?: boolean;
  readonly expiresAt?: number | null;
}

function validateKeyInput(input: KeyInput, now: number): readonly ApiScope[] | null {
  if (!isOrgId(input.orgId) || !isAppId(input.appId) || (input.mode !== "live" && input.mode !== "test")) return null;
  if (input.appScoped !== undefined && typeof input.appScoped !== "boolean") return null;
  if (input.expiresAt != null && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now)) return null;
  return normalizeScopes(input.scopes);
}

/** Mints a key for an active app of an active org; the key doc is tx.create'd (a keyId collision aborts). */
export async function createApiKey(ctx: StoreContext, input: KeyInput, peppers: PepperSet): Promise<StoreResult<CreatedKey>> {
  if (!isPlausibleEpochMs(ctx.now)) return CLOCK_UNAVAILABLE;
  const scopes = validateKeyInput(input, ctx.now);
  if (!scopes) return { ok: false, reason: "invalid_input" };
  if (!roleHasCapability(input.actorRole, input.mode === "live" ? "keys.live.create" : "keys.test.create")) return { ok: false, reason: "not_permitted" };
  // Org-wide keys (read every application's verifications) only by owner/admin (PRD §7.3).
  if (input.appScoped === false && !roleHasCapability(input.actorRole, "keys.orgWide.create")) return { ok: false, reason: "not_permitted" };
  if (scopes.some((s) => UNGRANTABLE_SCOPES.has(s))) return { ok: false, reason: "not_permitted" };
  const minted = mintApiKey(input.mode, peppers);
  if (!minted.ok) return { ok: false, reason: "peppers_unavailable" };
  const k = minted.key;
  return ctx.db.runTransaction(async (tx) => {
    const org = await tx.get(ctx.db.doc(orgPath(input.orgId)));
    const app = await tx.get(ctx.db.doc(appPath(input.appId)));
    if (!org.exists || !app.exists || app.data()?.orgId !== input.orgId) return { ok: false, reason: "not_found" } as const;
    if (org.data()?.status !== "active") return { ok: false, reason: "org_not_active" } as const;
    if (app.data()?.status !== "active") return { ok: false, reason: "app_not_active" } as const;
    tx.create(ctx.db.doc(keyPath(k.keyId)), {
      keyId: k.keyId, orgId: input.orgId, appId: input.appId, mode: k.mode, scopes, appScoped: input.appScoped ?? true,
      hash: k.hash, hashVersion: 1, prefix: k.prefix, createdBy: ctx.actorUid, createdAt: ctx.now,
      expiresAt: input.expiresAt ?? null, revokedAt: null, revokedBy: null, rotatedTo: null,
    });
    audit(tx, ctx, "api_key.created", input.orgId, { appId: input.appId, credentialPrefix: k.prefix });
    return { ok: true, value: { keyId: k.keyId, prefix: k.prefix, displaySecret: k.displaySecret } } as const;
  });
}

/** Immediate revocation (no positive cache anywhere). A key of another org is "not_found". */
export async function revokeApiKey(ctx: StoreContext, input: { actorRole: OrgRole; orgId: string; keyId: string }): Promise<StoreResult<{ prefix: string }>> {
  if (!isPlausibleEpochMs(ctx.now)) return CLOCK_UNAVAILABLE;
  if (!isOrgId(input.orgId) || !isKeyId(input.keyId)) return { ok: false, reason: "invalid_input" };
  const any = roleHasCapability(input.actorRole, "keys.revoke");
  if (!any && !roleHasCapability(input.actorRole, "keys.revoke.own")) return { ok: false, reason: "not_permitted" };
  return ctx.db.runTransaction(async (tx) => {
    const ref = ctx.db.doc(keyPath(input.keyId));
    const snap = await tx.get(ref);
    const d = snap.data();
    if (!snap.exists || !d || d.orgId !== input.orgId) return { ok: false, reason: "not_found" } as const;
    // keys.revoke.own: only keys the actor created (developer). Others' keys are not_found, not revealed.
    if (!any && d.createdBy !== ctx.actorUid) return { ok: false, reason: "not_found" } as const;
    if (d.revokedAt !== null && d.revokedAt !== undefined) return { ok: false, reason: "already_revoked" } as const;
    tx.update(ref, { revokedAt: ctx.now, revokedBy: ctx.actorUid });
    audit(tx, ctx, "api_key.revoked", input.orgId, { appId: String(d.appId), credentialPrefix: String(d.prefix) });
    return { ok: true, value: { prefix: String(d.prefix) } } as const;
  });
}

/**
 * Rotation: a new key with the same org/app/mode/scopes/appScoped; the old key expires after `overlapSeconds`
 * (0 = revoked now). One transaction: new key + old key update + audit.
 */
export async function rotateApiKey(
  ctx: StoreContext,
  input: { actorRole: OrgRole; orgId: string; keyId: string; overlapSeconds: number },
  peppers: PepperSet,
): Promise<StoreResult<CreatedKey>> {
  if (!isPlausibleEpochMs(ctx.now)) return CLOCK_UNAVAILABLE;
  if (!isOrgId(input.orgId) || !isKeyId(input.keyId)) return { ok: false, reason: "invalid_input" };
  // Rotation mints a replacement with the same mode and scope breadth, so it needs revoke-any plus the create right.
  if (!roleHasCapability(input.actorRole, "keys.revoke")) return { ok: false, reason: "not_permitted" };
  if (!Number.isInteger(input.overlapSeconds) || input.overlapSeconds < 0 || input.overlapSeconds > MAX_ROTATION_OVERLAP_SECONDS) {
    return { ok: false, reason: "invalid_input" };
  }
  return ctx.db.runTransaction(async (tx) => {
    const oldRef = ctx.db.doc(keyPath(input.keyId));
    const old = await tx.get(oldRef);
    const d = old.data();
    if (!old.exists || !d || d.orgId !== input.orgId) return { ok: false, reason: "not_found" } as const;
    // N2: only an explicit `revokedAt: null` is active (authentication denies anything else, principal.ts). A timestamp
    // is a revoked key; a missing or malformed value is an invalid record, never treated as active.
    if (d.revokedAt !== null) {
      return typeof d.revokedAt === "number" ? { ok: false, reason: "already_revoked" } as const : { ok: false, reason: "invalid_input" } as const;
    }
    // F2: `null` is "no expiry"; an integer timestamp (the only form createApiKey writes) is a real expiry, and one at or
    // before now is an expired key. A missing or malformed value is an invalid record, never reported as expired.
    if (d.expiresAt !== null) {
      if (typeof d.expiresAt !== "number" || !Number.isInteger(d.expiresAt)) return { ok: false, reason: "invalid_input" } as const;
      if (d.expiresAt <= ctx.now) return { ok: false, reason: "already_revoked" } as const;
    }
    // A key rotates once: a second rotation (double submit, tx retry) would fork two live successors.
    if (d.rotatedTo !== null) return { ok: false, reason: "already_rotated" } as const;
    // R5/R6/N2: the stored record is validated in full BEFORE it reaches a path builder or a successor key. Nothing is
    // defaulted or normalized from a malformed record (normalizeScopes(undefined) would grant the DEFAULT scopes), and
    // a record that authentication would reject (hashVersion other than 1, a hash that is not a v1 hash) never yields
    // a working successor.
    const mode = d.mode === "live" ? "live" : d.mode === "test" ? "test" : null;
    const scopes = isCanonicalStoredScopes(d.scopes) ? d.scopes : null;
    if (
      d.keyId !== input.keyId || !isAppId(d.appId) || !mode || !scopes || typeof d.appScoped !== "boolean" ||
      d.prefix !== `cpk_${mode}_${input.keyId}` || d.hashVersion !== 1 || typeof d.hash !== "string" || !HASH_V1_RE.test(d.hash)
    ) return { ok: false, reason: "invalid_input" } as const;
    // The successor gets exactly the stored breadth, so the actor must hold every right createApiKey requires for it.
    if (!roleHasCapability(input.actorRole, mode === "live" ? "keys.live.create" : "keys.test.create")) return { ok: false, reason: "not_permitted" } as const;
    if (d.appScoped === false && !roleHasCapability(input.actorRole, "keys.orgWide.create")) return { ok: false, reason: "not_permitted" } as const;
    if (scopes.some((s) => UNGRANTABLE_SCOPES.has(s))) return { ok: false, reason: "not_permitted" } as const;
    const appId: string = d.appId;
    const org = await tx.get(ctx.db.doc(orgPath(input.orgId)));
    const app = await tx.get(ctx.db.doc(appPath(appId)));
    if (!org.exists || !app.exists || app.data()?.orgId !== input.orgId) return { ok: false, reason: "not_found" } as const;
    if (org.data()?.status !== "active") return { ok: false, reason: "org_not_active" } as const;
    if (app.data()?.status !== "active") return { ok: false, reason: "app_not_active" } as const;
    const minted = mintApiKey(mode, peppers);
    if (!minted.ok) return { ok: false, reason: "peppers_unavailable" } as const;
    const k = minted.key;
    tx.create(ctx.db.doc(keyPath(k.keyId)), {
      keyId: k.keyId, orgId: input.orgId, appId, mode, scopes, appScoped: d.appScoped,
      hash: k.hash, hashVersion: 1, prefix: k.prefix, createdBy: ctx.actorUid, createdAt: ctx.now,
      // The successor never outlives the original's expiry (a short-lived key stays short-lived).
      expiresAt: typeof d.expiresAt === "number" ? d.expiresAt : null, revokedAt: null, revokedBy: null, rotatedTo: null,
    });
    const oldExpiry = typeof d.expiresAt === "number" ? Math.min(d.expiresAt, ctx.now + input.overlapSeconds * 1000) : ctx.now + input.overlapSeconds * 1000;
    tx.update(oldRef, input.overlapSeconds === 0
      ? { rotatedTo: k.keyId, revokedAt: ctx.now, revokedBy: ctx.actorUid }
      : { rotatedTo: k.keyId, expiresAt: oldExpiry });
    audit(tx, ctx, "api_key.rotated", input.orgId, {
      appId, credentialPrefix: k.prefix, replacedCredentialPrefix: d.prefix,
    });
    return { ok: true, value: { keyId: k.keyId, prefix: k.prefix, displaySecret: k.displaySecret } } as const;
  });
}
