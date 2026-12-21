/**
 * G-15 coverage gap B1 (GAP-1 in G15-TEST-REMOVAL-AUDIT.md) — credential-fragment leakage.
 *
 * Synthetic canary credentials only (never a real provider key, never a Production value). Each canary has a
 * distinctive unique part; the scanner rejects the full value, the first-4 / last-4 characters (the retired maskKey()
 * shape) and EVERY 4-character window of the unique part, in:
 *   - the HTTP response body and every response header, for each outcome (200, 401, 403, disabled account,
 *     malformed credential, the three fail-closed 503 paths);
 *   - every logger call (all methods spied, pass-through) and every console method (spied, silenced) — so both what
 *     the code asks to log and what the logger finally emits are scanned;
 *   - error messages: denial bodies, and the rejection raised if reading the environment throws;
 *   - telemetry: the route, presence module and guard import no analytics/telemetry client (static check) and make
 *     no outbound fetch (runtime check). The only "telemetry" the guard emits is the logger, scanned above.
 * The rendered admin page is scanned in app/admin/keys/__tests__/adminKeysPage.spec.tsx.
 *
 * Positive controls prove the scanner and the spies can fail (a masked first-4/last-4 string and a logged canary
 * fragment are both detected).
 */

jest.mock("@/lib/firebase/admin", () => require("@/lib/admin/__tests__/privilegedRouteHarness").firebaseAdminModuleDouble());

const mockEnv: Record<string, string | undefined> = {};
let mockThrowOn: string | null = null;
const mockRead = (k: string) => {
  if (mockThrowOn === k) throw new Error("environment read failed");
  return mockEnv[k];
};
jest.mock("@/lib/env", () => ({
  get OPENAI_API_KEY() { return mockRead("OPENAI_API_KEY"); },
  get ANTHROPIC_API_KEY() { return mockRead("ANTHROPIC_API_KEY"); },
  get XAI_API_KEY() { return mockRead("XAI_API_KEY"); },
  get PERPLEXITY_API_KEY() { return mockRead("PERPLEXITY_API_KEY"); },
  get GEMINI_API_KEY() { return mockRead("GEMINI_API_KEY"); },
  get DEEPSEEK_API_KEY() { return mockRead("DEEPSEEK_API_KEY"); },
}));

import { inspect } from "util";
import { readFileSync } from "fs";
import { join } from "path";
import { logger } from "@/lib/logger";
import { UIDS, authState, installPrivilegedHarness, routeRequest, signInAs, type Credentials, type Persona } from "@/lib/admin/__tests__/privilegedRouteHarness";
import * as ROUTE from "../route";

installPrivilegedHarness();

/** Synthetic canaries. The unique parts are random-looking so no 4-char window collides with normal output. */
const CANARIES: Record<string, { prefix: string; unique: string }> = {
  OPENAI_API_KEY: { prefix: "sk-CANARY", unique: "a1b2Qz7Xw4Vb9Kp2z9Y8" },
  ANTHROPIC_API_KEY: { prefix: "sk-ant-CANARY", unique: "Hn3Rt8Lq5Gd1Wc6Ue0Mj" },
  XAI_API_KEY: { prefix: "xai-CANARY", unique: "Zp4Fy9Ks2Nb7Tx3Qv8Hg" },
  PERPLEXITY_API_KEY: { prefix: "pplx-CANARY", unique: "Jw6Dm1Xr5Cy8Lk0Pf3Sb" },
  GEMINI_API_KEY: { prefix: "AIzaCANARY", unique: "Ve2Gq7Nh4Ru9Bt1Ys6Kd" },
  DEEPSEEK_API_KEY: { prefix: "sk-ds-CANARY", unique: "Mx8Wf3Jc0Ta5Hp9Lz2Qn" },
};
const value = (k: string) => CANARIES[k].prefix + CANARIES[k].unique;

/** Every forbidden needle: full value, first 4, last 4, every 4-char window of the unique part, and the marker. */
function forbiddenNeedles(): string[] {
  const out = new Set<string>(["CANARY"]);
  for (const k of Object.keys(CANARIES)) {
    const v = value(k);
    out.add(v);
    out.add(v.slice(0, 4));
    out.add(v.slice(-4));
    const u = CANARIES[k].unique;
    for (let i = 0; i + 4 <= u.length; i++) out.add(u.slice(i, i + 4));
  }
  return [...out];
}
const NEEDLES = forbiddenNeedles();

function leaks(text: string): string[] {
  return NEEDLES.filter((n) => text.includes(n));
}
function expectNoLeak(surface: string, text: string) {
  expect({ surface, leaked: leaks(text) }).toEqual({ surface, leaked: [] });
}

/* ---------- sinks ---------- */

const LOGGER_METHODS = ["error", "warn", "info", "debug"] as const;
const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug", "trace"] as const;
let loggerSpies: jest.SpyInstance[] = [];
let consoleSpies: jest.SpyInstance[] = [];
let fetchSpy: jest.SpyInstance | null = null;

beforeEach(() => {
  for (const k of Object.keys(mockEnv)) delete mockEnv[k];
  for (const k of Object.keys(CANARIES)) mockEnv[k] = value(k);
  mockThrowOn = null;
  // Pass-through logger spies (the real logger then writes to console, which is spied and silenced).
  loggerSpies = LOGGER_METHODS.map((m) => jest.spyOn(logger, m));
  consoleSpies = CONSOLE_METHODS.map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
  if (typeof globalThis.fetch === "function") fetchSpy = jest.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("no outbound fetch expected"); });
});
afterEach(() => {
  for (const s of [...loggerSpies, ...consoleSpies]) s.mockRestore();
  fetchSpy?.mockRestore();
  fetchSpy = null;
});

const allCalls = (spies: jest.SpyInstance[]) => spies.flatMap((s) => s.mock.calls).map((args) => inspect(args, { depth: 20 })).join("\n");
const loggerText = () => allCalls(loggerSpies);
const consoleText = () => allCalls(consoleSpies);

async function responseText(res: Response): Promise<{ body: string; headers: string }> {
  const headers = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
  return { body: await res.text(), headers };
}

/** Calls the route and scans every surface. Returns the status for the caller to pin. */
async function callAndScan(creds: Credentials): Promise<number> {
  const res = await ROUTE.GET(routeRequest("/api/admin/keys", { creds }));
  const { body, headers } = await responseText(res);
  expectNoLeak("response body", body);
  expectNoLeak("response headers", headers);
  expectNoLeak("logger calls", loggerText());
  expectNoLeak("console output", consoleText());
  if (fetchSpy) expect(fetchSpy).not.toHaveBeenCalled();
  return res.status;
}

/* ---------- positive controls: the scanner and the spies can fail ---------- */

describe("B1 positive controls (the leak scanner is not vacuous)", () => {
  it("detects the retired maskKey() first-4/last-4 shape and a bare 4-char window", () => {
    const v = value("OPENAI_API_KEY");
    expect(leaks(`${v.slice(0, 4)}…${v.slice(-4)}`).length).toBeGreaterThan(0);
    expect(leaks(`{"masked":"••••${v.slice(-4)}"}`)).toContain(v.slice(-4));
    expect(leaks(`x ${CANARIES.GEMINI_API_KEY.unique.slice(7, 11)} y`)).toContain(CANARIES.GEMINI_API_KEY.unique.slice(7, 11));
  });

  it("a canary fragment logged through the real logger is caught on both the logger and console surfaces", () => {
    logger.info("probe", { note: value("XAI_API_KEY").slice(-4) });
    expect(leaks(loggerText()).length).toBeGreaterThan(0);
    expect(leaks(consoleText()).length).toBeGreaterThan(0);
  });

  it("clean output passes", () => {
    expect(leaks('{"status":{"chatgpt":{"configured":true}},"source":"deployment_environment","verified":false}')).toEqual([]);
  });
});

/* ---------- every outcome ---------- */

describe("B1 /api/admin/keys — no credential or fragment on any surface, for every outcome", () => {
  it.each<Persona>(["system", "systemPlusGovernance"])("200 grant (%s): body, headers, logs, console clean; the grant WAS logged (non-vacuous)", async (p) => {
    expect(await callAndScan({ bearer: signInAs(p).bearer })).toBe(200);
    expect(loggerSpies[LOGGER_METHODS.indexOf("info")]).toHaveBeenCalledWith("privileged_access_granted", expect.objectContaining({ route: "GET /api/admin/keys" }));
  });

  it("200 grant while every provider is ABSENT except one: still clean (presence never derives from length/shape)", async () => {
    for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "XAI_API_KEY", "PERPLEXITY_API_KEY"]) mockEnv[k] = undefined;
    expect(await callAndScan({ bearer: signInAs("system").bearer })).toBe(200);
  });

  it("401 unauthenticated", async () => {
    expect(await callAndScan({})).toBe(401);
  });

  it("401 session cookie alone (bearer-only tier)", async () => {
    expect(await callAndScan({ cookie: signInAs("system").cookie })).toBe(401);
  });

  it.each<Persona>(["portal", "governance", "ordinary"])("403 non-SYSTEM_ADMIN persona %s; the denial WAS logged (non-vacuous)", async (p) => {
    expect(await callAndScan({ bearer: signInAs(p).bearer })).toBe(403);
    expect(loggerSpies[LOGGER_METHODS.indexOf("warn")]).toHaveBeenCalled();
  });

  it("401 disabled account holding the admin claim", async () => {
    expect(await callAndScan({ bearer: signInAs("system", { record: { disabled: true } }).bearer })).toBe(401);
  });

  it("401 malformed credential", async () => {
    expect(await callAndScan({ authorization: "Bearer not-a-jws" })).toBe(401);
  });

  it("503 getUser outage — even when the upstream error MESSAGE itself carries a canary, it is not echoed", async () => {
    const me = signInAs("system");
    authState.records.set(UIDS.system, Object.assign(new Error(`socket hang up ${value("OPENAI_API_KEY")}`), { code: "app/network-error" }));
    expect(await callAndScan({ bearer: me.bearer })).toBe(503);
    expect(loggerSpies[LOGGER_METHODS.indexOf("error")]).toHaveBeenCalledWith("privileged_auth_unavailable", expect.anything());
  });

  it("503 verifier outage", async () => {
    const me = signInAs("system");
    authState.tokens.set(me.bearer, Object.assign(new Error("connect ECONNREFUSED"), { code: "app/network-error" }));
    expect(await callAndScan({ bearer: me.bearer })).toBe(503);
  });

  it("503 Admin SDK uninitialised", async () => {
    const me = signInAs("system");
    authState.available = false;
    expect(await callAndScan({ bearer: me.bearer })).toBe(503);
  });

  it("internal error after the grant (environment read throws): the rejection message and stack carry no canary, nothing is logged with one", async () => {
    mockThrowOn = "GEMINI_API_KEY"; // read last, after the other four canaries were read
    let caught: unknown;
    try {
      await ROUTE.GET(routeRequest("/api/admin/keys", { creds: { bearer: signInAs("system").bearer } }));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expectNoLeak("thrown error", `${(caught as Error).message}\n${(caught as Error).stack ?? ""}`);
    expectNoLeak("logger calls", loggerText());
    expectNoLeak("console output", consoleText());
  });
});

/* ---------- telemetry ---------- */

describe("B1 telemetry surface", () => {
  it("route, presence module and guard import no analytics/telemetry/error-reporting client (the logger is their only sink)", () => {
    const ROOT = join(__dirname, "..", "..", "..", "..", "..");
    const FILES = ["app/api/admin/keys/route.ts", "lib/admin/providerCredentialPresence.ts", "lib/admin/privilegedAccess.ts", "app/admin/keys/page.tsx"];
    for (const f of FILES) {
      const src = readFileSync(join(ROOT, f), "utf8");
      const imports = src.match(/(?:from\s+|import\s*\(|require\s*\()\s*["'][^"']+["']/g) ?? [];
      expect({ f, telemetry: imports.filter((i) => /posthog|analytics|telemetry|sentry|segment|datadog|amplitude|mixpanel/i.test(i)) }).toEqual({ f, telemetry: [] });
    }
  });
});
