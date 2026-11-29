/**
 * D-Z7 Gate A — `/api/auth/session` with the caller counter ACTIVE must answer exactly like the same route with the
 * counter REMOVED (the wrapper replaced by identity), across a corpus of odd requests and every counter failure mode;
 * and the only data the counter hands to Firestore is the fixed schema with one enum key.
 *
 * Two independent module instances of the route are loaded:
 *   - `removed`: `@/lib/auth/sessionCallerCounter` mocked so `withSessionCallerCounter(_, h) === h` (pre-counter route);
 *   - `active`:  the real counter, with the window config mocked to contain "now" and VERCEL_ENV=production.
 * Firebase Admin, the logger and auth telemetry are mocked; nothing leaves the process.
 */

import type { NextRequest as NextRequestT } from "next/server";

const START = "2026-12-01T00:00:00.000Z";
const END = "2026-12-08T00:00:00.000Z";
const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

jest.mock("@/lib/auth/sessionCallerCounterConfig", () => ({
  ...jest.requireActual("@/lib/auth/sessionCallerCounterConfig"),
  SESSION_CALLER_COUNTER_WINDOW: { startUtc: "2026-12-01T00:00:00.000Z", endUtc: "2026-12-08T00:00:00.000Z" },
}));

// ---- Firebase Admin: auth behaviour keyed on markers, Firestore recorder with switchable failure mode ----
const VALID_COOKIE = "VALIDCOOKIE_MARKER_c0ffee";
const VALID_ID_TOKEN = "IDTOKEN_MARKER_valid";
const UID = "UID_MARKER_42";
const MINTED = "MINTEDCOOKIE_MARKER_beef";

type StoreMode = "ok" | "reject" | "throw_sync" | "hang" | "slow" | "unavailable";
let mockStoreMode: StoreMode = "ok";
const mockStoreCalls: unknown[][] = [];

jest.mock("@/lib/firebase/admin", () => ({
  get adminAuth() {
    return {
      verifyIdToken: async (t: string) => {
        if (t === VALID_ID_TOKEN) return { uid: UID };
        throw new Error("mock id token rejected");
      },
      createSessionCookie: async (t: string) => {
        if (t === VALID_ID_TOKEN) return MINTED;
        throw new Error("mock cookie mint failed");
      },
      verifySessionCookie: async (c: string) => {
        if (c === VALID_COOKIE) return { uid: UID };
        throw Object.assign(new Error("mock session cookie rejected"), { code: "auth/argument-error" });
      },
    };
  },
  get adminDb() {
    if (mockStoreMode === "unavailable") return undefined;
    return {
      collection: (...a: unknown[]) => {
        mockStoreCalls.push(["collection", ...a]);
        if (mockStoreMode === "throw_sync") throw new Error("collection exploded");
        return {
          doc: (...d: unknown[]) => {
            mockStoreCalls.push(["doc", ...d]);
            return {
              set: (...s: unknown[]) => {
                mockStoreCalls.push(["set", ...s]);
                if (mockStoreMode === "reject") return Promise.reject(new Error("rejected"));
                if (mockStoreMode === "hang") return new Promise(() => undefined);
                if (mockStoreMode === "slow") return new Promise((r) => setTimeout(r, 40));
                return Promise.resolve();
              },
            };
          },
        };
      },
    };
  },
}));

jest.mock("firebase-admin/firestore", () => ({
  FieldValue: { increment: (n: number) => ({ __increment: n }) },
}));

const mockLogCalls: unknown[][] = [];
jest.mock("@/lib/logger", () => ({
  logger: {
    error: (...a: unknown[]) => mockLogCalls.push(["logger.error", ...a]),
    warn: (...a: unknown[]) => mockLogCalls.push(["logger.warn", ...a]),
    info: (...a: unknown[]) => mockLogCalls.push(["logger.info", ...a]),
    debug: (...a: unknown[]) => mockLogCalls.push(["logger.debug", ...a]),
  },
}));
jest.mock("@/lib/authTelemetry", () => ({
  logAuthSessionEvent: (...a: unknown[]) => mockLogCalls.push(["telemetry", ...a]),
}));

type Handler = (req: NextRequestT) => Promise<Response>;
type Route = { GET: Handler; POST: Handler; DELETE: Handler };

let removed: Route;
let active: Route;
let NextRequestCtor: typeof import("next/server").NextRequest;

beforeAll(() => {
  jest.isolateModules(() => {
    jest.doMock("@/lib/auth/sessionCallerCounter", () => ({
      withSessionCallerCounter: (_m: string, h: Handler) => h,
    }));
    removed = require("@/app/api/auth/session/route");
  });
  jest.dontMock("@/lib/auth/sessionCallerCounter");
  jest.isolateModules(() => {
    active = require("@/app/api/auth/session/route");
    NextRequestCtor = require("next/server").NextRequest;
  });
});

const ORIGINAL_VERCEL_ENV = process.env.VERCEL_ENV;
let dateSpy: jest.SpyInstance;
let consoleSpies: jest.SpyInstance[] = [];
const consoleCalls: unknown[][] = [];

beforeEach(() => {
  mockStoreMode = "ok";
  mockStoreCalls.length = 0;
  mockLogCalls.length = 0;
  consoleCalls.length = 0;
  process.env.VERCEL_ENV = "production";
  dateSpy = jest.spyOn(Date, "now").mockImplementation(() => NOW);
  consoleSpies = (["log", "warn", "error", "info", "debug"] as const).map((k) =>
    jest.spyOn(console, k).mockImplementation((...a: unknown[]) => {
      consoleCalls.push([`console.${k}`, ...a]);
    }),
  );
});

afterEach(() => {
  dateSpy.mockRestore();
  consoleSpies.forEach((s) => s.mockRestore());
});

afterAll(() => {
  if (ORIGINAL_VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = ORIGINAL_VERCEL_ENV;
});

// ---- Request corpus (factories: bodies are single-use streams) ----
const utf8AsLatin1 = (s: string) => Buffer.from(s, "utf8").toString("latin1");
const HUGE = "H".repeat(7000) + "_MARKER";

type Case = { name: string; headers: Record<string, string>; cred: string; body?: string };
const HEADER_CASES: Case[] = [
  { name: "no credentials", headers: {}, cred: "neither" },
  { name: "valid-looking cookie", headers: { Cookie: `__session=${VALID_COOKIE}` }, cred: "cookie_only" },
  { name: "empty cookie", headers: { Cookie: "__session=" }, cred: "neither" },
  // Undecodable percent-escapes: Next's cookie parser drops the pair, so the route's own auth sees NO cookie and the
  // counter (which uses the same accessor) classifies it the same way — "present" means "visible to the route's auth".
  { name: "undecodable cookie", headers: { Cookie: '__session=%%%GARBAGE_MARKER<>"\\;;;=' }, cred: "neither" },
  { name: "garbage (decodable) cookie", headers: { Cookie: '__session=GARBAGE_MARKER<>"!@#$^&*' }, cred: "cookie_only" },
  { name: "huge cookie + huge header", headers: { Cookie: `__session=${HUGE}`, "X-Big": HUGE }, cred: "cookie_only" },
  { name: "unicode (utf-8 bytes) cookie", headers: { Cookie: `__session=${utf8AsLatin1("✓ünï_MARKER😀")}` }, cred: "cookie_only" },
  { name: "latin1 cookie", headers: { Cookie: "__session=éÿ_MARKER" }, cred: "cookie_only" },
  { name: "multiple cookies incl. duplicate __session", headers: { Cookie: `a=1; __session=DUP1_MARKER; __session=DUP2_MARKER; b=2` }, cred: "cookie_only" },
  { name: "__proto__/constructor cookie names", headers: { Cookie: "__proto__=PROTO_MARKER; constructor=CTOR_MARKER" }, cred: "neither" },
  { name: "bearer only", headers: { Authorization: "Bearer TOKEN_MARKER.a.b" }, cred: "bearer_only" },
  { name: "bearer with huge token", headers: { Authorization: `Bearer ${HUGE}` }, cred: "bearer_only" },
  { name: "malformed Authorization: Bearer w/o token", headers: { Authorization: "Bearer" }, cred: "other_auth_only" },
  { name: "malformed Authorization: Basic", headers: { Authorization: "Basic BASIC_MARKER==" }, cred: "other_auth_only" },
  { name: "malformed Authorization: __proto__", headers: { Authorization: "__proto__.GET__both__2xx" }, cred: "other_auth_only" },
  { name: "malformed Authorization + cookie", headers: { Authorization: "Token TOK_MARKER", Cookie: `__session=${VALID_COOKIE}` }, cred: "other_auth_and_cookie" },
  { name: "bearer + valid cookie", headers: { Authorization: "Bearer TOKEN_MARKER", Cookie: `__session=${VALID_COOKIE}` }, cred: "both" },
  { name: "bearer + garbage cookie", headers: { Authorization: "bearer TOKEN_MARKER", Cookie: "__session=GARBAGE_MARKER" }, cred: "both" },
  { name: "dots in header names/values", headers: { "X-A.b": "GET.__proto__.x", Cookie: "__session.x=DOT_MARKER" }, cred: "neither" },
];
const POST_BODIES: Array<{ name: string; body: string }> = [
  { name: "valid id token", body: JSON.stringify({ idToken: VALID_ID_TOKEN }) },
  { name: "invalid id token", body: JSON.stringify({ idToken: "BADTOKEN_MARKER" }) },
  { name: "missing id token", body: JSON.stringify({ nope: "BODY_MARKER" }) },
  { name: "non-JSON body", body: "not json BODY_MARKER {" },
  { name: "__proto__ body", body: '{"__proto__":{"idToken":"PROTO_MARKER"}}' },
];

function makeReq(method: string, headers: Record<string, string>, body?: string): NextRequestT {
  return new NextRequestCtor("https://convergepanel.com/api/auth/session", {
    method,
    headers: body !== undefined ? { ...headers, "Content-Type": "application/json" } : headers,
    body,
  });
}

async function snapshot(res: Response) {
  const headers = [...res.headers.entries()].filter(([k]) => k !== "set-cookie").sort();
  const setCookie = (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
  return { status: res.status, statusText: res.statusText, headers, setCookie, body: await res.text() };
}

/** `method` = the exported handler invoked; `http` = the request method; `recorded` = the expected counter method. */
type Scenario = { method: "GET" | "POST" | "DELETE"; http: string; recorded: string; label: string; headers: Record<string, string>; cred: string; body?: string };
const SCENARIOS: Scenario[] = [];
for (const c of HEADER_CASES) {
  SCENARIOS.push({ method: "GET", http: "GET", recorded: "GET", label: c.name, headers: c.headers, cred: c.cred });
  // Next.js serves HEAD through the GET export when no HEAD export exists.
  SCENARIOS.push({ method: "GET", http: "HEAD", recorded: "HEAD", label: `HEAD ${c.name}`, headers: c.headers, cred: c.cred });
  SCENARIOS.push({ method: "DELETE", http: "DELETE", recorded: "DELETE", label: c.name, headers: c.headers, cred: c.cred });
}
for (const c of HEADER_CASES) for (const b of POST_BODIES) SCENARIOS.push({ method: "POST", http: "POST", recorded: "POST", label: `${c.name} / ${b.name}`, headers: c.headers, cred: c.cred, body: b.body });

const MARKER_RE = /MARKER|c0ffee|beef|HHHHHHHH|TOKEN_|BASIC_|UID_|PROTO_|CTOR_|DUP\d/;
const ALLOWED_KEY = /^(GET|HEAD|POST|DELETE)__(bearer_only|cookie_only|both|neither|other_auth_only|other_auth_and_cookie)__(2xx|3xx|4xx|5xx|other)$/;

describe.each(["ok", "reject", "throw_sync", "hang", "slow", "unavailable"] as StoreMode[])("store mode %s", (mode) => {
  const scenarios = mode === "hang" ? SCENARIOS.filter((_, i) => i % 7 === 0) : SCENARIOS; // hang costs 250 ms each
  // Counter-ADDED latency per scenario (active minus the same request through the counter-removed route).
  const added: number[] = [];

  it.each(scenarios.map((s) => [`${s.method} ${s.label}`, s] as const))("%s: identical response with counter active vs removed", async (_n, s) => {
    mockStoreMode = mode;
    const r0 = performance.now();
    const removedRes = await removed[s.method](makeReq(s.http, s.headers, s.body));
    const removedMs = performance.now() - r0;
    const expected = await snapshot(removedRes);
    const logsWithoutCounter = mockLogCalls.length;
    expect(mockStoreCalls).toHaveLength(0); // the removed variant never touches the store

    const t0 = performance.now();
    const actualRes = await active[s.method](makeReq(s.http, s.headers, s.body));
    const elapsed = performance.now() - t0;
    expect(await snapshot(actualRes)).toEqual(expected);
    added.push(elapsed - removedMs);
    // Per request: only a gross ceiling (the 250 ms write budget + scheduling tolerance). A single wall-clock sample
    // also contains runner stalls (CI measured ~178 ms of stall on a 40 ms write), so the latency CONTRACT is asserted
    // on the median below and, with baseline subtraction and percentiles, in lib/auth/__tests__/sessionCallerCounterLatency.spec.ts.
    expect(elapsed).toBeLessThan(600);

    // Store shape: exactly the fixed schema with one enum key — or nothing for unavailable / sync throw.
    const sets = mockStoreCalls.filter((c) => c[0] === "set");
    if (mode === "unavailable" || mode === "throw_sync") {
      expect(sets).toHaveLength(0);
    } else {
      expect(mockStoreCalls).toEqual([
        ["collection", "opsSessionCallerCounts"],
        ["doc", "auth-session_2026-12-02"],
        ["set", expect.anything(), { merge: true }],
      ]);
      const data = sets[0][1] as Record<string, unknown>;
      expect(Object.keys(data)).toStrictEqual(["endpoint", "day", "schemaVersion", "expireAt", "counts"]);
      expect(data.endpoint).toBe("/api/auth/session");
      expect(data.day).toBe("2026-12-02");
      expect(data.schemaVersion).toBe(1);
      expect(data.expireAt).toStrictEqual(new Date(Date.parse(END) + 7 * DAY)); // window end + analysis period
      const counts = data.counts as Record<string, unknown>;
      expect(Object.getPrototypeOf(counts)).toBe(Object.prototype);
      const keys = Object.keys(counts);
      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatch(ALLOWED_KEY);
      const statusClass = `${String(expected.status)[0]}xx`;
      expect(keys[0]).toBe(`${s.recorded}__${s.cred}__${statusClass}`);
      expect(counts[keys[0]]).toEqual({ __increment: 1 });
    }

    // Privacy: nothing request- or identity-derived reaches the store or ANY log/console call.
    const storeText = JSON.stringify(mockStoreCalls);
    expect(storeText).not.toMatch(MARKER_RE);
    expect(storeText).not.toContain(UID);
    const counterLogs = mockLogCalls.slice(logsWithoutCounter).filter((c) => String(c[1]).includes("session-caller-counter"));
    expect(counterLogs).toHaveLength(mode === "ok" || mode === "slow" ? 0 : 1);
    for (const c of counterLogs) {
      expect(c[0]).toBe("logger.warn");
      const bucket = `${s.recorded}__${s.cred}__${String(expected.status)[0]}xx`;
      const expectedLog =
        mode === "hang"
          ? ["[session-caller-counter] count indeterminate", { reason: "timeout", bucket }]
          : ["[session-caller-counter] count lost", { reason: mode === "unavailable" ? "unavailable" : "error", bucket }];
      expect(c.slice(1)).toStrictEqual(expectedLog);
    }
    const allLogs = JSON.stringify([...mockLogCalls, ...consoleCalls], (_k, v) => (v instanceof Error ? { message: v.message, code: (v as { code?: unknown }).code } : v));
    expect(allLogs).not.toMatch(MARKER_RE);
    expect(allLogs).not.toContain(UID);
  });

  it("median counter-added latency matches the store behaviour (awaited write, 250 ms budget)", () => {
    expect(added).toHaveLength(scenarios.length);
    const sorted = [...added].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    if (mode === "slow") {
      expect(median).toBeGreaterThanOrEqual(35); // the 40 ms write is awaited
      expect(median).toBeLessThan(90);
    } else if (mode === "hang") {
      expect(median).toBeGreaterThanOrEqual(240); // cut off at the 250 ms budget, not earlier
      expect(median).toBeLessThan(300); // and not later
    } else {
      expect(median).toBeLessThan(20); // ok / reject / throw_sync / unavailable: negligible
    }
  });
});

describe("inert outside the window or outside Production", () => {
  it.each([
    ["before window", Date.parse(START) - 1, "production"],
    ["after window", Date.parse(END), "production"],
    ["preview", NOW, "preview"],
    ["unset VERCEL_ENV", NOW, undefined],
  ])("%s: no store call, no counter log, identical response", async (_l, t, env) => {
    dateSpy.mockImplementation(() => t as number);
    if (env === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = env as string;
    for (const s of SCENARIOS.filter((_, i) => i % 5 === 0)) {
      const expected = await snapshot(await removed[s.method](makeReq(s.http, s.headers, s.body)));
      expect(await snapshot(await active[s.method](makeReq(s.http, s.headers, s.body)))).toEqual(expected);
    }
    expect(mockStoreCalls).toHaveLength(0);
    expect(mockLogCalls.filter((c) => String(c[1]).includes("session-caller-counter"))).toHaveLength(0);
  });
});
