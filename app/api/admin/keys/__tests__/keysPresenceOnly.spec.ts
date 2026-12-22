/**
 * G-15 security correction — `/api/admin/keys` is presence-only, read-only and storage-free.
 *
 * Supersedes systemAdminTier.spec.ts (FIRST-ADMIN-C2), whose tier proofs are kept here: the route stays SYSTEM_ADMIN
 * only, through the real privileged-access guard (doubles only at the Firebase Admin SDK boundary).
 *
 * Cross-tenant access: not applicable. The route has no tenant, workspace or user scope; it reports deployment-level
 * presence to the system administrator tier only. Every other persona, including a governance administrator, is
 * refused below.
 */

jest.mock("@/lib/firebase/admin", () => require("@/lib/admin/__tests__/privilegedRouteHarness").firebaseAdminModuleDouble());

// Synthetic sentinel values only, never real provider keys. Getters, so each test can change presence.
const mockEnv: Record<string, string | undefined> = {};
jest.mock("@/lib/env", () => ({
  get OPENAI_API_KEY() { return mockEnv.OPENAI_API_KEY; },
  get ANTHROPIC_API_KEY() { return mockEnv.ANTHROPIC_API_KEY; },
  get XAI_API_KEY() { return mockEnv.XAI_API_KEY; },
  get PERPLEXITY_API_KEY() { return mockEnv.PERPLEXITY_API_KEY; },
  get GEMINI_API_KEY() { return mockEnv.GEMINI_API_KEY; },
}));

import { authCalls, dbLog, dbWrites, installPrivilegedHarness, routeRequest, signInAs, type Credentials, type Persona } from "@/lib/admin/__tests__/privilegedRouteHarness";
import * as ROUTE from "../route";

installPrivilegedHarness();

const SENTINELS = {
  OPENAI_API_KEY: "sk-SYNTHETIC-openai-0123456789abcdef",
  ANTHROPIC_API_KEY: "sk-ant-SYNTHETIC-anthropic-0123456789",
  XAI_API_KEY: "xai-SYNTHETIC-grok-0123456789abcdef",
  PERPLEXITY_API_KEY: "pplx-SYNTHETIC-0123456789abcdef",
  GEMINI_API_KEY: "AIzaSYNTHETIC-gemini-0123456789",
};
beforeEach(() => {
  for (const k of Object.keys(mockEnv)) delete mockEnv[k];
  Object.assign(mockEnv, SENTINELS);
});

const get = (c: Credentials) => ROUTE.GET(routeRequest("/api/admin/keys", { creds: c }));
const firestoreTouched = () => dbLog.some((e) => e.path.startsWith("appConfig")) || dbWrites().length > 0;

/** No value, mask, prefix, suffix or distinctive fragment of any sentinel appears anywhere in the body. */
function expectNoValueFragment(body: string) {
  expect(body).not.toContain("SYNTHETIC");
  expect(body).not.toContain("0123456789");
  expect(body).not.toContain("•");
  for (const v of Object.values(SENTINELS)) {
    expect(body).not.toContain(v);
    expect(body).not.toContain(v.slice(0, 6));
    expect(body).not.toContain(v.slice(-6));
  }
}

describe("/api/admin/keys — tier (kept from FIRST-ADMIN-C2)", () => {
  it.each<Persona>(["portal", "governance", "ordinary"])("persona %s (verified, signed in, not SYSTEM_ADMIN) → 403 and no presence data", async (p) => {
    const res = await get({ bearer: signInAs(p).bearer });
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).not.toContain("configured");
    expectNoValueFragment(body);
    expect(firestoreTouched()).toBe(false);
  });

  it("unauthenticated → 401, no presence data", async () => {
    const res = await get({});
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("configured");
  });

  it("a session cookie alone never reaches this route, even holding the claim", async () => {
    const res = await get({ cookie: signInAs("system").cookie });
    expect(res.status).toBe(401);
    expect(authCalls.getUser).not.toHaveBeenCalled();
  });

  it.each<Persona>(["system", "systemPlusGovernance"])("the live admin claim (%s) is admitted", async (p) => {
    expect((await get({ bearer: signInAs(p).bearer })).status).toBe(200);
  });
});

describe("/api/admin/keys — presence only, no values, no storage", () => {
  it("returns exactly one boolean per panel provider, plus source and verified:false — nothing else", async () => {
    const res = await get({ bearer: signInAs("system").bearer });
    const json = await res.json();
    expect(json).toEqual({
      status: { chatgpt: { configured: true }, claude: { configured: true }, grok: { configured: true }, perplexity: { configured: true }, gemini: { configured: true } },
      source: "deployment_environment",
      verified: false,
    });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("the body carries no credential value, mask, prefix, suffix or fragment", async () => {
    const res = await get({ bearer: signInAs("system").bearer });
    expectNoValueFragment(await res.text());
  });

  it("accurate status: absent, empty and whitespace-only values are NOT configured; each provider is independent", async () => {
    delete mockEnv.OPENAI_API_KEY;
    mockEnv.ANTHROPIC_API_KEY = "";
    mockEnv.XAI_API_KEY = "   ";
    const { status } = await (await get({ bearer: signInAs("system").bearer })).json();
    expect(status).toEqual({ chatgpt: { configured: false }, claude: { configured: false }, grok: { configured: false }, perplexity: { configured: true }, gemini: { configured: true } });
  });

  it("configured is not 'verified': an obviously invalid but non-empty value still reports configured, with verified:false", async () => {
    mockEnv.GEMINI_API_KEY = "x";
    const json = await (await get({ bearer: signInAs("system").bearer })).json();
    expect(json.status.gemini).toEqual({ configured: true });
    expect(json.verified).toBe(false);
  });

  it("no Firestore access at all on success: nothing read from appConfig, nothing written anywhere", async () => {
    expect((await get({ bearer: signInAs("system").bearer })).status).toBe(200);
    expect(dbLog.filter((e) => e.path.startsWith("appConfig"))).toEqual([]);
    expect(dbWrites()).toEqual([]);
  });
});

describe("/api/admin/keys — no write path", () => {
  it("exports GET only: POST, PUT, PATCH and DELETE do not exist (Next.js answers 405)", () => {
    const exported = Object.keys(ROUTE).filter((k) => /^[A-Z]+$/.test(k));
    expect(exported).toEqual(["GET"]);
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) expect((ROUTE as Record<string, unknown>)[m]).toBeUndefined();
  });

  it("no source module touches appConfig/modelKeys (the retired plaintext store); only history notes name it", () => {
    const { readdirSync, readFileSync, statSync } = require("fs") as typeof import("fs");
    const { join } = require("path") as typeof import("path");
    const ROOT = join(__dirname, "..", "..", "..", "..", "..");
    const SKIP = new Set(["node_modules", ".next", ".git", "__tests__", "docs", "public", "coverage"]);
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        if (SKIP.has(n)) continue;
        const p = join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|js|mjs|cjs)$/.test(n) && /modelKeys/.test(readFileSync(p, "utf8"))) hits.push(p.slice(ROOT.length + 1));
      }
    };
    for (const top of ["app", "lib", "components", "hooks", "scripts"]) walk(join(ROOT, top));
    expect(hits.sort()).toEqual(["app/api/admin/keys/route.ts", "lib/admin/providerCredentialPresence.ts"]);
    for (const f of hits) expect(readFileSync(join(ROOT, f), "utf8")).not.toMatch(/adminDb|collection\(|\.doc\(|\.set\(|\.update\(/);
  });
});
