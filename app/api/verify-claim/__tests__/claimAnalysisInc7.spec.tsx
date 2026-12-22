/**
 * Quality INC-7 — the claim-verification pipeline end to end, on both write paths (Personal and Team).
 *
 * Doubled: the model panel's results, Workspace authorization decisions, governance evaluation (captured) and Firestore
 * (in memory). Real: the routes, evidence building, verdict, scoring, digest, audit bundle, persistence writers, the
 * stored-record mapper, the Team list summary, the result view, the clipboard text and the memo export.
 */
jest.mock("server-only", () => ({}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, className }: Record<string, unknown>) => require("react").createElement("a", { href, className }, children as never),
}));
jest.mock("@/lib/env", () => ({
  OPENAI_API_KEY: "test",
  ANTHROPIC_API_KEY: "test",
  XAI_API_KEY: "test",
  PERPLEXITY_API_KEY: "test",
  GEMINI_API_KEY: "test",
  TEAM_WORKSPACES_ENABLED: true,
  TEAM_WORKSPACES_CANARY_UIDS: undefined,
  TEAM_WORKSPACES_CANARY_WORKSPACE_IDS: undefined,
}));
jest.mock("@/lib/auth/resolveRequestIdentity", () => ({ resolveRequestIdentity: jest.fn().mockResolvedValue({ status: "authenticated", uid: "member-1" }) }));
jest.mock("@/lib/auth/identityResolutionTelemetry", () => ({ logIdentityResolutionFailure: jest.fn() }));
jest.mock("@/lib/security/rateLimit", () => ({ checkRateLimit: jest.fn().mockResolvedValue({ allowed: true, remaining: 29, resetAt: new Date() }) }));
jest.mock("@/lib/workspaces/teamWorkspacesRollout", () => ({ resolveTeamWorkspacesMode: () => ({ enabled: true, source: "global" }) }));
jest.mock("@/lib/firestore/teamClaimVerifications", () => ({
  ...jest.requireActual("@/lib/firestore/teamClaimVerifications"),
  authorizeTeamClaimVerificationAdmission: jest.fn().mockResolvedValue({ status: "authorized", workspaceId: "ws-team-1", projectId: null }),
}));
jest.mock("@/lib/workspaces/authorizeTeamWorkspaceMutationInTransaction", () => ({
  authorizeTeamWorkspaceMutationInTransaction: jest.fn().mockResolvedValue({ ok: true, membership: { role: "owner" } }),
}));
jest.mock("@/lib/stripe/subscriptionValidation", () => ({ validateUserSubscription: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/stripe/usageCheck", () => ({
  checkAndIncrementUsageForRun: jest.fn().mockResolvedValue({ allowed: true, runsThisMonth: 1, maxRunsPerMonth: 100, maxModelsPerRun: 5, plan: "full" }),
}));
jest.mock("@/lib/firestore/userTokens", () => ({ incrementUserTokenUsage: jest.fn().mockResolvedValue({}) }));
const mockEvaluateAndStore = jest.fn();
jest.mock("@/lib/governance/evaluateAndStore", () => ({ evaluateAndStoreGovernance: (...a: unknown[]) => mockEvaluateAndStore(...a) }));
jest.mock("@/lib/governance/teamGovernancePipeline", () => ({ applyTeamGovernancePipeline: jest.fn().mockResolvedValue({}), mergeGovernanceIntoBody: (b: unknown) => b }));
jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockPanel = jest.fn();
jest.mock("@/lib/verification/runClaimVerificationPanel", () => ({ runClaimVerificationPanel: (...a: unknown[]) => mockPanel(...a) }));

let store: ReturnType<typeof import("@/app/api/verify-claim/__tests__/claimWritePathHarness").createStore>;
jest.mock("@/lib/firebase/admin", () => ({
  get adminDb() {
    return store.adminDb;
  },
}));

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { POST as POST_PERSONAL } from "@/app/api/verify-claim/route";
import { POST as POST_TEAM } from "@/app/api/workspaces/[workspaceId]/verifications/route";
import ClaimVerificationResultView, { buildClaimVerdictClipboardText, ClaimVerificationAuditTrailDetails, claimMemoInput } from "@/components/verification/ClaimVerificationResultView";
import { mapStoredVerificationToClientPayload } from "@/lib/user/mapStoredVerificationToClientPayload";
import { toTeamClaimVerificationSummary } from "@/lib/workspaces/teamClaimVerificationSummary";
import { generateVerificationMemo } from "@/lib/verification/generateMemo";
import { CURRENT_CLAIM_ANALYSIS_VERSION } from "@/lib/verification/claimAnalysisVersion";
import type { ClaimVerificationFirestoreDoc } from "@/lib/firestore/verifications";
import { createStore, verdictJson } from "@/app/api/verify-claim/__tests__/claimWritePathHarness";

const CLAIM = "The Halden bridge opened to traffic in 1931.";
const SLOTS: Array<[string, string]> = [["chatgpt", "openai"], ["claude", "anthropic"], ["gemini", "google"], ["grok", "xai"], ["perplexity", "perplexity"]];
const X = "The Halden bridge opened to traffic in 1931";
const NOT_X = "The Halden bridge opened to traffic in 1931: wrong, records show 1934";

type Answer = { verdict: string; correctParts?: string[]; incorrectParts?: string[] };
const answered = (answers: Answer[]) =>
  answers.map((a, i) => ({
    modelId: SLOTS[i][0],
    provider: SLOTS[i][1],
    status: "ok",
    rawText: verdictJson(a.verdict, { correctParts: a.correctParts ?? [], incorrectParts: a.incorrectParts ?? [] }),
    latencyMs: 1,
    tokenUsage: { totalTokens: 1, promptTokens: 1, completionTokens: 0 },
  }));

const request = (url: string, body: unknown) => new NextRequest(`http://localhost${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const models = SLOTS.map(([id]) => id);
const PATHS = {
  personal: () => POST_PERSONAL(request("/api/verify-claim", { claim: CLAIM, models })),
  team: () => POST_TEAM(request("/api/workspaces/ws-team-1/verifications", { claim: CLAIM, models }), { params: { workspaceId: "ws-team-1" } } as never),
};

async function verify(path: keyof typeof PATHS, answers: Answer[]) {
  mockPanel.mockResolvedValue(answered(answers));
  const res = await PATHS[path]();
  expect(res.status).toBe(200);
  const body = await res.json();
  const written = store.writes.filter((w) => w.collection === "verifications");
  expect(written).toHaveLength(1);
  return { body, id: written[0].id, doc: written[0].doc as unknown as ClaimVerificationFirestoreDoc };
}

const text = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el).replace(/<[^>]*>/g, "|");

/** The confidence label each surface states for a payload / stored document. */
function labels(payload: ReturnType<typeof mapStoredVerificationToClientPayload>, doc: ClaimVerificationFirestoreDoc) {
  const pick = (s: string, re: RegExp) => re.exec(s)?.[1];
  return {
    web: pick(text(createElement(ClaimVerificationResultView, { data: payload })), /(High|Medium|Low)\|+Confidence/),
    clipboard: pick(buildClaimVerdictClipboardText(payload), /\((High|Medium|Low) confidence/),
    memoExport: pick(generateVerificationMemo(claimMemoInput(payload) as never), /CONSENSUS SCORE: \d+\/100 \((High|Medium|Low) confidence/),
    auditTrail: pick(text(createElement(ClaimVerificationAuditTrailDetails, { data: payload })), /\|(High|Medium|Low)\b/),
    auditJsonExport: (JSON.parse(JSON.stringify(payload.auditBundle)) as { confidenceLabel: string }).confidenceLabel,
    teamList: toTeamClaimVerificationSummary({ verificationId: "v", data: { ...(doc as unknown as Record<string, unknown>), timestamp: { seconds: 1, nanoseconds: 0 } }, workspaceId: "ws", projectId: null, project: null })?.confidenceLabel,
  };
}
const every = (label: string) => ({ web: label, clipboard: label, memoExport: label, auditTrail: label, auditJsonExport: label, teamList: label });

const ALL_PARTIAL: Answer[] = [
  { verdict: "partially_accurate", correctParts: [X] },
  { verdict: "partially_accurate", incorrectParts: [NOT_X] },
  { verdict: "partially_accurate" },
  { verdict: "partially_accurate" },
  { verdict: "partially_accurate" },
];
const ALL_ACCURATE: Answer[] = Array.from({ length: 5 }, () => ({ verdict: "accurate", correctParts: [X] }));

beforeEach(() => {
  jest.clearAllMocks();
  mockEvaluateAndStore.mockResolvedValue(null);
  store = createStore({ users: { "member-1": { email: "member@example.com" } } });
});

describe.each(["personal", "team"] as const)("%s write path", (path) => {
  it("5/5 partially accurate: stamped, Medium on every surface, score unchanged", async () => {
    const { body, doc, id } = await verify(path, ALL_PARTIAL);
    expect(doc.claimAnalysisVersion).toBe(CURRENT_CLAIM_ANALYSIS_VERSION);
    expect([doc.verdict, doc.consensusScore, doc.confidenceLabel]).toEqual(["partially_true", 88, "Medium"]);
    expect([body.consensusScore, body.confidenceLabel]).toEqual([88, "Medium"]);
    expect(labels(mapStoredVerificationToClientPayload(doc, id), doc)).toEqual(every("Medium"));
  });

  it("the disputed part is named in the response and in a later read of the record, identically", async () => {
    const { body, doc, id } = await verify(path, ALL_PARTIAL);
    expect(body.whereModelsDisagree).toEqual([
      {
        point: "Conflicting assessments: (chatgpt) vs (claude)",
        models: ["chatgpt", "claude"],
        proposition: X,
        sides: [
          { modelId: "chatgpt", position: "correct", statement: X },
          { modelId: "claude", position: "incorrect", statement: NOT_X },
        ],
      },
    ]);
    expect(mapStoredVerificationToClientPayload(doc, id).whereModelsDisagree).toEqual(body.whereModelsDisagree);
  });

  it("5/5 accurate is unchanged: High, 100, on every surface", async () => {
    const { doc, id } = await verify(path, ALL_ACCURATE);
    expect([doc.verdict, doc.consensusScore, doc.confidenceLabel, doc.evidenceQuality]).toEqual(["confirmed", 100, "High", "strong"]);
    expect(labels(mapStoredVerificationToClientPayload(doc, id), doc)).toEqual(every("High"));
  });

  it.each([
    ["5/5 partially accurate", ALL_PARTIAL, 88, "mixed", "partially_true"],
    ["5/5 accurate", ALL_ACCURATE, 100, "strong", "confirmed"],
    ["3 accurate, 2 partial", [...ALL_ACCURATE.slice(0, 3), ...ALL_PARTIAL.slice(2, 4)], 100, "strong", "partially_true"],
  ] as Array<[string, Answer[], number, string, string]>)("governance input is what main sends: %s", async (_n, answers, consensusScore, evidenceQuality, verificationVerdict) => {
    const { id } = await verify(path, answers);
    // Literal values of main 4570b783.
    expect(mockEvaluateAndStore.mock.calls).toEqual([
      [
        {
          runId: id,
          collection: "verifications",
          ownerUid: "member-1",
          input: {
            scoreFamily: "claim_verification_v1",
            consensusScore,
            evidenceQuality,
            sourceBacked: false,
            missingSourcesCount: 0,
            modelHealth: { ok: 5, substituted: 0, failed: 0 },
            question: CLAIM,
            runType: "verification",
            verificationVerdict,
          },
        },
      ],
    ]);
  });
});

describe("a stored legacy record", () => {
  it("keeps its stored High label and its bare rows on every surface, and gains no stamp", async () => {
    const { doc, id } = await verify("personal", ALL_PARTIAL);
    const { claimAnalysisVersion: _stamp, ...rest } = doc;
    void _stamp;
    const legacy = { ...rest, confidenceLabel: "High", auditBundle: { ...rest.auditBundle, confidenceLabel: "High" } } as ClaimVerificationFirestoreDoc;
    const before = JSON.stringify(legacy);
    const payload = mapStoredVerificationToClientPayload(legacy, id);
    expect(payload.consensusScore).toBe(88);
    expect(payload.whereModelsDisagree).toEqual([{ point: "Conflicting assessments: (chatgpt) vs (claude)", models: ["chatgpt", "claude"] }]);
    expect(labels(payload, legacy)).toEqual(every("High"));
    expect(JSON.stringify(legacy)).toBe(before);
  });
});
