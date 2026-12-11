/**
 * PR #342 round 5 (R4-F3): behavioural proof of the Privacy Policy's Deep Research classification sentences, driving the
 * REAL POST /api/run-panel handler with the Gemini connector and the panel runner as doubles (harness adapted from
 * app/api/run-panel/__tests__/routingGuard.spec.ts). Branches:
 *   A. classification succeeds into an active structured format  -> the run proceeds (runPanel called);
 *   B. classification succeeds into a non-active route (handoff / disabled) -> early return: no run, no other provider,
 *      no runId (so no combined report can be requested), and no standard-run fallback;
 *   C. Gemini fails to classify -> the general ("generic") structured format is used and the run proceeds the same way.
 * In every branch Gemini receives the question only, never the user's context.
 */
jest.mock("@/lib/env", () => ({
  OPENAI_API_KEY: "test",
  ANTHROPIC_API_KEY: "test",
  XAI_API_KEY: "test",
  PERPLEXITY_API_KEY: "test",
  GEMINI_API_KEY: "test",
  ADAPTIVE_SCHEMAS_ENABLED: true,
}));

jest.mock("@/lib/firebase/auth-helpers", () => ({
  verifySessionCookie: jest.fn().mockResolvedValue({ uid: "test-uid" }),
}));
jest.mock("@/lib/firebase/auth", () => ({
  verifyIdToken: jest.fn(),
}));
jest.mock("@/lib/security/rateLimit", () => ({
  checkRateLimit: jest.fn().mockResolvedValue({ allowed: true, remaining: 29, resetAt: new Date() }),
}));
jest.mock("@/lib/security/requestValidation", () => ({
  validateRunPanelRequest: jest.fn().mockReturnValue({ valid: true }),
  validateRequestBodySize: jest.fn().mockReturnValue({ valid: true }),
  MAX_REQUEST_BODY_SIZE: 1_000_000,
}));
jest.mock("@/lib/stripe/subscriptionValidation", () => ({
  validateUserSubscription: jest.fn().mockResolvedValue(undefined),
}));

const mockedCheckAndIncrementUsage = jest.fn().mockResolvedValue({
  allowed: true,
  runsThisMonth: 1,
  maxRunsPerMonth: 100,
  maxModelsPerRun: 5,
  plan: "full",
});
jest.mock("@/lib/stripe/usageCheck", () => ({
  checkAndIncrementUsageForRun: (...args: any[]) => mockedCheckAndIncrementUsage(...args),
}));

const mockedCreateRun = jest.fn().mockResolvedValue(undefined);
const mockedCompleteRun = jest.fn().mockResolvedValue({ totalTokens: 0, tokensByProvider: {} });
const mockedMarkRunError = jest.fn().mockResolvedValue(undefined);
jest.mock("@/lib/firestore/runs", () => ({
  createRun: (...args: any[]) => mockedCreateRun(...args),
  completeRun: (...args: any[]) => mockedCompleteRun(...args),
  markRunError: (...args: any[]) => mockedMarkRunError(...args),
}));
jest.mock("@/lib/firestore/userTokens", () => ({
  incrementUserTokenUsage: jest.fn().mockResolvedValue(undefined),
}));

// rawText must be valid JSON matching factual_lookup's schema — otherwise
// finalizeAdaptiveRun's validator fails and its one-shot retry path calls
// the REAL (unmocked) CONNECTOR_MAP directly, reaching out to actual
// OpenAI/Anthropic endpoints with a fake key. Valid output here keeps this
// test hermetic.
const FACTUAL_LOOKUP_JSON = JSON.stringify({ answer: "Nairobi", source: "general knowledge", caveat: "none" });
const mockedRunPanel = jest.fn().mockResolvedValue([
  { modelId: "chatgpt", status: "ok", rawText: FACTUAL_LOOKUP_JSON, latencyMs: 5, tokenUsage: { totalTokens: 10, promptTokens: 5, completionTokens: 5 } },
  { modelId: "claude", status: "ok", rawText: FACTUAL_LOOKUP_JSON, latencyMs: 5, tokenUsage: { totalTokens: 10, promptTokens: 5, completionTokens: 5 } },
]);
jest.mock("@/lib/panel", () => ({
  runPanel: (...args: any[]) => mockedRunPanel(...args),
}));

jest.mock("@/lib/posthog-server", () => ({
  getPostHogClient: jest.fn().mockImplementation(() => {
    throw new Error("PostHog not configured in test");
  }),
}));

// Hermetic: any retry path that reaches the real connector map hits this double instead of a provider.
const mockedConnector = jest.fn().mockResolvedValue({ modelId: "x", status: "error", rawText: null, errorMessage: "test double", latencyMs: 0 });
jest.mock("@/lib/connectors", () => ({
  CONNECTOR_MAP: new Proxy({}, { get: () => (...a: unknown[]) => mockedConnector(...a) }),
}));

jest.mock("@/lib/connectors/gemini", () => ({
  callGemini: jest.fn(),
}));

import { callGemini } from "@/lib/connectors/gemini";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/run-panel/route";

const mockedCallGemini = callGemini as jest.MockedFunction<typeof callGemini>;

function classificationJson(queryType: string) {
  return JSON.stringify({
    queryType,
    domain: "test",
    answerShape: "generic_sections",
    quantExpected: false,
    timeSensitivity: "low",
    userIntent: "get_answer",
    confidence: 0.9,
    riskLevel: "professional",
    evidenceRequirement: "medium",
    freshness: "timeless",
    inputType: "text",
    verificationMethod: "cross_model_consistency",
    requestedCount: null,
    requiresClarification: false,
    clarificationQuestion: null,
    rationale: "test fixture",
  });
}

function buildRequest(question: string, context?: string): NextRequest {
  return new NextRequest("http://localhost/api/run-panel", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // The app sends context inside the question text after a "Context:" line (lib/questionContext.ts).
    body: JSON.stringify({ question: context ? `${question}\nContext: ${context}` : question, selectedModels: ["chatgpt", "claude"] }),
  });
}

const CONTEXT = "PRIVATE-CONTEXT-CANARY should never reach the classifier";

beforeEach(() => {
  jest.clearAllMocks();
});

describe("Deep Research classification branches (Privacy Policy section 6)", () => {
  it("B: a successful classification with no applicable format stops the run (handoff): no runPanel, no runId, no fallback", async () => {
    mockedCallGemini.mockResolvedValueOnce({ modelId: "gemini", status: "ok", rawText: classificationJson("claim_verification"), latencyMs: 5 });
    const body = await (await POST(buildRequest("The unemployment rate is 4.2%. Is this true?", CONTEXT))).json();
    expect(mockedRunPanel).not.toHaveBeenCalled();
    expect(mockedCreateRun).not.toHaveBeenCalled();
    expect(body.runId).toBeNull();
    expect(body.adaptive.modelsInvoked).toBe(0);
    expect(mockedCallGemini).toHaveBeenCalledTimes(1);
    expect(mockedConnector).not.toHaveBeenCalled();
  });

  it("B: a disabled format also stops the run: no runPanel and no standard-run fallback", async () => {
    mockedCallGemini.mockResolvedValueOnce({ modelId: "gemini", status: "ok", rawText: classificationJson("document_qa"), latencyMs: 5 });
    const body = await (await POST(buildRequest("What does this contract say about termination?", CONTEXT))).json();
    expect(mockedRunPanel).not.toHaveBeenCalled();
    expect(body.runId ?? null).toBeNull();
    expect(body.adaptive.modelsInvoked).toBe(0);
    expect(mockedConnector).not.toHaveBeenCalled();
  });

  it("A: a successful classification into an active format proceeds to the run", async () => {
    mockedCallGemini.mockResolvedValueOnce({ modelId: "gemini", status: "ok", rawText: classificationJson("factual_lookup"), latencyMs: 5 });
    await POST(buildRequest("What is the capital of Kenya?", CONTEXT));
    expect(mockedRunPanel).toHaveBeenCalledTimes(1);
  });

  it("C: when Gemini cannot classify, the general structured format is used and the run proceeds", async () => {
    mockedCallGemini.mockResolvedValueOnce({ modelId: "gemini", status: "error", rawText: null, errorMessage: "503", latencyMs: 5 } as any);
    const GENERIC_JSON = JSON.stringify({ summary: "Tides follow the Moon.", keyClaims: [], uncertainties: [], followUps: [] });
    mockedRunPanel.mockResolvedValueOnce([
      { modelId: "chatgpt", status: "ok", rawText: GENERIC_JSON, latencyMs: 5, tokenUsage: { totalTokens: 10, promptTokens: 5, completionTokens: 5 } },
      { modelId: "claude", status: "ok", rawText: GENERIC_JSON, latencyMs: 5, tokenUsage: { totalTokens: 10, promptTokens: 5, completionTokens: 5 } },
    ]);
    const body = await (await POST(buildRequest("Explain how tides work", CONTEXT))).json();
    expect(mockedRunPanel).toHaveBeenCalledTimes(1);
    expect(mockedCreateRun).toHaveBeenCalledTimes(1);
    expect(body.adaptive.schemaId).toBe("generic");
    expect(body.adaptive.classification.fallbackReason).toBe("connector_error");
    expect(mockedConnector).not.toHaveBeenCalled();
  });

  it("the classifier receives the question only: the user's context never reaches the classification call", async () => {
    mockedCallGemini.mockResolvedValueOnce({ modelId: "gemini", status: "ok", rawText: classificationJson("claim_verification"), latencyMs: 5 });
    await POST(buildRequest("Unique question text 7731", CONTEXT));
    const firstCall = JSON.stringify(mockedCallGemini.mock.calls[0]);
    expect(firstCall).toContain("Unique question text 7731");
    expect(firstCall).not.toContain("PRIVATE-CONTEXT-CANARY");
  });
});
