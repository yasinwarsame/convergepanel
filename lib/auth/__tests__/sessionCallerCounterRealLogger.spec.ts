/**
 * D-Z7 Gate A — the counter's failure log through the REAL lib/logger.ts (redaction included), not a mock.
 *
 * lib/logger.ts redacts any field whose name contains "key", "secret", "token" or "password". The counter's failure
 * log therefore names its enum field `bucket`. This spec captures the sink underneath the real logger (console.warn)
 * and proves: (1) the closed-enum bucket value survives redaction intact; (2) the sanitizer still redacts a
 * deliberately injected credential-looking field on the same logger — it was not weakened or bypassed.
 */

import { NextRequest } from "next/server";

jest.mock("@/lib/auth/sessionCallerCounterConfig", () => ({
  ...jest.requireActual("@/lib/auth/sessionCallerCounterConfig"),
  SESSION_CALLER_COUNTER_WINDOW: { startUtc: "2026-12-01T00:00:00.000Z", endUtc: "2026-12-08T00:00:00.000Z" },
}));

let mockMode: "reject" | "hang" | "unavailable" = "reject";
jest.mock("@/lib/firebase/admin", () => ({
  get adminDb() {
    if (mockMode === "unavailable") return undefined;
    return {
      collection: () => ({
        doc: () => ({
          set: () => (mockMode === "reject" ? Promise.reject(new Error("rejected")) : new Promise(() => undefined)),
        }),
      }),
    };
  },
}));
jest.mock("firebase-admin/firestore", () => ({ FieldValue: { increment: (n: number) => ({ __increment: n }) } }));

// NOTE: @/lib/logger is deliberately NOT mocked.
import { logger, redact } from "@/lib/logger";
import { withSessionCallerCounter } from "@/lib/auth/sessionCallerCounter";

const ORIGINAL_VERCEL_ENV = process.env.VERCEL_ENV;
let warnSpy: jest.SpyInstance;
let dateSpy: jest.SpyInstance;

beforeEach(() => {
  process.env.VERCEL_ENV = "production";
  dateSpy = jest.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-02T12:00:00.000Z"));
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warnSpy.mockRestore();
  dateSpy.mockRestore();
});
afterAll(() => {
  if (ORIGINAL_VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = ORIGINAL_VERCEL_ENV;
});

const ok = async () => new Response("{}", { status: 200 });
const req = (headers: Record<string, string> = {}) => new NextRequest("http://localhost/api/auth/session", { headers });

/** The sink call is console.warn(`[ts] WARN: <message>`, <redacted payload>). */
function sinkCalls(): Array<{ message: string; payload: unknown }> {
  return warnSpy.mock.calls.map(([line, payload]) => ({ message: String(line).replace(/^\[[^\]]+\] WARN: /, ""), payload }));
}

describe("counter failure log through the real logger", () => {
  it.each([
    ["reject", "[session-caller-counter] count lost", { reason: "error", bucket: "GET__other_auth_and_cookie__2xx" }],
    ["unavailable", "[session-caller-counter] count lost", { reason: "unavailable", bucket: "GET__other_auth_and_cookie__2xx" }],
    ["hang", "[session-caller-counter] count indeterminate", { reason: "timeout", bucket: "GET__other_auth_and_cookie__2xx" }],
  ] as const)("%s: the enum bucket survives redaction exactly", async (mode, message, payload) => {
    mockMode = mode;
    await withSessionCallerCounter("GET", ok)(req({ Cookie: "__session=COOKIE_MARKER", Authorization: "Basic CRED_MARKER" }));
    const calls = sinkCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].message).toBe(message);
    expect(calls[0].payload).toStrictEqual(payload);
    expect(JSON.stringify(warnSpy.mock.calls)).not.toMatch(/REDACTED|MARKER/);
  });

  it("the sanitizer is intact: injected credential-looking fields on the same logger are still redacted, bucket is not", () => {
    logger.warn("[probe]", { reason: "error", bucket: "GET__neither__2xx", key: "GET__neither__2xx", sessionToken: "T", apiKey: "K", clientSecret: "S", password: "P" });
    expect(warnSpy.mock.calls[0][1]).toStrictEqual({
      reason: "error",
      bucket: "GET__neither__2xx",
      key: "[REDACTED]",
      sessionToken: "[REDACTED]",
      apiKey: "[REDACTED]",
      clientSecret: "[REDACTED]",
      password: "[REDACTED]",
    });
    // Pin why the field cannot be called `key`: the real redact() rewrites it.
    expect(redact({ key: "GET__neither__2xx" })).toStrictEqual({ key: "[REDACTED]" });
    expect(redact({ bucket: "GET__neither__2xx", reason: "timeout" })).toStrictEqual({ bucket: "GET__neither__2xx", reason: "timeout" });
  });
});
