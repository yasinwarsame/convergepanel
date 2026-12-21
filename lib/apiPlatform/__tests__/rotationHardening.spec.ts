/**
 * R5/R6 (independent review of b6691a4b): rotateApiKey validates the STORED key record in full before it reaches
 * a path builder or mints a successor. Legacy, malformed or disallowed records are refused with a plain
 * StoreResult, write nothing and are never normalized (no default scopes from a missing field).
 */
import { randomBytes } from "node:crypto";
import { FakeFirestore } from "@/lib/apiPlatform/__tests__/helpers/fakeFirestore";
import { createApiKey, createApplication, createOrganization, rotateApiKey, type StoreContext } from "@/lib/apiPlatform/store";
import type { PepperSet } from "@/lib/apiPlatform/keys";
import { requireApiPrincipal, type PrincipalDeps } from "@/lib/apiPlatform/principal";

/** Capabilities denied on top of the real role table (lets the orgWide/live guards be exercised for owner). */
const denied = new Set<string>();
jest.mock("@/lib/apiPlatform/orgCapabilities", () => {
  const actual = jest.requireActual("@/lib/apiPlatform/orgCapabilities");
  return { ...actual, roleHasCapability: (role: string, cap: string) => !denied.has(cap) && actual.roleHasCapability(role, cap) };
});

const peppers: PepperSet = { status: "available", current: randomBytes(32), previous: null };
const now = 1_800_000_000_000;

async function world(over: Record<string, unknown> = {}) {
  denied.clear();
  const db = new FakeFirestore();
  const ctx = (): StoreContext => ({ db, actorUid: "uid_owner", requestId: "req_test", now });
  const o = await createOrganization(ctx(), { name: "Acme" });
  if (!o.ok) throw new Error();
  const a = await createApplication(ctx(), { orgId: o.value.orgId, name: "CMS" });
  if (!a.ok) throw new Error();
  const k = await createApiKey(ctx(), { actorRole: "owner", orgId: o.value.orgId, appId: a.value.appId, mode: "test", ...over } as never, peppers);
  if (!k.ok) throw new Error(JSON.stringify(k));
  const path = `apiKeys/${k.value.keyId}`;
  const tamper = (patch: Record<string, unknown>, drop: string[] = []) => {
    const rec: Record<string, unknown> = { ...db.get(path)!, ...patch };
    for (const f of drop) delete rec[f];
    db.docs.set(path, rec);
  };
  const snapshot = () => JSON.stringify([...db.docs.entries()].sort());
  const rotate = () => rotateApiKey(ctx(), { actorRole: "owner", orgId: o.value.orgId, keyId: k.value.keyId, overlapSeconds: 60 }, peppers);
  const principalDeps: PrincipalDeps = {
    peppers: () => peppers,
    getKey: async (id) => db.get(`apiKeys/${id}`) ?? null,
    getOrg: async (id) => db.get(`apiOrganizations/${id}`) ?? null,
    getApp: async (id) => db.get(`apiApplications/${id}`) ?? null,
    now: () => now,
  };
  /** Authentication of the ORIGINAL key's real secret against the current stored record (test keys need no plan). */
  const authenticate = () =>
    requireApiPrincipal(new Headers({ authorization: `Bearer ${k.value.displaySecret}` }), "verifications:read", principalDeps);
  return { db, orgId: o.value.orgId, appId: a.value.appId, keyId: k.value.keyId, path, tamper, snapshot, rotate, authenticate };
}

async function expectRefused(w: Awaited<ReturnType<typeof world>>, reason: string) {
  const before = w.snapshot();
  const r = await w.rotate(); // resolves; never rejects
  expect(r).toEqual({ ok: false, reason });
  expect(JSON.stringify(r)).not.toMatch(/app_|org_|cpk_|Error/);
  expect(w.snapshot()).toBe(before); // nothing written: no successor, no old-key update, no audit row
}

describe("R5: rotation enforces the same scope and breadth rules as creation", () => {
  it.each([
    ["legacy ungrantable scope alongside a grantable one", ["model_responses:read", "verifications:read"]],
    ["only the ungrantable scope", ["model_responses:read"]],
  ])("%s → not_permitted, nothing written", async (_n, scopes) => {
    const w = await world();
    w.tamper({ scopes });
    await expectRefused(w, "not_permitted");
  });

  it.each([
    ["scopes field missing (must NOT become the default scopes)", null],
    ["scopes null", { scopes: null }],
    ["scopes a string", { scopes: "verifications:read" }],
    ["scopes empty", { scopes: [] }],
    ["unknown scope", { scopes: ["verifications:read", "admin:all"] }],
    ["non-string entry", { scopes: ["verifications:read", 7] }],
    ["scopes an object", { scopes: { 0: "models:read" } }],
  ])("malformed stored %s → invalid_input, nothing written", async (_n, patch) => {
    const w = await world();
    if (patch === null) w.tamper({}, ["scopes"]);
    else w.tamper(patch);
    await expectRefused(w, "invalid_input");
  });

  it.each([
    ["stored keyId differs from its path", { keyId: "ZZZZZZZZZZZZ" }],
    ["stored prefix missing", { prefix: undefined }],
    ["stored prefix of another key", { prefix: "cpk_test_ZZZZZZZZZZZZ" }],
    ["stored prefix with the wrong mode", "live-prefix"],
    ["appScoped not a boolean", { appScoped: "true" }],
    ["mode unknown", { mode: "prod" }],
  ])("%s → invalid_input, nothing written", async (_n, patch) => {
    const w = await world();
    w.tamper(patch === "live-prefix" ? { prefix: `cpk_live_${w.keyId}` } : (patch as Record<string, unknown>));
    await expectRefused(w, "invalid_input");
  });

  it("org-wide key: an actor without keys.orgWide.create cannot rotate it", async () => {
    const w = await world({ appScoped: false });
    denied.add("keys.orgWide.create");
    await expectRefused(w, "not_permitted");
  });

  it("live key: an actor without keys.live.create cannot rotate it", async () => {
    const w = await world({ mode: "live" });
    denied.add("keys.live.create");
    await expectRefused(w, "not_permitted");
  });

  it("legitimate rotations keep working and copy exactly the stored breadth", async () => {
    for (const over of [{}, { appScoped: false }, { scopes: ["verifications:delete", "verifications:read"] }, { mode: "live" }]) {
      const w = await world(over);
      const old = w.db.get(w.path)!;
      const r = await w.rotate();
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      const succ = w.db.get(`apiKeys/${r.value.keyId}`)!;
      expect({ appId: succ.appId, orgId: succ.orgId, mode: succ.mode, scopes: succ.scopes, appScoped: succ.appScoped })
        .toEqual({ appId: old.appId, orgId: old.orgId, mode: old.mode, scopes: old.scopes, appScoped: old.appScoped });
      expect(succ.prefix).toBe(`cpk_${old.mode}_${r.value.keyId}`);
      expect(w.db.get(w.path)!.rotatedTo).toBe(r.value.keyId);
    }
  });
});

describe("R6: a malformed stored appId fails closed with a StoreResult (never a rejection or path build)", () => {
  it.each([
    ["too short", "app_short"],
    ["path traversal", "../apiOrganizations/org_x"],
    ["slash inside", "app_AAAAAAAAAAAA/x"],
    ["number", 123],
    ["null", null],
    ["missing", undefined],
    ["object", { id: "app_x" }],
    ["empty", ""],
  ])("%s → invalid_input, nothing written", async (_n, appId) => {
    const w = await world();
    if (appId === undefined) w.tamper({}, ["appId"]);
    else w.tamper({ appId });
    await expectRefused(w, "invalid_input");
  });

  it("a well-formed stored appId of another org is still not_found (binding check intact)", async () => {
    const w = await world();
    const other = await world();
    w.db.docs.set(`apiApplications/${other.appId}`, other.db.get(`apiApplications/${other.appId}`)!);
    w.tamper({ appId: other.appId });
    await expectRefused(w, "not_found");
  });

  it("control: the untampered record rotates", async () => {
    const w = await world();
    expect((await w.rotate()).ok).toBe(true);
  });
});

describe("N2: rotation refuses auth-rejected records and non-canonical stored scopes (no partial writes)", () => {
  const HEX = "a".repeat(64);
  it.each([
    ["revokedAt missing", null, "invalid_input"],
    ["revokedAt undefined", { revokedAt: undefined }, "invalid_input"],
    ["revokedAt a string", { revokedAt: "never" }, "invalid_input"],
    ["revokedAt false", { revokedAt: false }, "invalid_input"],
    ["revokedAt an object", { revokedAt: {} }, "invalid_input"],
    ["revokedAt a timestamp (revoked)", { revokedAt: now - 1 }, "already_revoked"],
    ["revokedAt 0 (revoked at the epoch)", { revokedAt: 0 }, "already_revoked"],
  ])("%s → %s, nothing written", async (_n, patch, reason) => {
    const w = await world();
    if (patch === null) w.tamper({}, ["revokedAt"]);
    else w.tamper(patch);
    await expectRefused(w, reason as string);
  });

  it.each([
    ["hashVersion 2", { hashVersion: 2 }],
    ["hashVersion 0", { hashVersion: 0 }],
    ["hashVersion as the string \"1\"", { hashVersion: "1" }],
    ["hashVersion null", { hashVersion: null }],
    ["hashVersion missing", "drop:hashVersion"],
    ["hash missing", "drop:hash"],
    ["hash not a string", { hash: 1 }],
    ["hash upper-case hex", { hash: "A".repeat(64) }],
    ["hash too short", { hash: "a".repeat(63) }],
    ["hash too long", { hash: HEX + "a" }],
    // F1: HASH_V1_RE.test() coerces its argument, so a one-element array of a valid-looking hash matches the regex.
    // Only the typeof check refuses it (authentication's keyHashMatches requires a string).
    ["hash a one-element array of a valid-looking hash", { hash: [HEX] }],
    ["hash an empty array", { hash: [] }],
    ["hash an object", { hash: { hash: HEX } }],
    ["hash a number", { hash: 123 }],
    ["hash null", { hash: null }],
  ])("%s → invalid_input, nothing written", async (_n, patch) => {
    const w = await world();
    if (typeof patch === "string") w.tamper({}, [patch.slice(5)]);
    else w.tamper(patch);
    await expectRefused(w, "invalid_input");
  });

  it("F1 premise: the hash regex alone accepts a one-element array (so the typeof check is load-bearing)", () => {
    expect(/^[0-9a-f]{64}$/.test([HEX] as unknown as string)).toBe(true);
  });

  it.each([
    ["expiresAt missing", "drop:expiresAt"],
    ["expiresAt undefined", { expiresAt: undefined }],
    ["expiresAt a far-future string", { expiresAt: "2099-01-01T00:00:00Z" }],
    ["expiresAt a numeric string", { expiresAt: String(now + 60_000) }],
    ["expiresAt NaN", { expiresAt: Number.NaN }],
    ["expiresAt Infinity", { expiresAt: Number.POSITIVE_INFINITY }],
    ["expiresAt a fractional future number", { expiresAt: now + 60_000.5 }],
    ["expiresAt an object", { expiresAt: { seconds: 1 } }],
    ["expiresAt true", { expiresAt: true }],
  ])("F2: malformed %s → invalid_input (not already_revoked), nothing written", async (_n, patch) => {
    const w = await world();
    if (typeof patch === "string") w.tamper({}, [patch.slice(5)]);
    else w.tamper(patch);
    await expectRefused(w, "invalid_input");
  });

  it.each([
    ["expiresAt == now", now],
    ["expiresAt in the past", now - 1],
    ["expiresAt 0", 0],
  ])("F2: genuinely expired (%s) → already_revoked, nothing written", async (_n, expiresAt) => {
    const w = await world();
    w.tamper({ expiresAt });
    await expectRefused(w, "already_revoked");
  });

  it("F2: a valid future expiry still rotates; the successor keeps it and the old key expires at min(expiry, now+overlap)", async () => {
    for (const [expiresAt, oldExpiry] of [[now + 1, now + 1], [now + 3_600_000, now + 60_000]]) {
      const w = await world({ expiresAt });
      const r = await w.rotate();
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      expect(w.db.get(`apiKeys/${r.value.keyId}`)!.expiresAt).toBe(expiresAt);
      expect(w.db.get(w.path)!.expiresAt).toBe(oldExpiry);
    }
  });

  it.each([
    ["duplicate scope", ["verifications:read", "verifications:read"]],
    ["unsorted scopes", ["verifications:read", "models:read"]],
    ["duplicate and unsorted", ["verifications:read", "models:read", "models:read"]],
    ["unsorted with an ungrantable scope (structure is checked first)", ["verifications:read", "model_responses:read"]],
  ])("non-canonical stored scopes (%s) → invalid_input; never normalized, nothing written", async (_n, scopes) => {
    const w = await world();
    w.tamper({ scopes });
    await expectRefused(w, "invalid_input");
    expect(w.db.get(w.path)!.scopes).toEqual(scopes); // the stored record is not repaired either
  });

  it("canonical multi-scope record rotates; the successor copies the stored scopes verbatim", async () => {
    const w = await world({ scopes: ["verifications:read", "models:read"] }); // creation canonicalizes
    expect(w.db.get(w.path)!.scopes).toEqual(["models:read", "verifications:read"]);
    const r = await w.rotate();
    expect(r.ok).toBe(true);
    if (r.ok) expect(w.db.get(`apiKeys/${r.value.keyId}`)!.scopes).toEqual(["models:read", "verifications:read"]);
  });

  // Differential: the same tampered record goes through BOTH authentication and rotation. Authentication must deny
  // (proving the row is a real auth-rejected state) and rotation must refuse with no write.
  it.each([
    ["revokedAt missing", null],
    ["revokedAt a string", { revokedAt: "x" }],
    ["revokedAt a timestamp", { revokedAt: now - 1 }],
    ["hashVersion 2", { hashVersion: 2 }],
    ["hashVersion missing", "drop:hashVersion"],
    ["hash malformed", { hash: "zz" }],
    ["hash missing", "drop:hash"],
    ["hash a one-element array of a valid-looking hash (F1)", { hash: [HEX] }],
    ["expiresAt missing (F2)", "drop:expiresAt"],
    ["expiresAt a string (F2)", { expiresAt: "2099-01-01T00:00:00Z" }],
    ["mode differs from the prefix", { mode: "live" }],
    ["keyId differs", { keyId: "ZZZZZZZZZZZZ" }],
    ["appScoped not boolean", { appScoped: 1 }],
    ["scopes not an array", { scopes: "verifications:read" }],
    ["expired", { expiresAt: now }],
  ])("auth-rejected record (%s): authentication denies AND rotation refuses", async (_n, patch) => {
    const w = await world({ scopes: ["verifications:read"] });
    expect((await w.authenticate()).ok).toBe(true); // control on the same world
    if (patch === null) w.tamper({}, ["revokedAt"]);
    else if (typeof patch === "string") w.tamper({}, [patch.slice(5)]);
    else w.tamper(patch);
    expect((await w.authenticate()).ok).toBe(false);
    const before = w.snapshot();
    const r = await w.rotate();
    expect(r.ok).toBe(false);
    expect(w.snapshot()).toBe(before);
  });

  it("control: a valid record authenticates, rotates, and both keys authenticate during the overlap", async () => {
    const w = await world({ scopes: ["verifications:read"] });
    expect((await w.authenticate()).ok).toBe(true);
    const r = await w.rotate();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((await w.authenticate()).ok).toBe(true); // old key: overlap 60 s
    const succ = await requireApiPrincipal(new Headers({ authorization: `Bearer ${r.value.displaySecret}` }), "verifications:read", {
      peppers: () => peppers,
      getKey: async (id) => w.db.get(`apiKeys/${id}`) ?? null,
      getOrg: async (id) => w.db.get(`apiOrganizations/${id}`) ?? null,
      getApp: async (id) => w.db.get(`apiApplications/${id}`) ?? null,
      now: () => now,
    });
    expect(succ.ok).toBe(true);
  });
});
