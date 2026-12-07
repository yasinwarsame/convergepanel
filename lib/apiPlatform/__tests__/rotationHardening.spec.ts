/**
 * R5/R6 (independent review of b6691a4b): rotateApiKey validates the STORED key record in full before it reaches
 * a path builder or mints a successor. Legacy, malformed or disallowed records are refused with a plain
 * StoreResult, write nothing and are never normalized (no default scopes from a missing field).
 */
import { randomBytes } from "node:crypto";
import { FakeFirestore } from "@/lib/apiPlatform/__tests__/helpers/fakeFirestore";
import { createApiKey, createApplication, createOrganization, rotateApiKey, type StoreContext } from "@/lib/apiPlatform/store";
import type { PepperSet } from "@/lib/apiPlatform/keys";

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
  return { db, orgId: o.value.orgId, appId: a.value.appId, keyId: k.value.keyId, path, tamper, snapshot, rotate };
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
