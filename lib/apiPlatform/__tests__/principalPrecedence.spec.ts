/**
 * requireApiPrincipal against the tenancy-and-auth.md §4.3 precedence table (owner direction Q-2; row 1 per owner
 * decision D-B, 2026-12-17). Uses the REAL apiPlans module (API_PLANS empty), so live keys are structurally refused.
 * Covers, at the guard itself: the first matching row wins; every credential failure is the same decision; outage
 * fault injection (pepper set, clock, store) with positive controls; constant work; tenant isolation.
 */
import nodeCrypto from "node:crypto"; // the real module object (spy-able), not an interop namespace
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { mintApiKey, type KeyMode, type PepperSet } from "@/lib/apiPlatform/keys";
import { requireApiPrincipal, type PrincipalDeps, type PrincipalDecision } from "@/lib/apiPlatform/principal";
import { newAppId, newOrgId } from "@/lib/apiPlatform/ids";
import { MAX_PLAUSIBLE_EPOCH_MS, MIN_PLAUSIBLE_EPOCH_MS, type ApiScope } from "@/lib/apiPlatform/types";
import * as secrets from "@/lib/apiPlatform/secrets.server";

const NOW = 1_800_000_000_000;
const SCOPE: ApiScope = "verifications:read";
const good: PepperSet = { status: "available", current: randomBytes(32), previous: null };
const PEPPER_DOWN: PepperSet = { status: "unavailable", reason: "missing" };

type World = ReturnType<typeof world>;
function world(o: { mode?: KeyMode; key?: Record<string, unknown>; org?: Record<string, unknown>; app?: Record<string, unknown>; peppers?: () => PepperSet; now?: () => number } = {}) {
  const mode = o.mode ?? "test";
  const m = mintApiKey(mode, good);
  if (!m.ok) throw new Error("mint");
  const orgId = newOrgId();
  const appId = newAppId();
  const key: Record<string, unknown> = {
    keyId: m.key.keyId, orgId, appId, mode, scopes: [SCOPE], appScoped: true,
    hash: m.key.hash, hashVersion: 1, prefix: m.key.prefix, expiresAt: null, revokedAt: null, ...o.key,
  };
  const org: Record<string, unknown> = { orgId, status: "active", plan: null, ...o.org };
  const app: Record<string, unknown> = { appId, orgId, status: "active", ...o.app };
  const calls: string[] = [];
  const deps: PrincipalDeps = {
    peppers: o.peppers ?? (() => (calls.push("peppers"), good)),
    getKey: async (id) => (calls.push(`key:${id}`), id === key.keyId ? key : null),
    getOrg: async (id) => (calls.push(`org:${id}`), id === orgId ? org : null),
    getApp: async (id) => (calls.push(`app:${id}`), id === appId ? app : null),
    now: o.now ?? (() => NOW),
  };
  const headers = (auth: string | null = `Bearer ${m.key.displaySecret}`, extra: Record<string, string> = {}) =>
    new Headers({ ...(auth === null ? {} : { authorization: auth }), ...extra });
  const storeReads = () => calls.filter((c) => c !== "peppers");
  return { m, key, org, app, orgId, appId, calls, deps, headers, storeReads, secret: m.key.displaySecret };
}

const wrongSecret = (s: string) => s.slice(0, -1) + (s.endsWith("A") ? "B" : "A");
const run = (w: World, h: Headers, deps: PrincipalDeps = w.deps) => requireApiPrincipal(h, SCOPE, deps);
const code = (d: PrincipalDecision) => (d.ok ? "ok" : d.code);
const throwingStore = (w: World): PrincipalDeps => {
  const boom = async (id: string): Promise<null> => { w.calls.push(`THROW:${id}`); throw new Error("store down"); };
  return { ...w.deps, getKey: boom, getOrg: boom, getApp: boom };
};

describe("positive control", () => {
  it("a valid test key with the scope authenticates and reads exactly its own key, org and app", async () => {
    const w = world();
    expect(code(await run(w, w.headers(undefined, { "x-org-id": "org_victim", "x-app-id": "app_victim" })))).toBe("ok");
    expect(w.storeReads().sort()).toEqual([`app:${w.appId}`, `key:${w.m.key.keyId}`, `org:${w.orgId}`].sort());
  });
});

describe("row 2: every credential failure is the same decision", () => {
  const cases: Array<[string, () => { w: World; h: Headers }]> = [
    ["missing header", () => { const w = world(); return { w, h: w.headers(null) }; }],
    ["not Bearer", () => { const w = world(); return { w, h: w.headers(`Basic ${w.secret}`) }; }],
    ["malformed token", () => { const w = world(); return { w, h: w.headers("Bearer cpk_test_short") }; }],
    ["unknown keyId", () => { const w = world(); const o = world(); return { w, h: w.headers(`Bearer ${o.secret}`) }; }],
    ["wrong secret", () => { const w = world(); return { w, h: w.headers(`Bearer ${wrongSecret(w.secret)}`) }; }],
    ["revoked", () => { const w = world({ key: { revokedAt: NOW - 1 } }); return { w, h: w.headers() }; }],
    ["expired", () => { const w = world({ key: { expiresAt: NOW } }); return { w, h: w.headers() }; }],
    ["unknown hashVersion", () => { const w = world({ key: { hashVersion: 2 } }); return { w, h: w.headers() }; }],
    ["app disabled", () => { const w = world({ app: { status: "disabled" } }); return { w, h: w.headers() }; }],
    ["app of another org", () => { const w = world({ app: { orgId: newOrgId() } }); return { w, h: w.headers() }; }],
    ["org canceled", () => { const w = world({ org: { status: "canceled" } }); return { w, h: w.headers() }; }],
    ["org status unknown", () => { const w = world({ org: { status: "paused" } }); return { w, h: w.headers() }; }],
    ["org record of another org", () => { const w = world({ org: { orgId: newOrgId() } }); return { w, h: w.headers() }; }],
    ["suspended org + wrong secret", () => { const w = world({ org: { status: "suspended" } }); return { w, h: w.headers(`Bearer ${wrongSecret(w.secret)}`) }; }],
    ["no scope + wrong secret", () => { const w = world({ key: { scopes: [] } }); return { w, h: w.headers(`Bearer ${wrongSecret(w.secret)}`) }; }],
    ["live key + wrong secret", () => { const w = world({ mode: "live" }); return { w, h: w.headers(`Bearer ${wrongSecret(w.secret)}`) }; }],
    ["session cookie only", () => { const w = world(); return { w, h: w.headers(null, { cookie: "__session=forged" }) }; }],
  ];
  it.each(cases)("%s → exactly { ok: false, code: invalid_api_key }", async (_n, mk) => {
    const { w, h } = mk();
    expect(await run(w, h)).toEqual({ ok: false, code: "invalid_api_key" });
  });
});

describe("§4.3 precedence: the first matching row wins", () => {
  const throwing = () => { throw new Error("dep down"); };
  const rows: Array<[string, string, () => { w: World; h: Headers; deps?: PrincipalDeps }]> = [
    ["1 pepper down beats a malformed credential", "api_unavailable", () => { const w = world({ peppers: () => PEPPER_DOWN }); return { w, h: w.headers("Bearer junk") }; }],
    ["1 pepper down beats a missing header", "api_unavailable", () => { const w = world({ peppers: () => PEPPER_DOWN }); return { w, h: w.headers(null) }; }],
    ["1 pepper down beats canceled + live + no scope", "api_unavailable", () => {
      const w = world({ mode: "live", org: { status: "canceled" }, key: { scopes: [] }, peppers: () => PEPPER_DOWN }); return { w, h: w.headers() };
    }],
    ["1 throwing pepper reader", "api_unavailable", () => { const w = world({ peppers: throwing }); return { w, h: w.headers() }; }],
    ["1 seconds clock beats a malformed credential", "api_unavailable", () => { const w = world({ now: () => NOW / 1000 }); return { w, h: w.headers("Bearer junk") }; }],
    ["1 seconds clock beats a revoked key", "api_unavailable", () => { const w = world({ now: () => NOW / 1000, key: { revokedAt: NOW - 1 } }); return { w, h: w.headers() }; }],
    ["1 throwing clock", "api_unavailable", () => { const w = world({ now: throwing }); return { w, h: w.headers() }; }],
    ["2 canceled (verified key) beats live-without-plan and missing scope", "invalid_api_key", () => {
      const w = world({ mode: "live", org: { status: "canceled" }, key: { scopes: [] } }); return { w, h: w.headers() };
    }],
    ["2 wrong secret beats suspended", "invalid_api_key", () => { const w = world({ org: { status: "suspended" } }); return { w, h: w.headers(`Bearer ${wrongSecret(w.secret)}`) }; }],
    ["3 suspended beats live-without-plan and missing scope", "org_suspended", () => {
      const w = world({ mode: "live", org: { status: "suspended" }, key: { scopes: [] } }); return { w, h: w.headers() };
    }],
    ["4 live-without-plan beats missing scope (API_PLANS empty: every live key)", "live_key_requires_plan", () => {
      const w = world({ mode: "live", key: { scopes: [] }, org: { plan: { planId: "anything", status: "active" } } }); return { w, h: w.headers() };
    }],
    ["5 missing scope (test key, active org)", "insufficient_scope", () => { const w = world({ key: { scopes: ["models:read"] } }); return { w, h: w.headers() }; }],
  ];
  it.each(rows)("%s → %s, and nothing request-specific is in the decision", async (_n, expected, mk) => {
    const { w, h, deps } = mk();
    const d = await run(w, h, deps ?? w.deps);
    expect(d).toEqual({ ok: false, code: expected });
  });

  it("row 1 outages read nothing from the store (pepper down, bad clock)", async () => {
    for (const o of [{ peppers: () => PEPPER_DOWN }, { now: () => NOW / 1000 }, { now: () => Number.NaN }]) {
      const w = world(o);
      await run(w, w.headers());
      expect(w.storeReads()).toEqual([]);
    }
  });

  it("clock boundary: MIN_PLAUSIBLE_EPOCH_MS authenticates, one below is api_unavailable", async () => {
    const at = world({ now: () => MIN_PLAUSIBLE_EPOCH_MS });
    expect(code(await run(at, at.headers()))).toBe("ok");
    const below = world({ now: () => MIN_PLAUSIBLE_EPOCH_MS - 1 });
    expect(code(await run(below, below.headers()))).toBe("api_unavailable");
  });

  it("clock ceiling: MAX_PLAUSIBLE_EPOCH_MS authenticates; one above and a microsecond clock are api_unavailable", async () => {
    const at = world({ now: () => MAX_PLAUSIBLE_EPOCH_MS });
    expect(code(await run(at, at.headers()))).toBe("ok");
    for (const bad of [MAX_PLAUSIBLE_EPOCH_MS + 1, NOW * 1000]) {
      const w = world({ now: () => bad });
      expect(code(await run(w, w.headers()))).toBe("api_unavailable");
      expect(w.storeReads()).toEqual([]);
    }
  });

  it("no cache: suspension takes effect on the next call, and so does reactivation", async () => {
    const w = world();
    expect(code(await run(w, w.headers()))).toBe("ok");
    w.org.status = "suspended";
    expect(code(await run(w, w.headers()))).toBe("org_suspended");
    w.org.status = "active";
    expect(code(await run(w, w.headers()))).toBe("ok");
  });
});

describe("store outage (row 1 only once a store read is reached; CD-2)", () => {
  it.each([["malformed token", "Bearer cpk_test_short"], ["missing header", null], ["not Bearer", "Basic x"]])(
    "store down + healthy pepper + %s → invalid_api_key with ZERO store reads",
    async (_n, auth) => {
      const w = world();
      expect(await run(w, w.headers(auth as string | null), throwingStore(w))).toEqual({ ok: false, code: "invalid_api_key" });
      expect(w.storeReads()).toEqual([]);
    },
  );
  it.each([["valid key", (w: World) => w.secret], ["unknown well-formed key", () => world().secret]])(
    "store down + %s (reaches a store read) → api_unavailable",
    async (_n, pick) => {
      const w = world();
      expect(await run(w, w.headers(`Bearer ${pick(w)}`), throwingStore(w))).toEqual({ ok: false, code: "api_unavailable" });
      expect(w.calls.some((c) => c.startsWith("THROW:"))).toBe(true);
    },
  );
  it.each(["getOrg", "getApp"] as const)("only %s throws → api_unavailable (never ok, never invalid_api_key)", async (dep) => {
    const w = world();
    const d = await run(w, w.headers(), { ...w.deps, [dep]: async () => { throw new Error("down"); } });
    expect(d).toEqual({ ok: false, code: "api_unavailable" });
  });
  it("recovery: once the dependency is back, the same key authenticates on the next call", async () => {
    let down = true;
    const w = world({ peppers: () => (down ? PEPPER_DOWN : good) });
    expect(code(await run(w, w.headers()))).toBe("api_unavailable");
    down = false;
    expect(code(await run(w, w.headers()))).toBe("ok");
  });
});

describe("pepper reader (real environment parsing): every misconfiguration is unavailable, with a fixed reason and no value", () => {
  const env = (vars: Readonly<Record<string, string>>): NodeJS.ProcessEnv => ({ ...vars, NODE_ENV: "test" });
  const valid = randomBytes(32).toString("base64url");
  const other = randomBytes(32).toString("base64url");
  const cases: Array<[string, Record<string, string>, string]> = [
    ["missing", {}, "missing"],
    ["standard base64 (+ /)", { API_KEY_PEPPER: "ab+/" + valid.slice(4) }, "not_base64url"],
    ["too short", { API_KEY_PEPPER: randomBytes(16).toString("base64url") }, "too_short"],
    ["malformed previous", { API_KEY_PEPPER: valid, API_KEY_PEPPER_PREVIOUS: "not base64!" }, "not_base64url"],
    ["previous equals current", { API_KEY_PEPPER: valid, API_KEY_PEPPER_PREVIOUS: valid }, "previous_equals_current"],
  ];
  it.each(cases)("%s → { status: unavailable, reason: %s } and the result never contains the configured value", (_n, vars, reason) => {
    const r = secrets.readApiKeyPeppers(env(vars));
    expect(r).toEqual({ status: "unavailable", reason });
    const text = JSON.stringify(r);
    for (const v of Object.values(vars)) expect(text).not.toContain(v);
  });
  it("control: a valid current and a distinct previous are available", () => {
    expect(secrets.readApiKeyPeppers(env({ API_KEY_PEPPER: valid, API_KEY_PEPPER_PREVIOUS: other })).status).toBe("available");
  });
});

describe("constant work and comparison", () => {
  it("valid and wrong secrets are compared with crypto.timingSafeEqual on 32-byte digests", async () => {
    const spy = jest.spyOn(nodeCrypto, "timingSafeEqual");
    const w = world();
    for (const auth of [`Bearer ${w.secret}`, `Bearer ${wrongSecret(w.secret)}`]) {
      spy.mockClear();
      await run(w, w.headers(auth));
      expect(spy).toHaveBeenCalledTimes(1); // one candidate (no previous pepper)
      for (const [x, y] of spy.mock.calls) expect([(x as Buffer).length, (y as Buffer).length]).toEqual([32, 32]);
    }
    spy.mockRestore();
  });
  it("unknown keyId, wrong secret and valid key cost the same number of HMAC computations", async () => {
    const spy = jest.spyOn(secrets, "hmacWith");
    const count = async (w: World, h: Headers) => { spy.mockClear(); await run(w, h); return spy.mock.calls.length; };
    const w = world();
    const o = world();
    const valid = await count(w, w.headers());
    const wrong = await count(w, w.headers(`Bearer ${wrongSecret(w.secret)}`));
    const unknown = await count(w, w.headers(`Bearer ${o.secret}`));
    spy.mockRestore();
    expect(valid).toBeGreaterThan(0);
    expect(new Set([valid, wrong, unknown]).size).toBe(1);
  });
  it("a key of org A pointing at org B's app is refused (cross-tenant record)", async () => {
    const a = world();
    const b = world();
    a.key.appId = b.appId;
    expect(await run(a, a.headers(), { ...a.deps, getApp: b.deps.getApp })).toEqual({ ok: false, code: "invalid_api_key" });
  });
});

describe("the precedence table this spec implements is the documented one", () => {
  it("tenancy-and-auth.md §4.3 rows 1–5 carry the codes asserted above", () => {
    const ta = readFileSync(path.resolve(__dirname, "../../../docs/product/api-0/tenancy-and-auth.md"), "utf8");
    const rows = [...ta.matchAll(/^\| (\d) \| [^|]+\| ([^|]+)\|$/gm)].map((m) => [Number(m[1]), /`\d{3} (\w+)`/.exec(m[2])?.[1] ?? null] as const);
    expect(rows.filter(([n]) => n >= 1 && n <= 5)).toEqual([
      [1, "api_unavailable"], [2, "invalid_api_key"], [3, "org_suspended"], [4, "live_key_requires_plan"], [5, "insufficient_scope"],
    ]);
  });
});
