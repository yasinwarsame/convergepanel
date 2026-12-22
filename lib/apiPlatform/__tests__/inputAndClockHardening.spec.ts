/**
 * Defensive guards that the main suites reach only indirectly:
 * - exported key helpers refuse non-string and hand-built inputs instead of coercing them;
 * - the principal refuses malformed stored tenant ids before any org/app read;
 * - the principal and the store refuse a clock that is not epoch milliseconds (a seconds clock would
 *   otherwise make every expired key valid); the store reports it as a server fault (clock_unavailable);
 * - management authorization refuses a clock that is not epoch seconds;
 * - createApiKey refuses an expiresAt that is not a safe integer.
 * Each case is written to fail if the guard it pins is removed.
 */
import { randomBytes } from "node:crypto";
import { computeKeyHash, keyHashMatches, mintApiKey, parseApiKey, type PepperSet } from "@/lib/apiPlatform/keys";
import { requireApiPrincipal, type PrincipalDeps } from "@/lib/apiPlatform/principal";
import { MAX_PLAUSIBLE_EPOCH_MS, MIN_PLAUSIBLE_EPOCH_MS } from "@/lib/apiPlatform/types";
import { authorizeOrgManagement, MAX_PLAUSIBLE_EPOCH_SECONDS, MIN_PLAUSIBLE_EPOCH_SECONDS, type ManagementDeps } from "@/lib/apiPlatform/management";
import { computeApiOrgMembershipId } from "@/lib/apiPlatform/tenantPaths";
import { createApiKey, createApplication, createOrganization, revokeApiKey, rotateApiKey, type StoreContext } from "@/lib/apiPlatform/store";
import { FakeFirestore } from "@/lib/apiPlatform/__tests__/helpers/fakeFirestore";
import { newAppId, newOrgId } from "@/lib/apiPlatform/ids";

jest.mock("@/lib/apiPlatform/apiPlans", () => ({ isApprovedApiPlanId: (id: unknown) => id === "beta_capped_v1", API_PLANS: [] }));

const NOW = 1_800_000_000_000;
const peppers: PepperSet = { status: "available", current: randomBytes(32), previous: null };

function minted() {
  const m = mintApiKey("live", peppers);
  if (!m.ok) throw new Error("mint failed");
  return m.key;
}

describe("parseApiKey: only a string is ever parsed", () => {
  it.each([
    ["an array holding a valid key", (s: string) => [s]],
    ["an object whose toString is a valid key", (s: string) => ({ toString: () => s })],
    ["a String wrapper", (s: string) => new String(s)],
  ])("%s → null", (_label, wrap) => {
    const k = minted();
    expect(parseApiKey(k.displaySecret)).not.toBeNull(); // control: the raw string parses
    expect(parseApiKey(wrap(k.displaySecret))).toBeNull();
  });
});

describe("keyHashMatches: malformed stored hash or hand-built key id", () => {
  it("a non-string stored hash is a plain mismatch, never a throw", () => {
    const k = minted();
    const parsed = parseApiKey(k.displaySecret)!;
    expect(keyHashMatches(parsed, k.hash, peppers)).toBe(true); // control
    expect(() => keyHashMatches(parsed, [k.hash], peppers)).not.toThrow();
    expect(keyHashMatches(parsed, [k.hash], peppers)).toBe(false);
  });

  it("a hand-built ParsedApiKey with an invalid key id never matches, even against its own hash", () => {
    const secret = "A".repeat(43);
    const badId = "../x/../yyyy";
    const stored = computeKeyHash(peppers.status === "available" ? peppers.current : Buffer.alloc(32), "live", badId, secret);
    expect(keyHashMatches({ mode: "live", keyId: badId, secret }, stored, peppers)).toBe(false);
    const goodId = "AAAAAAAAAAAA";
    const storedGood = computeKeyHash(peppers.status === "available" ? peppers.current : Buffer.alloc(32), "live", goodId, secret);
    expect(keyHashMatches({ mode: "live", keyId: goodId, secret }, storedGood, peppers)).toBe(true); // control
  });
});

function principalFixture(over: { key?: Record<string, unknown>; now?: number; wrapHash?: boolean } = {}) {
  const k = minted();
  const orgId = newOrgId();
  const appId = newAppId();
  const key: Record<string, unknown> = {
    keyId: k.keyId, orgId, appId, mode: "live", scopes: ["verifications:read"], appScoped: true,
    hash: over.wrapHash ? [k.hash] : k.hash, hashVersion: 1, prefix: k.prefix, expiresAt: null, revokedAt: null, ...over.key,
  };
  const org = { orgId: key.orgId, status: "active", plan: { planId: "beta_capped_v1", status: "active" } };
  const app = { appId: key.appId, orgId: key.orgId, status: "active" };
  const calls: string[] = [];
  const deps: PrincipalDeps = {
    peppers: () => peppers,
    getKey: async (id) => (calls.push("key"), id === k.keyId ? key : null),
    // Deliberately permissive: returns a matching record for ANY id, so only the principal's own guard can deny.
    getOrg: async () => (calls.push("org"), org),
    getApp: async () => (calls.push("app"), app),
    now: () => over.now ?? NOW,
  };
  const headers = new Headers({ authorization: `Bearer ${k.displaySecret}` });
  return { deps, headers, calls };
}

describe("requireApiPrincipal: stored tenant ids", () => {
  it("control: a well-formed record authenticates", async () => {
    const f = principalFixture();
    expect((await requireApiPrincipal(f.headers, "verifications:read", f.deps)).ok).toBe(true);
  });

  it.each([
    ["orgId path-shaped string", { orgId: "apiOrganizations/../x" }],
    ["orgId number", { orgId: 5 }],
    ["appId path-shaped string", { appId: "a/b" }],
    ["appId array", { appId: ["app"] }],
  ])("%s → invalid_api_key with no org/app read", async (_label, keyOver) => {
    const f = principalFixture({ key: keyOver });
    expect(await requireApiPrincipal(f.headers, "verifications:read", f.deps)).toEqual({ ok: false, code: "invalid_api_key" });
    expect(f.calls).toEqual(["key"]);
  });

  it("a non-string stored hash denies as invalid_api_key (401), not 503", async () => {
    const f = principalFixture({ wrapHash: true });
    expect(await requireApiPrincipal(f.headers, "verifications:read", f.deps)).toEqual({ ok: false, code: "invalid_api_key" });
  });
});

describe("requireApiPrincipal: clock must be epoch milliseconds", () => {
  it.each([
    ["seconds clock (expired key)", NOW / 1000, { expiresAt: NOW - 1 }],
    ["seconds clock (no expiry)", NOW / 1000, {}],
    ["NaN", Number.NaN, {}],
    ["fractional", NOW + 0.5, {}],
    ["just below the floor", MIN_PLAUSIBLE_EPOCH_MS - 1, {}],
  ])("%s → api_unavailable", async (_label, now, keyOver) => {
    const f = principalFixture({ now, key: keyOver });
    expect(await requireApiPrincipal(f.headers, "verifications:read", f.deps)).toEqual({ ok: false, code: "api_unavailable" });
  });

  it("control: at the floor a non-expiring key authenticates; an expired key still denies", async () => {
    const f = principalFixture({ now: MIN_PLAUSIBLE_EPOCH_MS });
    expect((await requireApiPrincipal(f.headers, "verifications:read", f.deps)).ok).toBe(true);
    const g = principalFixture({ key: { expiresAt: NOW - 1 } });
    expect(await requireApiPrincipal(g.headers, "verifications:read", g.deps)).toEqual({ ok: false, code: "invalid_api_key" });
  });
});

describe("store: ctx.now must be epoch milliseconds", () => {
  async function seeded() {
    const db = new FakeFirestore();
    const ctx = (now: number): StoreContext => ({ db, actorUid: "uid_owner", requestId: "req_test", now });
    const o = await createOrganization(ctx(NOW), { name: "Acme" });
    if (!o.ok) throw new Error();
    const a = await createApplication(ctx(NOW), { orgId: o.value.orgId, name: "App" });
    if (!a.ok) throw new Error();
    const k = await createApiKey(ctx(NOW), { actorRole: "owner", orgId: o.value.orgId, appId: a.value.appId, mode: "test" }, peppers);
    if (!k.ok) throw new Error();
    return { db, ctx, orgId: o.value.orgId, appId: a.value.appId, keyId: k.value.keyId };
  }

  const BAD = [["NaN", Number.NaN], ["seconds", NOW / 1000], ["fractional", NOW + 0.5], ["one below the floor", MIN_PLAUSIBLE_EPOCH_MS - 1], ["microseconds", NOW * 1000], ["one above the ceiling", MAX_PLAUSIBLE_EPOCH_MS + 1]] as const;

  it.each(BAD)("%s: every mutation is refused as clock_unavailable (server fault, not caller input) and writes nothing", async (_label, bad) => {
    const s = await seeded();
    const before = JSON.stringify([...s.db.docs.entries()]);
    expect(await createOrganization(s.ctx(bad), { name: "Other" })).toEqual({ ok: false, reason: "clock_unavailable" });
    expect(await createApplication(s.ctx(bad), { orgId: s.orgId, name: "Other" })).toEqual({ ok: false, reason: "clock_unavailable" });
    expect(await createApiKey(s.ctx(bad), { actorRole: "owner", orgId: s.orgId, appId: s.appId, mode: "test" }, peppers)).toEqual({ ok: false, reason: "clock_unavailable" });
    expect(await revokeApiKey(s.ctx(bad), { actorRole: "owner", orgId: s.orgId, keyId: s.keyId })).toEqual({ ok: false, reason: "clock_unavailable" });
    expect(await rotateApiKey(s.ctx(bad), { actorRole: "owner", orgId: s.orgId, keyId: s.keyId, overlapSeconds: 60 }, peppers)).toEqual({ ok: false, reason: "clock_unavailable" });
    expect(JSON.stringify([...s.db.docs.entries()])).toBe(before);
  });

  it("control: the same calls succeed with a millisecond clock, including exactly at the floor", async () => {
    const s = await seeded();
    expect((await createOrganization(s.ctx(NOW), { name: "Other" })).ok).toBe(true);
    expect((await createOrganization(s.ctx(MIN_PLAUSIBLE_EPOCH_MS), { name: "Floor" })).ok).toBe(true);
    expect((await createOrganization(s.ctx(MAX_PLAUSIBLE_EPOCH_MS), { name: "Ceiling" })).ok).toBe(true);
    expect((await rotateApiKey(s.ctx(NOW), { actorRole: "owner", orgId: s.orgId, keyId: s.keyId, overlapSeconds: 60 }, peppers)).ok).toBe(true);
  });
});

describe("createApiKey: expiresAt must be a safe-integer millisecond timestamp in the future", () => {
  it.each([["1e300", 1e300], ["2^53", 2 ** 53], ["fractional", NOW + 1000.5], ["in the past", NOW - 1]])("%s → invalid_input, nothing written", async (_l, expiresAt) => {
    const db = new FakeFirestore();
    const ctx: StoreContext = { db, actorUid: "uid_owner", requestId: "req_test", now: NOW };
    const o = await createOrganization(ctx, { name: "Acme" });
    if (!o.ok) throw new Error();
    const a = await createApplication(ctx, { orgId: o.value.orgId, name: "App" });
    if (!a.ok) throw new Error();
    const before = db.docs.size;
    expect(await createApiKey(ctx, { actorRole: "owner", orgId: o.value.orgId, appId: a.value.appId, mode: "test", expiresAt }, peppers)).toEqual({ ok: false, reason: "invalid_input" });
    expect(db.docs.size).toBe(before);
    expect((await createApiKey(ctx, { actorRole: "owner", orgId: o.value.orgId, appId: a.value.appId, mode: "test", expiresAt: NOW + 86_400_000 }, peppers)).ok).toBe(true); // control
  });
});

describe("authorizeOrgManagement: the clock must be plausible epoch SECONDS", () => {
  const NOW_S = 2_000_000_000;
  const orgId = newOrgId();
  const uid = "uid_owner";
  const membership = { orgId, uid, role: "owner", status: "active" };
  const identity = { uid, authTimeSeconds: NOW_S - 10, disabled: false, emailVerified: true };
  const deps = (nowSeconds: () => number, reads: string[] = []): ManagementDeps => ({
    getMembership: async (id) => (reads.push(id), id === computeApiOrgMembershipId(orgId, uid) ? membership : null),
    nowSeconds,
  });
  it.each([
    ["milliseconds (with a millisecond auth_time that would otherwise look fresh)", NOW_S * 1000, { authTimeSeconds: NOW_S * 1000 - 10 }],
    ["one below the seconds floor", MIN_PLAUSIBLE_EPOCH_SECONDS - 1, { authTimeSeconds: MIN_PLAUSIBLE_EPOCH_SECONDS - 100 }],
    ["one above the seconds ceiling", MAX_PLAUSIBLE_EPOCH_SECONDS + 1, {}],
  ])("%s → api_unavailable, no membership read", async (_l, now, idOver) => {
    const reads: string[] = [];
    const d = await authorizeOrgManagement(new Headers(), { ...identity, ...idOver }, orgId, "keys.live.create", deps(() => now, reads));
    expect(d).toEqual({ ok: false, code: "api_unavailable" });
    expect(reads).toEqual([]);
  });
  it("control: a seconds clock at the floor, at NOW and at the ceiling authorizes", async () => {
    for (const now of [MIN_PLAUSIBLE_EPOCH_SECONDS + 100, NOW_S, MAX_PLAUSIBLE_EPOCH_SECONDS]) {
      const d = await authorizeOrgManagement(new Headers(), { ...identity, authTimeSeconds: now - 10 }, orgId, "keys.live.create", deps(() => now));
      expect(d.ok).toBe(true);
    }
  });
});
