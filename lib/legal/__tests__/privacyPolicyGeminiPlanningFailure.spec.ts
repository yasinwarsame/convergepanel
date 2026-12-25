/**
 * PR #342 round 6 (R5-F4): behavioural proof of the Privacy Policy sentence "Only if this planning step itself fails
 * unexpectedly does the run continue as a standard run". Drives the REAL POST /api/run-panel handler with
 * planAdaptiveRun forced to throw; the route must fall back to the legacy (standard) run: runPanel is called with the
 * legacy prompt, no Gemini classification call is made, no adaptive envelope is returned, and no other connector is used.
 */
jest.mock("@/lib/adaptiveSchema/orchestrate", () => {
  const actual = jest.requireActual("@/lib/adaptiveSchema/orchestrate");
  return { ...actual, planAdaptiveRun: jest.fn().mockRejectedValue(new Error("planning exploded")) };
});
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

beforeEach(() => {
  jest.clearAllMocks();
});

describe("planning exception falls back to the standard run (Privacy Policy section 6)", () => {
  it("runs the legacy panel once, with no classification call, no adaptive envelope and no other connector", async () => {
    const res = await POST(buildRequest("How do vaccines train the immune system?"));
    const body = await res.json();
    expect(mockedRunPanel).toHaveBeenCalledTimes(1);
    expect(mockedCreateRun).toHaveBeenCalledTimes(1);
    expect(mockedCallGemini).not.toHaveBeenCalled();
    expect(body.adaptive).toBeUndefined();
    expect(typeof body.runId).toBe("string");
    expect(mockedConnector).not.toHaveBeenCalled();
    const { planAdaptiveRun } = jest.requireMock("@/lib/adaptiveSchema/orchestrate") as { planAdaptiveRun: jest.Mock };
    expect(planAdaptiveRun).toHaveBeenCalledTimes(1);
  });
});
