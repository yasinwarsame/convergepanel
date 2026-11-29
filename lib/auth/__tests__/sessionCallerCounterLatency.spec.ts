/**
 * D-Z7 Gate A — local measurement of the latency the counter ADDS to a response, under a mock store whose write
 * latency is 0 / 100 / 300 ms with ±20% deterministic jitter. Bounds asserted:
 *   - 0 ms store:   p99 added < 50 ms;
 *   - 100 ms store: p99 added within the jittered latency (+ scheduling slack), well under the budget;
 *   - 300 ms store: every write exceeds the 250 ms budget, so added latency is capped at ~250 ms (never 300+).
 * Set CP_COUNTER_LATENCY_REPORT=1 to print the p50/p99 table. Local timings only; not a Production measurement.
 */

import { NextRequest } from "next/server";

jest.mock("@/lib/auth/sessionCallerCounterConfig", () => ({
  ...jest.requireActual("@/lib/auth/sessionCallerCounterConfig"),
  SESSION_CALLER_COUNTER_WINDOW: { startUtc: "2026-12-01T00:00:00.000Z", endUtc: "2026-12-08T00:00:00.000Z" },
}));

let mockLatencyMs = 0;
let seed = 12345;
function jitter(): number {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return 0.8 + 0.4 * (seed / 2147483648);
}
jest.mock("@/lib/firebase/admin", () => ({
  get adminDb() {
    return {
      collection: () => ({
        doc: () => ({
          set: () => new Promise((r) => setTimeout(r, Math.round(mockLatencyMs * jitter()))),
        }),
      }),
    };
  },
}));
jest.mock("firebase-admin/firestore", () => ({ FieldValue: { increment: (n: number) => ({ __increment: n }) } }));
jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

import { withSessionCallerCounter } from "@/lib/auth/sessionCallerCounter";

const ORIGINAL_VERCEL_ENV = process.env.VERCEL_ENV;
let dateSpy: jest.SpyInstance;
beforeAll(() => {
  process.env.VERCEL_ENV = "production";
  dateSpy = jest.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-02T12:00:00.000Z"));
});
afterAll(() => {
  dateSpy.mockRestore();
  if (ORIGINAL_VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = ORIGINAL_VERCEL_ENV;
});

const response = new Response("{}", { status: 200 });
const handler = async () => response;
const wrapped = withSessionCallerCounter("GET", handler);
const req = () => new NextRequest("http://localhost/api/auth/session", { headers: { Cookie: "__session=x" } });

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function measure(latency: number, n: number): Promise<{ p50: number; p99: number; max: number }> {
  mockLatencyMs = latency;
  const added: number[] = [];
  for (let i = 0; i < n; i++) {
    const r0 = req();
    const b0 = performance.now();
    await handler();
    const base = performance.now() - b0;
    const t0 = performance.now();
    expect(await wrapped(r0)).toBe(response);
    added.push(performance.now() - t0 - base);
  }
  added.sort((a, b) => a - b);
  return { p50: pct(added, 50), p99: pct(added, 99), max: added[added.length - 1] };
}

const report: string[] = [];
afterAll(() => {
  if (process.env.CP_COUNTER_LATENCY_REPORT === "1") process.stdout.write(`\nadded latency (ms)\n${report.join("\n")}\n`);
});

describe("added response latency under store latency (local, mock store)", () => {
  it("0 ms store: negligible", async () => {
    const m = await measure(0, 60);
    report.push(`store 0 ms   (n=60): p50 ${m.p50.toFixed(1)}  p99 ${m.p99.toFixed(1)}  max ${m.max.toFixed(1)}`);
    expect(m.p99).toBeLessThan(50);
  });

  it("100 ms store: about the write latency, under the budget", async () => {
    const m = await measure(100, 40);
    report.push(`store 100 ms (n=40): p50 ${m.p50.toFixed(1)}  p99 ${m.p99.toFixed(1)}  max ${m.max.toFixed(1)}`);
    expect(m.p50).toBeGreaterThanOrEqual(75);
    expect(m.p99).toBeLessThan(200);
  });

  it("300 ms store: capped at the 250 ms budget", async () => {
    const m = await measure(300, 20);
    report.push(`store 300 ms (n=20): p50 ${m.p50.toFixed(1)}  p99 ${m.p99.toFixed(1)}  max ${m.max.toFixed(1)}`);
    expect(m.p50).toBeGreaterThanOrEqual(240);
    expect(m.max).toBeLessThan(320);
  }, 20_000);
});
