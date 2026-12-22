/**
 * G-15 O-1/O-2, dashboard side: the "Provider keys present" tile on /admin.
 *
 * The tile used to count `Object.values(status ?? {})`, so a failed request, an empty 200 or a malformed 200 all
 * rendered "0/0", and a provider missing from the response silently shrank the denominator. Now:
 * - present/total, where total is the fixed provider inventory (5), never the size of whatever came back;
 * - providers without a usable entry are reported as "with status unavailable", not as absent;
 * - any failure or empty/incomplete 200 shows "Status unavailable" instead of a number.
 */

import React from "react";
import TestRenderer, { act, type ReactTestInstance } from "react-test-renderer";
import { CONNECTOR_MAP } from "@/lib/connectors";

const capability = { canAccess: true, isSystemAdmin: true, gateReady: true, authReady: true, user: { uid: "u-sys" } as unknown };
const authState = { user: { uid: "u-sys", email: "sys@test-invented.example" }, loading: false, authReady: true, isAdmin: true, adminResolved: true };

jest.mock("@/components/AuthProvider", () => ({ useAuth: () => authState }));
jest.mock("@/hooks/useAdminPortalAccess", () => ({ useAdminPortalAccess: () => capability }));
jest.mock("@/components/admin/AdminRunsTab", () => ({ __esModule: true, default: () => null }));
jest.mock("next/link", () => ({ __esModule: true, default: ({ children }: { children?: unknown }) => children ?? null }));

type FakeRes = { ok: boolean; status: number; json: () => Promise<unknown> };
let keysResponse: () => Promise<FakeRes>;
const authedFetch = jest.fn(async (url: unknown): Promise<FakeRes> => {
  if (url === "/api/admin/keys") return keysResponse();
  return { ok: true, status: 200, json: async () => ({ users: [] }) };
});
jest.mock("@/lib/client/authedFetch", () => ({ authedFetch: (...a: unknown[]) => authedFetch(a[0]) }));

import AdminDashboard from "@/app/admin/page";

const IDS = Object.keys(CONNECTOR_MAP);
const N = IDS.length;
const ok = (body: unknown) => async (): Promise<FakeRes> => ({ ok: true, status: 200, json: async () => body });
const all = (configured: (id: string) => unknown) => Object.fromEntries(IDS.map((id) => [id, { configured: configured(id) }]));

function instanceText(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.children.map(instanceText).join("");
}

/** The tile's text, joined (from its heading to the end of its card). */
async function tile(): Promise<string> {
  let r: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(<AdminDashboard />);
  });
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((res) => setImmediate(res));
    });
  }
  const card = r!.root.findAll((n) => n.type === "div" && n.children.some((c) => typeof c !== "string" && c.type === "h3" && c.children.includes("Provider keys present")));
  expect(card).toHaveLength(1);
  const out = instanceText(card[0]).trim();
  r!.unmount();
  return out;
}

let logSpy: jest.SpyInstance;
let errSpy: jest.SpyInstance;
beforeEach(() => {
  authedFetch.mockClear();
  keysResponse = ok({ status: all(() => true), source: "deployment_environment", verified: false });
  logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  errSpy.mockRestore();
});

describe("dashboard provider-key tile", () => {
  it("normal response: present/total, no unavailable text (unchanged)", async () => {
    keysResponse = ok({ status: all((id) => id !== "claude") });
    const t = await tile();
    expect(t).toBe(`Provider keys present${N - 1}/${N}`);
  });

  it("a provider MISSING from the response keeps the denominator and is reported as unavailable, not absent", async () => {
    const status = all(() => true);
    delete status.gemini;
    keysResponse = ok({ status });
    const t = await tile();
    expect(t).toBe(`Provider keys present${N - 1}/${N}1 with status unavailable`);
  });

  it("negative control: an explicit configured:false is counted as not present, with no unavailable text", async () => {
    keysResponse = ok({ status: all((id) => id !== "gemini") });
    const t = await tile();
    expect(t).not.toMatch(/unavailable/i);
    expect(t).toBe(`Provider keys present${N - 1}/${N}`);
  });

  it.each([
    ["empty status", ok({ status: {} })],
    ["empty body", ok({})],
    ["malformed status", ok({ status: "ok" })],
    ["every entry malformed", ok({ status: all(() => "yes") })],
    ["json() rejects", async (): Promise<FakeRes> => ({ ok: true, status: 200, json: async () => Promise.reject(new SyntaxError("bad json")) })],
    ["HTTP 503", async (): Promise<FakeRes> => ({ ok: false, status: 503, json: async () => ({ error: "x" }) })],
    ["HTTP 401", async (): Promise<FakeRes> => ({ ok: false, status: 401, json: async () => ({ error: "x" }) })],
  ])("%s: 'Status unavailable', never a 0/N or 0/0 count", async (_n, res) => {
    keysResponse = res as () => Promise<FakeRes>;
    const t = await tile();
    expect(t).toBe("Provider keys presentStatus unavailable");
    expect(t).not.toMatch(/\d+\/\d+/);
  });
});
