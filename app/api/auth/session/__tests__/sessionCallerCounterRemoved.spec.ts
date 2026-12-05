/**
 * D-Z7 removal: the temporary `/api/auth/session` caller counter is gone.
 *
 * The counter wrapped POST, DELETE and GET and, inside its 2026-12-02 → 2026-12-09 window in Vercel Production,
 * merged one aggregate increment per request into `opsSessionCallerCounts`. The removal restores the route to its
 * pre-counter source and deletes the module, its config and its specs. These guards prove:
 *
 *  - no request to any handler touches Firestore or emits a counter log line, even with VERCEL_ENV=production and the
 *    clock inside the former window (the conditions under which the counter used to write);
 *  - the session contract is unchanged: handlers are the route's own exports, and a broken Firestore handle cannot
 *    affect them, because the route never touches Firestore;
 *  - nothing deletes data: the change introduces no Firestore delete, no script and no migration. Documents already
 *    written stay until their own `expireAt` (TTL) or the documented, owner-authorized cleanup escalation;
 *  - no stale reference remains in shipped code, and firestore.rules still denies the collection to every client for
 *    as long as earlier documents exist.
 *
 * The route's full behavioural contract stays covered by ./sessionRoute.spec.ts.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";

const mockVerifyIdToken = jest.fn();
const mockCreateSessionCookie = jest.fn();
const mockVerifySessionCookieOnAdmin = jest.fn();
const mockCollection = jest.fn(() => {
  throw new Error("Firestore must not be touched by /api/auth/session");
});
const mockDbAccess = jest.fn();

jest.mock("@/lib/firebase/admin", () => ({
  get adminAuth() {
    return {
      verifyIdToken: (...args: unknown[]) => mockVerifyIdToken(...args),
      createSessionCookie: (...args: unknown[]) => mockCreateSessionCookie(...args),
      verifySessionCookie: (...args: unknown[]) => mockVerifySessionCookieOnAdmin(...args),
    };
  },
  get adminDb() {
    mockDbAccess();
    return { collection: mockCollection };
  },
}));

const mockLoggerWarn = jest.fn();
const mockLoggerError = jest.fn();
const mockLoggerInfo = jest.fn();
jest.mock("@/lib/logger", () => ({
  logger: {
    error: (...args: unknown[]) => mockLoggerError(...args),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    info: (...args: unknown[]) => mockLoggerInfo(...args),
    debug: jest.fn(),
  },
}));

const mockLogAuthSessionEvent = jest.fn();
jest.mock("@/lib/authTelemetry", () => ({
  logAuthSessionEvent: (...args: unknown[]) => mockLogAuthSessionEvent(...args),
}));

import { NextRequest } from "next/server";
import { POST, DELETE, GET } from "@/app/api/auth/session/route";

const ROOT = join(__dirname, "..", "..", "..", "..", "..");
const ROUTE_PATH = "app/api/auth/session/route.ts";
const COLLECTION = "opsSessionCallerCounts";
/** Inside the former window (2026-12-02T00:00Z → 2026-12-09T00:00Z). */
const IN_FORMER_WINDOW = new Date("2026-12-05T12:00:00.000Z");

function req(method: "GET" | "HEAD" | "POST" | "DELETE", init: { cookie?: string; authorization?: string; body?: unknown } = {}): NextRequest {
  const headers: Record<string, string> = {};
  if (init.cookie) headers.Cookie = init.cookie;
  if (init.authorization) headers.Authorization = init.authorization;
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  return new NextRequest("http://localhost/api/auth/session", {
    method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

function allLogText(): string {
  return JSON.stringify([mockLoggerWarn.mock.calls, mockLoggerError.mock.calls, mockLoggerInfo.mock.calls]);
}

describe("the removed counter no longer runs, even under its former activation conditions", () => {
  const savedEnv = process.env.VERCEL_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ now: IN_FORMER_WINDOW, doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
    process.env.VERCEL_ENV = "production";
  });

  afterEach(() => {
    jest.useRealTimers();
    if (savedEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = savedEnv;
  });

  const cases: Array<[string, () => Promise<Response>, number]> = [
    ["POST with a valid token", () => {
      mockVerifyIdToken.mockResolvedValue({ uid: "user-1" });
      mockCreateSessionCookie.mockResolvedValue("signed-cookie-value");
      return POST(req("POST", { body: { idToken: "valid-token" } }));
    }, 200],
    ["POST with an invalid token", () => {
      mockVerifyIdToken.mockRejectedValue(new Error("expired"));
      return POST(req("POST", { body: { idToken: "bad" }, authorization: "Bearer x" }));
    }, 401],
    ["POST with no token", () => POST(req("POST", { body: {} })), 400],
    ["DELETE with a cookie", () => DELETE(req("DELETE", { cookie: "__session=abc" })), 200],
    ["GET with a valid cookie", () => {
      mockVerifySessionCookieOnAdmin.mockResolvedValue({ uid: "user-1" });
      return GET(req("GET", { cookie: "__session=abc", authorization: "Bearer y" }));
    }, 200],
    ["GET with a revoked cookie", () => {
      mockVerifySessionCookieOnAdmin.mockRejectedValue(new Error("revoked"));
      return GET(req("GET", { cookie: "__session=abc" }));
    }, 200],
    ["GET with no credential", () => GET(req("GET")), 200],
    ["HEAD served through the GET export", () => GET(req("HEAD", { cookie: "__session=abc" })), 200],
  ];

  it.each(cases)("%s: answers normally and never reads Firestore or logs a counter line", async (_name, call, status) => {
    const res = await call();
    expect(res.status).toBe(status);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(mockDbAccess).not.toHaveBeenCalled();
    expect(mockCollection).not.toHaveBeenCalled();
    expect(allLogText()).not.toMatch(/session-caller-counter|count lost|count indeterminate/);
  });
});

describe("the route is its own pre-counter source", () => {
  const src = readFileSync(join(ROOT, ROUTE_PATH), "utf8");

  it("exports POST, DELETE and GET directly as async functions, with no wrapper", () => {
    expect(src.match(/^export async function (GET|POST|DELETE)\b/gm)).toEqual([
      "export async function POST",
      "export async function DELETE",
      "export async function GET",
    ]);
    expect(src).not.toMatch(/withSessionCallerCounter|sessionCallerCounter|handlePost|handleDelete|handleGet/);
    expect(typeof POST).toBe("function");
    expect(typeof DELETE).toBe("function");
    expect(typeof GET).toBe("function");
  });

  it("never uses Firestore, deletes data, or reads request headers directly", () => {
    const code = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(code).not.toMatch(/adminDb|\.collection\(|\.doc\(|FieldValue|recursiveDelete|\.delete\(\s*\)/);
    expect(code).not.toContain(COLLECTION);
    expect(code).not.toMatch(/request\.headers|x-forwarded-for|user-agent/i);
  });
});

describe("no stale reference remains", () => {
  function files(dir: string): string[] {
    const out: string[] = [];
    if (!existsSync(dir)) return out;
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) out.push(...files(p));
      else if (/\.(ts|tsx|js|mjs|cjs|json)$/.test(name)) out.push(p);
    }
    return out;
  }

  it("the counter module, its config and its specs are deleted", () => {
    for (const f of [
      "lib/auth/sessionCallerCounter.ts",
      "lib/auth/sessionCallerCounterConfig.ts",
      "lib/auth/__tests__/sessionCallerCounter.spec.ts",
      "lib/auth/__tests__/sessionCallerCounterLatency.spec.ts",
      "lib/auth/__tests__/sessionCallerCounterRealLogger.spec.ts",
      "lib/auth/__tests__/sessionCallerCounterWindow.spec.ts",
      "app/api/auth/session/__tests__/sessionRouteCallerCounter.spec.ts",
    ]) {
      expect(existsSync(join(ROOT, f))).toBe(false);
    }
  });

  it("no shipped or test code names the counter, its collection or its log lines (this guard excepted)", () => {
    const self = join(__dirname, "sessionCallerCounterRemoved.spec.ts");
    const all = ["app", "components", "lib", "hooks", "scripts", "middleware.ts", "next.config.js", "vercel.json", "package.json"]
      .flatMap((d) => {
        const p = join(ROOT, d);
        if (!existsSync(p)) return [];
        return statSync(p).isDirectory() ? files(p) : [p];
      })
      .filter((f) => f !== self);
    const stale = all
      .filter((f) => /sessionCallerCounter|SESSION_CALLER_COUNTER|opsSessionCallerCounts|session-caller-counter/.test(readFileSync(f, "utf8")))
      .map((f) => f.slice(ROOT.length + 1));
    expect(stale).toEqual([]);
  });

  it("firestore.rules still denies the collection to every client while earlier documents may exist", () => {
    const rules = readFileSync(join(ROOT, "firestore.rules"), "utf8");
    expect(rules).not.toContain(COLLECTION);
    expect(rules).toMatch(/match \/\{document=\*\*\} \{\s*allow read, write: if false;\s*\}/);
    expect(rules.match(/match \/\{[a-zA-Z]+=\*\*\}/g)).toEqual(["match /{document=**}"]);
  });
});
