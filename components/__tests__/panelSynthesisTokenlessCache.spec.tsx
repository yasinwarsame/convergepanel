/**
 * P-1 — the synthesis cache lookup never goes out on the session cookie alone.
 * Without a token the server cannot see that the cookie is another account's.
 */
jest.mock("next/link", () => ({ __esModule: true, default: () => null }));
jest.mock("react-markdown", () => ({ __esModule: true, default: () => null }));
jest.mock("remark-gfm", () => ({ __esModule: true, default: () => null }));
// The generation step needs a token as well and refuses without one; no real back-off timers here.
jest.mock("@/lib/client/authedFetch", () => ({ prepareAuthedHeaders: jest.fn(async () => Promise.reject(new Error("synthetic"))) }));
let mockToken: () => Promise<string>;
const mockUser = { uid: "u", getIdToken: () => mockToken() };
jest.mock("@/components/AuthProvider", () => ({ useAuth: () => ({ user: mockUser, authReady: true }) }));

import { createElement } from "react";
import TestRenderer, { act } from "react-test-renderer";
import PanelSynthesisView from "@/components/PanelSynthesisView";

const row = (modelId: string) => ({ modelId, status: "ok", rawText: "A long enough answer.", rawTextFull: "A long enough answer.", latencyMs: 1 });
const savedFetch = global.fetch;
// The component leaves its 8 s "taking longer" hint timer running when preparation fails.
const timers: ReturnType<typeof setTimeout>[] = [];
const realSetTimeout = global.setTimeout;
const fetchMock = jest.fn(async (_url: string, _init?: RequestInit) => ({ ok: false, status: 404, statusText: "x", headers: new Headers(), json: async () => ({}), text: async () => "" }));
beforeEach(() => {
  fetchMock.mockClear();
  (global as any).fetch = fetchMock;
  jest.spyOn(global, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
    const t = realSetTimeout(fn, ms);
    timers.push(t);
    return t;
  }) as typeof setTimeout);
  for (const m of ["log", "warn", "error"] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});
afterEach(() => {
  timers.splice(0).forEach(clearTimeout);
  jest.restoreAllMocks();
  global.fetch = savedFetch;
});

async function generate() {
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(createElement(PanelSynthesisView, { results: [row("chatgpt"), row("claude")] as never, question: "Q?", runId: "run-1" }));
  });
  const button = r.root.findAll((n) => n.type === "button" && /synthesis/i.test(JSON.stringify(n.children.filter((c) => typeof c === "string"))))[0];
  if (button) await act(async () => void button.props.onClick());
  await act(async () => void (await new Promise((res) => setTimeout(res, 50))));
  await act(async () => r.unmount());
  return fetchMock.mock.calls.filter(([url]) => url.includes("mode=cache"));
}

it("control: with a token the lookup is sent with it", async () => {
  mockToken = async () => "tok";
  const calls = await generate();
  expect(calls).toHaveLength(1);
  expect(new Headers(calls[0][1]?.headers).get("authorization")).toBe("Bearer tok");
});

it("without a token no lookup and no generation is sent", async () => {
  mockToken = async () => {
    throw new Error("synthetic");
  };
  expect(await generate()).toHaveLength(0);
  expect(fetchMock).not.toHaveBeenCalled();
});
