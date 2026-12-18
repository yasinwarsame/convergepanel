/**
 * PR #342 (owner directive 2026-12-01, MAJOR-1): the Privacy Policy says the DeepSeek backup is used "only if that
 * backup is configured; it is not configured in our service today". This drives the REAL Deep Research panel runner
 * (lib/panel.ts runPanel) with fake connectors and pins the behaviour the sentence depends on:
 *   - with DEEPSEEK_API_KEY absent, a failing selected provider is NEVER retried on DeepSeek (no call, no content);
 *   - control: with a key present, the same failure DOES reach DeepSeek, proving the first case is not vacuous.
 * No real provider call is made. Production configuration itself (no DEEPSEEK_API_KEY) is recorded as deployment
 * evidence on the PR, not asserted here.
 */
const env: Record<string, unknown> = { GROK_MODEL: "grok-test", PERPLEXITY_API_KEY: "", DEEPSEEK_API_KEY: undefined };
jest.mock("@/lib/env", () => new Proxy({}, { get: (_t, k: string) => env[k] }));
const connectorMap: Record<string, jest.Mock> = {};
jest.mock("@/lib/connectors", () => ({ CONNECTOR_MAP: connectorMap }));
const mockCallDeepSeek = jest.fn();
jest.mock("@/lib/connectors/deepseek", () => ({ DEEPSEEK_MODEL: "deepseek-chat", callDeepSeek: (...a: unknown[]) => mockCallDeepSeek(...a) }));
jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("server-only", () => ({}));

import { runPanel } from "@/lib/panel";
import type { ModelId, ModelResult } from "@/lib/types";

const QUESTION = "PRIVACY-CANARY question text that must not reach DeepSeek";
const ANSWER = "A real provider answer that is long enough not to be flagged as suspiciously short by the panel runner.";

function serverError(modelId: ModelId): ModelResult {
  return { modelId, status: "error", rawText: null, errorMessage: "503 Service Unavailable", latencyMs: 5 };
}

beforeEach(() => {
  for (const k of Object.keys(connectorMap)) delete connectorMap[k];
  mockCallDeepSeek.mockReset();
  mockCallDeepSeek.mockResolvedValue({ modelId: "chatgpt", status: "ok", rawText: ANSWER, latencyMs: 5 });
  env.DEEPSEEK_API_KEY = undefined;
  env.PANEL_DEEPSEEK_FALLBACK_FOR = undefined;
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("DeepSeek backup is inactive without its configuration", () => {
  it("no DEEPSEEK_API_KEY: a transient failure of a selected provider never calls DeepSeek", async () => {
    connectorMap.chatgpt = jest.fn(async () => serverError("chatgpt"));
    connectorMap.claude = jest.fn(async () => ({ modelId: "claude", status: "ok", rawText: ANSWER, latencyMs: 5 }) as ModelResult);
    const rows = await runPanel(QUESTION, ["chatgpt", "claude"] as ModelId[], { chatgpt: "k", claude: "k" } as never, null);
    expect(mockCallDeepSeek).not.toHaveBeenCalled();
    expect(rows.find((r) => r.modelId === "chatgpt")?.status).not.toBe("ok");
  });

  it("empty-string DEEPSEEK_API_KEY is treated as absent", async () => {
    env.DEEPSEEK_API_KEY = "";
    connectorMap.chatgpt = jest.fn(async () => serverError("chatgpt"));
    await runPanel(QUESTION, ["chatgpt"] as ModelId[], { chatgpt: "k" } as never, null);
    expect(mockCallDeepSeek).not.toHaveBeenCalled();
  });

  it("control: with a key present, the same failure does reach DeepSeek with the question (so the first test is not vacuous)", async () => {
    env.DEEPSEEK_API_KEY = "test-key-not-real";
    connectorMap.chatgpt = jest.fn(async () => serverError("chatgpt"));
    await runPanel(QUESTION, ["chatgpt"] as ModelId[], { chatgpt: "k" } as never, null);
    expect(mockCallDeepSeek).toHaveBeenCalledTimes(1);
    expect(mockCallDeepSeek.mock.calls[0][0]).toBe(QUESTION);
  });
});
