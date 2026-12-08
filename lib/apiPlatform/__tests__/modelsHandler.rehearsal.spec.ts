/**
 * REHEARSAL — security contract for GET /v1/models (evidence file 116 items B/C, PROPOSED).
 * Uses the REAL apiPlans module (API_PLANS empty), so live keys are structurally refused.
 */
import nodeCrypto from "node:crypto"; // the real module object (spy-able), not an interop namespace
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { mintApiKey, type KeyMode, type PepperSet } from "@/lib/apiPlatform/keys";
import type { PrincipalDeps } from "@/lib/apiPlatform/principal";
import { newAppId, newOrgId } from "@/lib/apiPlatform/ids";
import * as secrets from "@/lib/apiPlatform/secrets.server";

/** A typed ProcessEnv for the reader under test (Next's ProcessEnv requires NODE_ENV). No cast. */
const testEnv = (vars: Readonly<Record<string, string>>): NodeJS.ProcessEnv => ({ ...vars, NODE_ENV: "test" });
import { handleListModels, UNAVAILABLE_REQUEST_ID, type ModelsHandlerDeps } from "@/lib/apiPlatform/modelsHandler";
import { MODEL_CATALOG_V1, MODEL_CATALOG_V1_JSON } from "@/lib/apiPlatform/modelCatalog";

const NOW = 1_800_000_000_000;
const good: PepperSet = { status: "available", current: randomBytes(32), previous: null };
const URL_ = "https://api.example.test/v1/models";

function world(o: { mode?: KeyMode; key?: Record<string, unknown>; org?: Record<string, unknown>; app?: Record<string, unknown>; peppers?: () => PepperSet } = {}) {
  const mode = o.mode ?? "test";
  const m = mintApiKey(mode, good);
  if (!m.ok) throw new Error("mint");
  const orgId = newOrgId();
  const appId = newAppId();
  const key: Record<string, unknown> = {
    keyId: m.key.keyId, orgId, appId, mode, scopes: ["models:read"], appScoped: true,
    hash: m.key.hash, hashVersion: 1, prefix: m.key.prefix, expiresAt: null, revokedAt: null, ...o.key,
  };
  const org: Record<string, unknown> = { orgId, status: "active", plan: null, ...o.org };
  const app: Record<string, unknown> = { appId, orgId, status: "active", ...o.app };
  const calls: string[] = [];
  const principal: PrincipalDeps = {
    peppers: o.peppers ?? (() => (calls.push("peppers"), good)),
    getKey: async (id) => (calls.push(`key:${id}`), id === key.keyId ? key : null),
    getOrg: async (id) => (calls.push(`org:${id}`), id === orgId ? org : null),
    getApp: async (id) => (calls.push(`app:${id}`), id === appId ? app : null),
    now: () => NOW,
  };
  let n = 0;
  const deps: ModelsHandlerDeps = { enabled: true, principal, newRequestId: () => `req_test${String(++n).padStart(20, "0")}` };
  const req = (auth: string | null = `Bearer ${m.key.displaySecret}`, extra: Record<string, string> = {}) =>
    new Request(URL_, { headers: { ...(auth === null ? {} : { authorization: auth }), ...extra } });
  return { m, key, org, app, orgId, appId, calls, deps, req, secret: m.key.displaySecret };
}

async function snap(r: Response) {
  const body = await r.text();
  const headers = [...r.headers.entries()].filter(([k]) => k !== "x-request-id").sort();
  return { status: r.status, headers, body: body.replace(/"request_id":"req_[0-9A-Za-z]+"/, '"request_id":"X"').replace(/#[a-z_]+"/, '"') , raw: body };
}

const wrongSecret = (s: string) => s.slice(0, -1) + (s.endsWith("A") ? "B" : "A");

describe("GET /v1/models rehearsal — success shape (item C)", () => {
  it("valid test key with models:read → 200, exact static catalog, no-store, server request id", async () => {
    const w = world();
    const r = await handleListModels(w.req(), w.deps);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("x-request-id")).toMatch(/^req_test\d{20}$/);
    expect(await r.text()).toBe(MODEL_CATALOG_V1_JSON);
  });

  it("catalog has exactly the approved fields (additionalProperties false) and the five ModelIds", () => {
    expect(Object.keys(MODEL_CATALOG_V1).sort()).toEqual(["catalog_version", "models", "notice", "object"]);
    expect(MODEL_CATALOG_V1.models.map((x) => x.id)).toEqual(["chatgpt", "claude", "gemini", "grok", "perplexity"]);
    for (const e of MODEL_CATALOG_V1.models) expect(Object.keys(e).sort()).toEqual(["display_name", "id"]);
    expect(MODEL_CATALOG_V1_JSON).not.toMatch(/availab(le|ility)"\s*:|credit|provider"|supports|max_models|min_models/);
    expect(Object.isFrozen(MODEL_CATALOG_V1.models[0])).toBe(true);
  });

  it("catalog ids equal lib/types.ts ModelId exactly (reads the real source, not a copy)", () => {
    const src = readFileSync(join(process.cwd(), "lib/types.ts"), "utf8");
    const m = /export type ModelId\s*=\s*([^;]+);/.exec(src);
    expect(m).not.toBeNull();
    const ids = [...m![1].matchAll(/"([a-z]+)"/g)].map((x) => x[1]).sort();
    expect(ids.length).toBeGreaterThan(0);
    expect(MODEL_CATALOG_V1.models.map((x) => x.id)).toEqual(ids);
  });

  it("a client x-request-id is never used as the request id", async () => {
    const w = world();
    const r = await handleListModels(w.req(undefined, { "x-request-id": "attacker-chosen" }), w.deps);
    expect(r.headers.get("x-request-id")).not.toBe("attacker-chosen");
  });
});

describe("row 0 — switch off (T-B7)", () => {
  it("returns 404 with no body and performs zero header, secret or store reads", async () => {
    const w = world();
    const get = jest.fn();
    const req = { headers: { get } } as unknown as Request;
    const r = await handleListModels(req, { ...w.deps, enabled: false });
    expect(r.status).toBe(404);
    expect(await r.text()).toBe("");
    expect(get).not.toHaveBeenCalled();
    expect(w.calls).toEqual([]);
  });
  it.each([
    ["omitted", {}],
    ["undefined", { enabled: undefined }],
    ["string 'true'", { enabled: "true" }],
    ["1", { enabled: 1 }],
  ])("default OFF: enabled %s → 404, zero reads", async (_n, over) => {
    const w = world();
    const { enabled: _drop, ...rest } = w.deps;
    const r = await handleListModels(w.req(), { ...rest, ...(over as object) } as ModelsHandlerDeps);
    expect(r.status).toBe(404);
    expect(w.calls).toEqual([]);
  });
  it("library-only: no app/ file imports the handler or defines a v1/models route", () => {
    const hits: string[] = [];
    const walkApp = (d: string): void => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) { if (/v1/.test(n) && /models/.test(p)) hits.push(p); walkApp(p); continue; }
        if (/\.(ts|tsx|js)$/.test(n) && /modelsHandler|modelCatalog/.test(readFileSync(p, "utf8"))) hits.push(p);
      }
    };
    walkApp(join(process.cwd(), "app"));
    expect(hits).toEqual([]);
  });
  it("handler and catalog read no environment variable and import only apiPlatform modules", () => {
    for (const f of ["modelsHandler.ts", "modelCatalog.ts"]) {
      const src = readFileSync(join(process.cwd(), "lib/apiPlatform", f), "utf8");
      expect(src).not.toMatch(/process\.env|import\.meta\.env/);
      for (const m of src.matchAll(/from\s+"([^"]+)"/g)) expect(m[1]).toMatch(/^@\/lib\/apiPlatform\//);
    }
  });
});

describe("row 4 — every credential failure is byte-identical 401 (T-B2, T-B3)", () => {
  const cases: Array<[string, () => { w: ReturnType<typeof world>; req: Request }]> = [
    ["missing header", () => { const w = world(); return { w, req: w.req(null) }; }],
    ["not Bearer", () => { const w = world(); return { w, req: w.req(`Basic ${w.secret}`) }; }],
    ["malformed token", () => { const w = world(); return { w, req: w.req("Bearer cpk_test_short") }; }],
    ["unknown keyId", () => { const w = world(); const o = world(); return { w, req: w.req(`Bearer ${o.secret}`) }; }],
    ["wrong secret", () => { const w = world(); return { w, req: w.req(`Bearer ${wrongSecret(w.secret)}`) }; }],
    ["revoked", () => { const w = world({ key: { revokedAt: NOW - 1 } }); return { w, req: w.req() }; }],
    ["expired", () => { const w = world({ key: { expiresAt: NOW } }); return { w, req: w.req() }; }],
    ["unknown hashVersion", () => { const w = world({ key: { hashVersion: 2 } }); return { w, req: w.req() }; }],
    ["app disabled", () => { const w = world({ app: { status: "disabled" } }); return { w, req: w.req() }; }],
    ["app of another org", () => { const w = world({ app: { orgId: newOrgId() } }); return { w, req: w.req() }; }],
    ["org canceled", () => { const w = world({ org: { status: "canceled" } }); return { w, req: w.req() }; }],
    ["org status unknown", () => { const w = world({ org: { status: "paused" } }); return { w, req: w.req() }; }],
    ["org record missing", () => { const w = world({ org: { orgId: "org_other" } }); return { w, req: w.req() }; }],
    ["suspended org + wrong secret", () => { const w = world({ org: { status: "suspended" } }); return { w, req: w.req(`Bearer ${wrongSecret(w.secret)}`) }; }],
    ["canceled org + wrong secret", () => { const w = world({ org: { status: "canceled" } }); return { w, req: w.req(`Bearer ${wrongSecret(w.secret)}`) }; }],
    ["no scope + wrong secret (T-B9)", () => { const w = world({ key: { scopes: [] } }); return { w, req: w.req(`Bearer ${wrongSecret(w.secret)}`) }; }],
    ["session cookie only", () => { const w = world(); return { w, req: w.req(null, { cookie: "__session=forged" }) }; }],
  ];
  let reference: Awaited<ReturnType<typeof snap>> | null = null;
  it.each(cases)("%s → 401 invalid_api_key, identical bytes", async (_n, mk) => {
    const { w, req } = mk();
    const s = await snap(await handleListModels(req, w.deps));
    expect(s.status).toBe(401);
    expect(JSON.parse(s.raw).error.code).toBe("invalid_api_key");
    reference ??= s;
    expect({ ...s, raw: undefined }).toEqual({ ...reference, raw: undefined });
  });
});

describe("rows 5/7/8 — 403s only after a successful match", () => {
  it("suspended org + valid key → 403 org_suspended; unsuspend → next request 200 (T-B5)", async () => {
    const w = world({ org: { status: "suspended" } });
    expect(JSON.parse(await (await handleListModels(w.req(), w.deps)).text()).error.code).toBe("org_suspended");
    w.org.status = "active";
    expect((await handleListModels(w.req(), w.deps)).status).toBe(200);
  });
  it("valid key without models:read → 403 insufficient_scope", async () => {
    const w = world({ key: { scopes: ["verifications:read"] } });
    expect(JSON.parse(await (await handleListModels(w.req(), w.deps)).text()).error.code).toBe("insufficient_scope");
  });
  it("suspended beats missing scope (row 5 before row 7)", async () => {
    const w = world({ org: { status: "suspended" }, key: { scopes: [] } });
    expect(JSON.parse(await (await handleListModels(w.req(), w.deps)).text()).error.code).toBe("org_suspended");
  });
  it("live key: API_PLANS is empty, so every live key is refused (test credentials only)", async () => {
    const w = world({ mode: "live", org: { plan: { planId: "anything", status: "active" } } });
    expect(JSON.parse(await (await handleListModels(w.req(), w.deps)).text()).error.code).toBe("live_key_requires_plan");
  });
  it.each([
    ["live key", { mode: "live" as KeyMode }],
    ["test key without scope", { key: { scopes: [] } }],
    ["live key without scope", { mode: "live" as KeyMode, key: { scopes: [] } }],
  ])("CD-3: %s with a WRONG secret → 401 (no 403 is reachable before the hash match)", async (_n, o) => {
    const w = world(o);
    expect((await handleListModels(w.req(`Bearer ${wrongSecret(w.secret)}`), w.deps)).status).toBe(401);
  });
  it("CODE ORDER (CD-3, accepted): live-without-plan is evaluated before missing scope", async () => {
    const w = world({ mode: "live", key: { scopes: [] } });
    expect(JSON.parse(await (await handleListModels(w.req(), w.deps)).text()).error.code).toBe("live_key_requires_plan");
  });
});

describe("row 3 — fail closed on pepper/store failure (T-B6, B-1)", () => {
  const bad: PepperSet = { status: "unavailable", reason: "missing" };
  it("pepper missing + valid key → 503", async () => {
    const w = world({ peppers: () => bad });
    expect((await handleListModels(w.req(), w.deps)).status).toBe(503);
  });
  it.each([["malformed token", "Bearer cpk_test_short"], ["missing header", null]])(
    "B-1: pepper missing + %s → 503 (not 401)",
    async (_n, auth) => {
      const w = world({ peppers: () => bad });
      expect((await handleListModels(w.req(auth as string | null), w.deps)).status).toBe(503);
    },
  );
  it.each(["getKey", "getOrg", "getApp"] as const)("%s throws → 503, never 200/401", async (dep) => {
    const w = world();
    const principal = { ...w.deps.principal, [dep]: async () => { throw new Error("UNAVAILABLE secret-ish detail"); } };
    const r = await handleListModels(w.req(), { ...w.deps, principal });
    expect(r.status).toBe(503);
    expect(await r.text()).not.toMatch(/UNAVAILABLE|detail/);
  });
  const throwingStore = (w: ReturnType<typeof world>) => {
    const boom = async (id: string): Promise<null> => { w.calls.push(`THROW:${id}`); throw new Error("store down"); };
    return { ...w.deps, principal: { ...w.deps.principal, getKey: boom, getOrg: boom, getApp: boom } };
  };
  it.each([["malformed token", "Bearer cpk_test_short"], ["missing header", null], ["not Bearer", "Basic x"]])(
    "CD-2: store down + healthy pepper + %s → identical 401, ZERO store reads (no probe on junk input)",
    async (_n, auth) => {
      const w = world();
      const healthy = await snap(await handleListModels(w.req(auth as string | null), w.deps));
      const down = await snap(await handleListModels(w.req(auth as string | null), throwingStore(w)));
      expect(down.status).toBe(401);
      expect({ ...down, raw: undefined }).toEqual({ ...healthy, raw: undefined });
      expect(w.calls.filter((c) => c !== "peppers")).toEqual([]);
    },
  );
  it.each([["valid key", (w: ReturnType<typeof world>) => w.secret], ["unknown well-formed key", () => world().secret]])(
    "CD-2: store down + %s (reaches a store read) → 503",
    async (_n, pick) => {
      const w = world();
      const r = await handleListModels(w.req(`Bearer ${pick(w)}`), throwingStore(w));
      expect(r.status).toBe(503);
      expect(w.calls.some((c) => c.startsWith("THROW:"))).toBe(true);
    },
  );
  it("CD-4: a guard-dependency failure is a generic 503 (no message, stack or identifier)", async () => {
    const w = world();
    const r = await handleListModels(w.req(), {
      ...w.deps, principal: { ...w.deps.principal, peppers: () => { throw new Error(`pepper boom ${w.orgId}`); } },
    });
    expect(r.status).toBe(503);
    const t = await r.text();
    expect(JSON.parse(t).error.code).toBe("api_unavailable");
    expect(t).not.toMatch(/boom|Error|at |org_|app_|cpk_/);
    expect(t).not.toContain(w.m.key.keyId);
  });
  it("real reader: a short pepper in the environment → unavailable (no fallback)", () => {
    expect(secrets.readApiKeyPeppers(testEnv({ API_KEY_PEPPER: "c2hvcnQ" })).status).toBe("unavailable");
    expect(secrets.readApiKeyPeppers(testEnv({})).status).toBe("unavailable");
  });
});

describe("post-authentication failure → generic 500 (T-B8, rescoped)", () => {
  it("catalog serialization throws → 500 internal_error, nothing request-derived in the body", async () => {
    const w = world();
    const r = await handleListModels(w.req(undefined, { "x-evil": "INJECTED" }), {
      ...w.deps, catalogJson: () => { throw new Error(`boom ${w.secret}`); },
    });
    expect(r.status).toBe(500);
    const t = await r.text();
    expect(JSON.parse(t).error.code).toBe("internal_error");
    expect(t).not.toContain("INJECTED");
    expect(t).not.toMatch(/boom|Error|at |cpk_|org_|app_/);
    expect(t).not.toContain(w.m.key.keyId);
  });
});

describe("redaction, tenant isolation, read-only, work equivalence", () => {
  it("the presented secret, keyId and pepper never appear in any response", async () => {
    const w = world();
    const variants = [w.req(), w.req(`Bearer ${wrongSecret(w.secret)}`), w.req("Bearer cpk_test_short")];
    for (const v of variants) {
      const r = await handleListModels(v, w.deps);
      const all = (await r.text()) + JSON.stringify([...r.headers.entries()]);
      expect(all).not.toContain(w.secret.split("_")[3]);
      expect(all).not.toContain(w.m.key.keyId);
      expect(all).not.toContain(good.current.toString("hex"));
      expect(all).not.toContain(good.current.toString("base64url"));
    }
  });
  it("reads only the key's own org and app; client tenant headers are ignored; no writer is reachable", async () => {
    const w = world();
    const r = await handleListModels(w.req(undefined, { "x-org-id": "org_victim", "x-app-id": "app_victim" }), w.deps);
    expect(r.status).toBe(200);
    expect(w.calls.filter((c) => c !== "peppers").sort()).toEqual([`app:${w.appId}`, `key:${w.m.key.keyId}`, `org:${w.orgId}`].sort());
    expect(Object.keys(w.deps.principal).sort()).toEqual(["getApp", "getKey", "getOrg", "now", "peppers"]);
  });
  it("key of org A pointing at org B's app is refused (cross-tenant record)", async () => {
    const a = world();
    const b = world();
    a.key.appId = b.appId;
    const principal = { ...a.deps.principal, getApp: b.deps.principal.getApp };
    expect((await handleListModels(a.req(), { ...a.deps, principal })).status).toBe(401);
  });
  it("constant-time comparison: valid and wrong secrets are both compared with crypto.timingSafeEqual on 32-byte digests", async () => {
    const spy = jest.spyOn(nodeCrypto, "timingSafeEqual");
    const w = world();
    for (const auth of [`Bearer ${w.secret}`, `Bearer ${wrongSecret(w.secret)}`]) {
      spy.mockClear();
      await handleListModels(w.req(auth), w.deps);
      expect(spy).toHaveBeenCalledTimes(1); // one candidate (no previous pepper)
      for (const [x, y] of spy.mock.calls) expect([(x as Buffer).length, (y as Buffer).length]).toEqual([32, 32]);
    }
    spy.mockRestore();
  });
  it("unknown keyId, wrong secret and valid key cost the same number of HMAC computations", async () => {
    const spy = jest.spyOn(secrets, "hmacWith");
    const count = async (w: ReturnType<typeof world>, req: Request) => { spy.mockClear(); await handleListModels(req, w.deps); return spy.mock.calls.length; };
    const w = world();
    const o = world();
    const valid = await count(w, w.req());
    const wrong = await count(w, w.req(`Bearer ${wrongSecret(w.secret)}`));
    const unknown = await count(w, w.req(`Bearer ${o.secret}`));
    spy.mockRestore();
    expect(valid).toBeGreaterThan(0);
    expect(new Set([valid, wrong, unknown]).size).toBe(1);
  });
});

describe("Q-2 precedence (tenancy-and-auth §4.3 table): the first matching row wins, nothing leaks", () => {
  const throwing = () => { throw new Error("dep down"); };
  type Row = [string, number, string | null, () => { w: ReturnType<typeof world>; deps: ModelsHandlerDeps; req: Request }];
  const rows: Row[] = [
    ["0 disabled beats a broken pepper and store", 404, null, () => {
      const w = world({ peppers: throwing });
      return { w, req: w.req(), deps: { ...w.deps, enabled: false, principal: { ...w.deps.principal, getKey: async () => throwing() } } };
    }],
    ["1 pepper down beats a malformed credential", 503, "api_unavailable", () => {
      const w = world({ peppers: () => ({ status: "unavailable", reason: "missing" }) });
      return { w, req: w.req("Bearer junk"), deps: w.deps };
    }],
    ["1 pepper down beats canceled + suspended-looking + live + no scope", 503, "api_unavailable", () => {
      const w = world({ mode: "live", org: { status: "canceled" }, key: { scopes: [] }, peppers: () => ({ status: "unavailable", reason: "missing" }) });
      return { w, req: w.req(), deps: w.deps };
    }],
    ["2 canceled (verified key) beats live-without-plan and missing scope", 401, "invalid_api_key", () => {
      const w = world({ mode: "live", org: { status: "canceled" }, key: { scopes: [] } });
      return { w, req: w.req(), deps: w.deps };
    }],
    ["2 wrong secret beats suspended", 401, "invalid_api_key", () => {
      const w = world({ org: { status: "suspended" } });
      return { w, req: w.req(`Bearer ${wrongSecret(w.secret)}`), deps: w.deps };
    }],
    ["3 suspended beats live-without-plan and missing scope", 403, "org_suspended", () => {
      const w = world({ mode: "live", org: { status: "suspended" }, key: { scopes: [] } });
      return { w, req: w.req(), deps: w.deps };
    }],
    ["4 live-without-plan beats missing scope", 403, "live_key_requires_plan", () => {
      const w = world({ mode: "live", key: { scopes: [] } });
      return { w, req: w.req(), deps: w.deps };
    }],
    ["5 missing scope (test key, active org)", 403, "insufficient_scope", () => {
      const w = world({ key: { scopes: ["verifications:read"] } });
      return { w, req: w.req(), deps: w.deps };
    }],
    ["6 post-authentication failure", 500, "internal_error", () => {
      const w = world();
      return { w, req: w.req(), deps: { ...w.deps, catalogJson: throwing } };
    }],
  ];
  it.each(rows)("%s → %i %s", async (_n, status, code, mk) => {
    const { w, deps, req } = mk();
    const r = await handleListModels(req, deps);
    expect(r.status).toBe(status);
    const text = await r.text();
    if (code === null) {
      expect(text).toBe("");
      expect(w.calls).toEqual([]);
    } else {
      expect(JSON.parse(text).error.code).toBe(code);
    }
    const all = text + JSON.stringify([...r.headers.entries()]);
    for (const secretish of [w.orgId, w.appId, w.m.key.keyId, w.secret.split("_")[3], "dep down", "canceled", "Error"]) {
      expect(all).not.toContain(secretish);
    }
  });
});

describe("R7: request-id generation is inside the exception boundary", () => {
  it("newRequestId throws → generic 500 with the fixed placeholder id; the handler never rejects; no store read", async () => {
    const w = world();
    const r = await handleListModels(w.req(), { ...w.deps, newRequestId: () => { throw new Error(`rng down ${w.orgId}`); } });
    expect(r.status).toBe(500);
    const t = await r.text();
    expect(JSON.parse(t).error).toMatchObject({ code: "internal_error", request_id: UNAVAILABLE_REQUEST_ID });
    expect(r.headers.get("x-request-id")).toBe(UNAVAILABLE_REQUEST_ID);
    expect(t).not.toMatch(/rng|Error|org_|app_|cpk_/);
    expect(w.calls).toEqual([]);
  });
  it.each([
    ["header-illegal characters", "req_bad\nvalue"],
    ["non-ASCII", "req_\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9"],
    ["empty", ""],
    ["wrong shape", "req_short"],
    ["no prefix", "x".repeat(28)],
    ["not a string", 42 as unknown as string],
  ])("N1: injected generator returns an invalid id (%s) → generic 500 with the fixed placeholder; never rejects; no store read", async (_n, bad) => {
    const w = world();
    const r = await handleListModels(w.req(), { ...w.deps, newRequestId: () => bad });
    expect(r.status).toBe(500);
    const t = await r.text();
    expect(JSON.parse(t).error).toMatchObject({ code: "internal_error", request_id: UNAVAILABLE_REQUEST_ID });
    expect(r.headers.get("x-request-id")).toBe(UNAVAILABLE_REQUEST_ID);
    expect(w.calls).toEqual([]);
  });
  it("control: a working generator's id is used on success and on every error path", async () => {
    const w = world();
    expect((await handleListModels(w.req(), w.deps)).headers.get("x-request-id")).toMatch(/^req_test\d{20}$/);
    const e = await handleListModels(w.req("Bearer junk"), w.deps);
    expect(JSON.parse(await e.text()).error.request_id).toMatch(/^req_test\d{20}$/);
  });
});
