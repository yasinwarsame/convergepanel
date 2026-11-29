/**
 * D-Z7 Gate A — unit tests for the temporary `/api/auth/session` caller counter (lib/auth/sessionCallerCounter.ts).
 *
 * Covers: presence-only classification, the closed key enum (no injection), the activation window (inert before
 * start, at/after end, outside Production, for a >7-day window), the exact write shape, and failure containment
 * (sync throw, rejection, hang, slow write, Firestore unavailable, logger throwing, handler throwing).
 * firebase-admin is fully mocked; nothing leaves the process.
 */

import { NextRequest } from "next/server";

const DAY = 24 * 60 * 60 * 1000;
const START = "2026-12-01T00:00:00.000Z";
const END = "2026-12-08T00:00:00.000Z";
const START_MS = Date.parse(START);
const END_MS = Date.parse(END);

let mockWindow: { startUtc: string; endUtc: string } = { startUtc: START, endUtc: END };
jest.mock("@/lib/auth/sessionCallerCounterConfig", () => {
  const actual = jest.requireActual("@/lib/auth/sessionCallerCounterConfig");
  return {
    ...actual,
    get SESSION_CALLER_COUNTER_WINDOW() {
      return mockWindow;
    },
  };
});

type SetBehaviour = "ok" | "reject" | "throw_sync" | "hang" | "slow";
let mockSetBehaviour: SetBehaviour = "ok";
let mockDbAvailable = true;
const mockSet = jest.fn();
const mockDoc = jest.fn();
const mockCollection = jest.fn();
jest.mock("@/lib/firebase/admin", () => ({
  get adminDb() {
    if (!mockDbAvailable) return undefined;
    return {
      collection: (...cArgs: unknown[]) => {
        mockCollection(...cArgs);
        if (mockSetBehaviour === "throw_sync") throw new Error("collection exploded");
        return {
          doc: (...dArgs: unknown[]) => {
            mockDoc(...dArgs);
            return {
              set: (...sArgs: unknown[]) => {
                mockSet(...sArgs);
                if (mockSetBehaviour === "reject") return Promise.reject(new Error("write rejected"));
                if (mockSetBehaviour === "hang") return new Promise(() => undefined);
                if (mockSetBehaviour === "slow") return new Promise((r) => setTimeout(r, 60));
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

const mockLoggerWarn = jest.fn();
let mockLoggerThrows = false;
jest.mock("@/lib/logger", () => ({
  logger: {
    warn: (...args: unknown[]) => {
      mockLoggerWarn(...args);
      if (mockLoggerThrows) throw new Error("logger exploded");
    },
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  },
}));

import {
  classifyCredentialPresence,
  counterKey,
  COUNTED_METHODS,
  CREDENTIAL_CATEGORIES,
  isSessionCallerCounterActive,
  windowExpireAt,
  recordedMethod,
  statusClassOf,
  STATUS_CLASSES,
  withSessionCallerCounter,
} from "@/lib/auth/sessionCallerCounter";

const ORIGINAL_VERCEL_ENV = process.env.VERCEL_ENV;
let nowMs = START_MS + DAY;
let dateSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  mockWindow = { startUtc: START, endUtc: END };
  mockSetBehaviour = "ok";
  mockDbAvailable = true;
  mockLoggerThrows = false;
  process.env.VERCEL_ENV = "production";
  nowMs = START_MS + DAY + 3_600_000; // 2026-12-02T01:00Z
  dateSpy = jest.spyOn(Date, "now").mockImplementation(() => nowMs);
});

afterEach(() => {
  dateSpy.mockRestore();
});

afterAll(() => {
  if (ORIGINAL_VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = ORIGINAL_VERCEL_ENV;
});

function req(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/auth/session", { headers });
}

const okHandler = async () => new Response(JSON.stringify({ authenticated: false }), { status: 200 });

describe("classifyCredentialPresence — presence only", () => {
  const cases: Array<[string | null, string | undefined, string]> = [
    [null, undefined, "neither"],
    [null, "", "neither"],
    [null, "x", "cookie_only"],
    ["Bearer abc", undefined, "bearer_only"],
    ["bearer abc", undefined, "bearer_only"],
    ["BEARER\tabc", undefined, "bearer_only"],
    ["Bearer abc", "x", "both"],
    ["Bearer", undefined, "other_auth_only"],
    ["Bearer    ", undefined, "other_auth_only"],
    ["Basic dXNlcjpwYXNz", undefined, "other_auth_only"],
    ["Token abc", "x", "other_auth_and_cookie"],
    ["  ", undefined, "neither"],
    ["", "x", "cookie_only"],
    [" Bearer abc", undefined, "other_auth_only"],
  ];
  it.each(cases)("auth=%p cookie=%p → %s", (auth, cookie, expected) => {
    expect(classifyCredentialPresence(auth, cookie)).toBe(expected);
  });

  it("classifies by presence, never by token value: every bearer token value gives the same category", () => {
    const tokens = ["a", "eyJhbGciOiJSUzI1NiJ9.x.y", "x".repeat(10_000), "__proto__", "a.b.c", "%00", "é"];
    for (const t of tokens) {
      expect(classifyCredentialPresence(`Bearer ${t}`, undefined)).toBe("bearer_only");
      expect(classifyCredentialPresence(`Bearer ${t}`, t)).toBe("both");
      expect(classifyCredentialPresence(null, t)).toBe("cookie_only");
    }
  });
});

describe("statusClassOf", () => {
  it.each([
    [200, "2xx"], [204, "2xx"], [299, "2xx"], [301, "3xx"], [400, "4xx"], [401, "4xx"], [405, "4xx"],
    [500, "5xx"], [599, "5xx"], [199, "other"], [600, "other"], [NaN, "other"], [null, "5xx"],
  ] as Array<[number | null, string]>)("%p → %s", (status, expected) => {
    expect(statusClassOf(status)).toBe(expected);
  });
});

describe("counterKey — closed enum, no injection", () => {
  it("produces exactly the 4 × 6 × 5 enum product and nothing else", () => {
    const keys = new Set<string>();
    for (const m of COUNTED_METHODS) for (const c of CREDENTIAL_CATEGORIES) for (const s of STATUS_CLASSES) keys.add(counterKey(m, c, s));
    expect(keys.size).toBe(120);
    for (const k of keys) expect(k).toMatch(/^(GET|HEAD|POST|DELETE)__[a-z_]+__(2xx|3xx|4xx|5xx|other)$/);
  });

  it.each([
    ["__proto__", "neither", "2xx"],
    ["GET.x", "neither", "2xx"],
    ["get", "neither", "2xx"],
    ["GET", "__proto__", "2xx"],
    ["GET", "neither.evil", "2xx"],
    ["GET", "neither", "constructor"],
    ["GET", "neither", "2xx.x"],
  ])("rejects out-of-enum components (%s, %s, %s)", (m, c, s) => {
    expect(() => counterKey(m as never, c as never, s as never)).toThrow();
  });

  it("an out-of-enum method at runtime writes nothing and still returns the handler's response", async () => {
    const response = await okHandler();
    const wrapped = withSessionCallerCounter("__proto__" as never, async () => response);
    expect(await wrapped(req())).toBe(response);
    expect(mockSet).not.toHaveBeenCalled();
    // No key is known when the key itself could not be built: the log carries the reason only.
    expect(mockLoggerWarn.mock.calls).toStrictEqual([["[session-caller-counter] count lost", { reason: "error" }]]);
  });
});

describe("HEAD is recorded as its own method", () => {
  it.each([
    ["GET", "HEAD", "HEAD"],
    ["GET", "GET", "GET"],
    ["GET", "head", "GET"],
    ["GET", "__proto__", "GET"],
    ["GET", undefined, "GET"],
    ["POST", "HEAD", "POST"],
    ["DELETE", "HEAD", "DELETE"],
  ])("wrapper %s + request.method %p → %s", (m, rm, expected) => {
    expect(recordedMethod(m as never, rm)).toBe(expected);
  });

  it("a HEAD request through the GET wrapper is counted under HEAD", async () => {
    const response = await okHandler();
    const r = new NextRequest("http://localhost/api/auth/session", { method: "HEAD", headers: { Cookie: "__session=x" } });
    expect(await withSessionCallerCounter("GET", async () => response)(r)).toBe(response);
    expect(Object.keys(mockSet.mock.calls[0][0].counts)).toStrictEqual(["HEAD__cookie_only__2xx"]);
  });
});

describe("activation window", () => {
  it("the real config window is exactly the owner-approved 2026-12-02 → 2026-12-09 window, inert outside it", () => {
    const real = jest.requireActual("@/lib/auth/sessionCallerCounterConfig");
    expect(real.SESSION_CALLER_COUNTER_WINDOW).toStrictEqual({ startUtc: "2026-12-02T00:00:00.000Z", endUtc: "2026-12-09T00:00:00.000Z" });
    mockWindow = real.SESSION_CALLER_COUNTER_WINDOW;
    const s = Date.parse("2026-12-02T00:00:00Z");
    const e = Date.parse("2026-12-09T00:00:00Z");
    for (const t of [0, START_MS, s - 1, e, e + DAY, Date.parse("2027-01-01T00:00:00Z")]) expect(isSessionCallerCounterActive(t)).toBe(false);
    for (const t of [s, s + DAY, e - 1]) expect(isSessionCallerCounterActive(t)).toBe(true);
    process.env.VERCEL_ENV = "preview";
    expect(isSessionCallerCounterActive(s + DAY)).toBe(false);
  });

  it.each([
    ["1 ms before start", START_MS - 1, false],
    ["exactly start", START_MS, true],
    ["inside", START_MS + 3 * DAY, true],
    ["1 ms before end", END_MS - 1, true],
    ["exactly end (exclusive)", END_MS, false],
    ["after end", END_MS + DAY, false],
  ])("%s → %p", (_label, t, expected) => {
    expect(isSessionCallerCounterActive(t as number)).toBe(expected);
  });

  it.each([undefined, "", "preview", "development", "Production", " production"])("inert outside Production (VERCEL_ENV=%p)", (v) => {
    if (v === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = v;
    expect(isSessionCallerCounterActive(START_MS + DAY)).toBe(false);
  });

  it("a window longer than 7 days is treated as inert at runtime", () => {
    mockWindow = { startUtc: START, endUtc: new Date(START_MS + 7 * DAY + 1).toISOString() };
    expect(isSessionCallerCounterActive(START_MS + DAY)).toBe(false);
    mockWindow = { startUtc: START, endUtc: new Date(START_MS + 7 * DAY).toISOString() };
    expect(isSessionCallerCounterActive(START_MS + DAY)).toBe(true);
  });

  it("an inverted, empty or unparseable window is inert", () => {
    for (const w of [{ startUtc: END, endUtc: START }, { startUtc: START, endUtc: START }, { startUtc: "nope", endUtc: END }, { startUtc: START, endUtc: "" }]) {
      mockWindow = w;
      expect(isSessionCallerCounterActive(START_MS + DAY)).toBe(false);
    }
  });

  it.each([
    ["before start", START_MS - 1],
    ["after end", END_MS],
  ])("inert %s: exact pass-through (same promise), no header/cookie read, no write, no log", async (_l, t) => {
    nowMs = t;
    const p = okHandler();
    const handler = jest.fn(() => p);
    const getSpy = jest.fn();
    const probe = { headers: { get: getSpy }, get cookies() { throw new Error("cookies must not be read"); } } as unknown as NextRequest;
    const wrapped = withSessionCallerCounter("GET", handler);
    expect(wrapped(probe)).toBe(p);
    await p;
    expect(handler).toHaveBeenCalledWith(probe);
    expect(getSpy).not.toHaveBeenCalled();
    expect(mockCollection).not.toHaveBeenCalled();
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });
});

describe("write shape", () => {
  it("writes exactly one merged increment with the fixed schema, keyed only by enums", async () => {
    const response = await okHandler();
    const wrapped = withSessionCallerCounter("GET", async () => response);
    const r = req({ Cookie: "__session=COOKIEVALUE_SHOULD_NOT_APPEAR", Authorization: "Bearer TOKEN_SHOULD_NOT_APPEAR" });
    expect(await wrapped(r)).toBe(response);
    expect(mockCollection).toHaveBeenCalledTimes(1);
    expect(mockCollection).toHaveBeenCalledWith("opsSessionCallerCounts");
    expect(mockDoc).toHaveBeenCalledWith("auth-session_2026-12-02");
    expect(mockSet).toHaveBeenCalledTimes(1);
    expect(mockSet.mock.calls[0]).toStrictEqual([
      {
        endpoint: "/api/auth/session",
        day: "2026-12-02",
        schemaVersion: 1,
        expireAt: new Date(END_MS + 7 * DAY),
        counts: { GET__both__2xx: { __increment: 1 } },
      },
      { merge: true },
    ]);
    // toStrictEqual already rejects an extra undefined-valued field; pin the exact key sets as well.
    expect(Object.keys(mockSet.mock.calls[0][0])).toStrictEqual(["endpoint", "day", "schemaVersion", "expireAt", "counts"]);
    expect(Object.keys(mockSet.mock.calls[0][0].counts)).toStrictEqual(["GET__both__2xx"]);
    expect(Object.keys(mockSet.mock.calls[0][1])).toStrictEqual(["merge"]);
    expect(JSON.stringify(mockSet.mock.calls)).not.toMatch(/SHOULD_NOT_APPEAR/);
  });

  it("buckets by UTC day", async () => {
    nowMs = Date.parse("2026-12-03T23:59:59.999Z");
    await withSessionCallerCounter("POST", okHandler)(req());
    nowMs = Date.parse("2026-12-04T00:00:00.000Z");
    await withSessionCallerCounter("POST", okHandler)(req());
    expect(mockDoc.mock.calls).toEqual([["auth-session_2026-12-03"], ["auth-session_2026-12-04"]]);
    // Owner ruling: every document of a window shares expireAt = window end + 7 days.
    expect(mockSet.mock.calls.map((c) => c[0].expireAt)).toStrictEqual([new Date(END_MS + 7 * DAY), new Date(END_MS + 7 * DAY)]);
  });

  it("all documents of a window share one expireAt; the earliest survives until end + 7 days and lives at most 14 days", async () => {
    const instants = [START_MS, START_MS + 1, START_MS + 3 * DAY + 5, END_MS - 1];
    for (const t of instants) {
      nowMs = t;
      await withSessionCallerCounter("GET", okHandler)(req());
    }
    expect(mockDoc.mock.calls.map((c) => c[0])).toStrictEqual(["auth-session_2026-12-01", "auth-session_2026-12-01", "auth-session_2026-12-04", "auth-session_2026-12-07"]);
    const expiries = mockSet.mock.calls.map((c) => (c[0].expireAt as Date).getTime());
    expect(new Set(expiries)).toStrictEqual(new Set([END_MS + 7 * DAY]));
    expect(windowExpireAt()).toStrictEqual(new Date(END_MS + 7 * DAY));
    // The day-1 document is not deleted before the window ends + the analysis period...
    expect(Math.min(...expiries)).toBeGreaterThanOrEqual(END_MS + 7 * DAY);
    // ...and the earliest document's lifetime is bounded by window (<= 7 d) + 7 d.
    expect(Math.max(...expiries) - START_MS).toBeLessThanOrEqual(14 * DAY);
  });

  it("counts the actual returned status class", async () => {
    await withSessionCallerCounter("POST", async () => new Response("", { status: 401 }))(req());
    await withSessionCallerCounter("DELETE", async () => new Response("", { status: 503 }))(req({ Cookie: "__session=a" }));
    expect(mockSet.mock.calls.map((c) => Object.keys(c[0].counts))).toEqual([["POST__neither__4xx"], ["DELETE__cookie_only__5xx"]]);
  });
});

describe("concurrency: one atomic merge-increment per request", () => {
  it("N concurrent requests produce N independent set(…, {merge:true}) increments — no read, transaction or update", async () => {
    const N = 25;
    const response = await okHandler();
    const wrapped = withSessionCallerCounter("POST", async () => response);
    // The fake document exposes ONLY set(): a get(), update() or runTransaction() would throw and be logged as an error.
    const results = await Promise.all(Array.from({ length: N }, () => wrapped(req({ Cookie: "__session=a" }))));
    expect(results.every((r) => r === response)).toBe(true);
    expect(mockSet).toHaveBeenCalledTimes(N);
    for (const call of mockSet.mock.calls) {
      expect(call[1]).toStrictEqual({ merge: true });
      expect(call[0].counts).toStrictEqual({ POST__cookie_only__2xx: { __increment: 1 } });
    }
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  it("source: the write path is a single set with merge and FieldValue.increment; no get/update/transaction/batch", () => {
    const src = require("fs").readFileSync(require("path").join(__dirname, "..", "sessionCallerCounter.ts"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(src.match(/\.set\(/g)).toHaveLength(1);
    expect(src).toMatch(/\{ merge: true \}/);
    expect(src).toMatch(/FieldValue\.increment\(1\)/);
    expect(src).not.toMatch(/\.get\(\)|\.update\(|runTransaction|\.batch\(|\.create\(/);
  });
});

describe("failure containment", () => {
  it.each(["reject", "throw_sync"] as SetBehaviour[])("%s: same Response returned, fixed enum log only", async (b) => {
    mockSetBehaviour = b;
    const response = await okHandler();
    expect(await withSessionCallerCounter("GET", async () => response)(req({ Cookie: "__session=SECRETVALUE" }))).toBe(response);
    expect(mockLoggerWarn.mock.calls).toStrictEqual([["[session-caller-counter] count lost", { reason: "error", bucket: "GET__cookie_only__2xx" }]]);
  });

  it("Firestore unavailable: same Response, reason=unavailable", async () => {
    mockDbAvailable = false;
    const response = await okHandler();
    expect(await withSessionCallerCounter("GET", async () => response)(req())).toBe(response);
    expect(mockLoggerWarn.mock.calls).toStrictEqual([["[session-caller-counter] count lost", { reason: "unavailable", bucket: "GET__neither__2xx" }]]);
  });

  it("hung write: response returned within the 250 ms bound (+ slack), reason=timeout", async () => {
    mockSetBehaviour = "hang";
    const response = await okHandler();
    const t0 = performance.now();
    expect(await withSessionCallerCounter("GET", async () => response)(req())).toBe(response);
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(240);
    expect(elapsed).toBeLessThan(600);
    expect(mockLoggerWarn.mock.calls).toStrictEqual([["[session-caller-counter] count indeterminate", { reason: "timeout", bucket: "GET__neither__2xx" }]]);
  });

  it("slow (60 ms) write: awaited, no failure logged", async () => {
    mockSetBehaviour = "slow";
    const response = await okHandler();
    expect(await withSessionCallerCounter("GET", async () => response)(req())).toBe(response);
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  it("logger throwing during a failed write never reaches the response", async () => {
    mockSetBehaviour = "reject";
    mockLoggerThrows = true;
    const response = await okHandler();
    expect(await withSessionCallerCounter("GET", async () => response)(req())).toBe(response);
  });

  it("a throwing handler rethrows the SAME error after a 5xx count", async () => {
    const boom = new Error("handler failed");
    await expect(withSessionCallerCounter("POST", async () => { throw boom; })(req())).rejects.toBe(boom);
    expect(Object.keys(mockSet.mock.calls[0][0].counts)).toEqual(["POST__neither__5xx"]);
  });

  it("a throwing handler with a failing counter still rethrows the SAME error", async () => {
    mockSetBehaviour = "throw_sync";
    const boom = new Error("handler failed");
    await expect(withSessionCallerCounter("POST", async () => { throw boom; })(req())).rejects.toBe(boom);
  });
});
