/**
 * Fresh review of 0d4f6c9, MINOR-1 — legacy Team review rows (`teamRuns`, GET /api/teams/runs?version=1 →
 * LegacyReviewListItem). A research row stores `runId`; the route reads the linked `runs/{runId}` and shows the stored
 * consensus score only when its persisted per-model rows prove ≥ 2 independent executing models. Otherwise the score is
 * withheld with its reason. Claim-verification rows (`verificationId`, no `runId`) get the same rule from the linked
 * `verifications/{verificationId}` per-model rows (review of 8584211, MAJOR): never exempt.
 */
const teamRunDocs = new Map<string, Record<string, any>>();
// Path-keyed store for the enrichment reads this route now performs:
// "runs/{runId}" (governanceRecord), "runs/{runId}/humanReviewAssignment/current",
// "runs/{runId}/humanReviewPanel/current", "runs/{runId}/humanReviewVotes/{voteId}".
const pathStore = new Map<string, Record<string, any>>();
let getAllShouldThrow = false;
// Phase 1 Cross-Authority READ Guard — the route now issues an EXTRA batched
// read before enrichment, to classify each row's canonical Workspace binding.
// That read and the enrichment reads fail in opposite directions on purpose: a
// binding-read failure must EXCLUDE the row (authority unprovable), while an
// enrichment-read failure must KEEP it and merely degrade detail. This counter
// lets a test fail only the enrichment pass, so both contracts stay testable.
let getAllCallCount = 0;
let getAllSucceedForFirstCalls = 0;

function makeDocRef(path: string): any {
  return {
    __path: path,
    path,
    id: path.split("/").pop(),
    get: async () => ({ exists: pathStore.has(path), data: () => pathStore.get(path) }),
    collection: (name: string) => makeCollectionRef(`${path}/${name}`),
  };
}

function makeCollectionRef(path: string): any {
  return {
    doc: (id: string) => makeDocRef(`${path}/${id}`),
  };
}

const mockAdminDb = {
  collection: (name: string) => {
    if (name === "teamRuns") {
      return {
        where: (field: string, _op: string, value: unknown) => ({
          get: async () => {
            const matches = [...teamRunDocs.entries()].filter(([, data]) => data[field] === value);
            return { docs: matches.map(([id, data]) => ({ id, data: () => data })) };
          },
        }),
      };
    }
    return makeCollectionRef(name);
  },
  getAll: async (...refs: Array<{ __path: string }>) => {
    getAllCallCount += 1;
    if (getAllShouldThrow && getAllCallCount > getAllSucceedForFirstCalls) throw new Error("batch read boom");
    // A real DocumentSnapshot always carries `id`; the read guard associates
    // results by identity rather than array position, so the fake must too.
    return refs.map((ref) => ({ id: ref.__path.split("/").pop(), ref: { path: ref.__path }, exists: pathStore.has(ref.__path), data: () => pathStore.get(ref.__path) }));
  },
};

jest.mock("@/lib/firebase/admin", () => ({
  adminDb: mockAdminDb,
}));

// Identity resolution is already covered end-to-end by
// lib/governance/__tests__/reviewerIdentity.spec.ts (including its own
// db.getAll() batching) — mocked here so this file can assert precisely
// on WHICH uids the route collects and batches, independent of the
// resolver's own internal correctness.
const mockedResolveReviewerDisplayNames = jest.fn();
jest.mock("@/lib/governance/reviewerIdentity", () => ({
  resolveReviewerDisplayNames: (...args: any[]) => mockedResolveReviewerDisplayNames(...args),
  UNKNOWN_REVIEWER_LABEL: "Unknown reviewer",
}));

const mockedGetRequestUid = jest.fn();
const mockedLoadUserAndTeam = jest.fn();
const mockedMemberRole = jest.fn();
const mockedIsTeamAdmin = jest.fn();
jest.mock("@/lib/teams/teamApiAuth", () => ({
  getRequestUid: (...args: any[]) => mockedGetRequestUid(...args),
  loadUserAndTeam: (...args: any[]) => mockedLoadUserAndTeam(...args),
  memberRole: (...args: any[]) => mockedMemberRole(...args),
  isTeamAdmin: (...args: any[]) => mockedIsTeamAdmin(...args),
}));

const mockLoggerWarn = jest.fn();
jest.mock("@/lib/logger", () => ({
  logger: { warn: (...args: unknown[]) => mockLoggerWarn(...args), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { NextRequest, NextResponse } from "next/server";
import { GET } from "@/app/api/teams/runs/route";
import { boundTeamRunDecision } from "@/lib/governance/__tests__/helpers/boundTeamRunDecision";

const TEAM_ID = "team-1";

function fakeTimestamp(iso: string) {
  return { toMillis: () => new Date(iso).getTime() };
}

/**
 * Phase 1 Cross-Authority READ Guard — an adaptive projection only ever exists
 * for a run that was already persisted, so building one here also seeds its
 * canonical `runs/{runId}` document, bound legacy (no `workspaceId`). Without a
 * canonical run the guard correctly refuses to prove the row's authority and
 * hides it; that fail-closed behaviour, and every Workspace-bound case, is
 * covered in `crossAuthorityReadGuard.spec.ts`. These tests are about the list
 * CONTRACT, so they get an ordinary legacy run.
 */
function adaptiveDoc(overrides: Record<string, unknown> = {}) {
  const runId = typeof overrides.runId === "string" ? overrides.runId : "run-1";
  if (!pathStore.has(`runs/${runId}`)) pathStore.set(`runs/${runId}`, { userId: "owner-uid" });
  return {
    teamId: TEAM_ID,
    userId: "owner-uid",
    projectionVersion: 1,
    adaptive: true,
    runId: "run-1",
    schemaId: "decision_support",
    answerShape: "decision_support_view",
    receiptConclusion: "The panel recommends option A.",
    sourceBacked: true,
    humanReviewNeeded: false,
    automatedGovernanceStatus: "flagged",
    humanReviewStatus: "unreviewed",
    createdAt: "2026-07-28T00:00:00.000Z",
    updatedAt: "2026-07-29T00:00:00.000Z",
    ...overrides,
  };
}

/**
 * Phase 1 Cross-Authority READ Guard — a classic `teamRuns` row always names
 * exactly one canonical artifact (`teamGovernancePipeline.ts` writes both
 * `runId` and `verificationId`, one of them null), so a row naming NEITHER is
 * not a product shape and is no longer readable. These contract tests give the
 * row a run linkage and seed its canonical run, bound legacy; the Workspace-bound
 * and unlinked cases live in `crossAuthorityReadGuard.spec.ts`.
 */
let legacyRunSeq = 0;
function legacyDoc(overrides: Record<string, unknown> = {}) {
  const runId = typeof overrides.runId === "string" ? overrides.runId : `legacy-run-${++legacyRunSeq}`;
  if (!pathStore.has(`runs/${runId}`)) pathStore.set(`runs/${runId}`, { userId: "owner-uid" });
  return {
    runId,
    teamId: TEAM_ID,
    userId: "owner-uid",
    userEmail: "owner@test.com",
    type: "research",
    query: "What is the best CRM for a 20-person sales team?",
    consensusScore: 40,
    policyFlags: ["weak_evidence"],
    timestamp: fakeTimestamp("2026-07-27T00:00:00.000Z"),
    ...overrides,
  };
}

function buildRequest(qs: string): NextRequest {
  return new NextRequest(`http://localhost/api/teams/runs?version=1${qs}`);
}

beforeEach(() => {
  teamRunDocs.clear();
  pathStore.clear();
  getAllShouldThrow = false;
  legacyRunSeq = 0;
  getAllCallCount = 0;
  getAllSucceedForFirstCalls = 0;
  mockLoggerWarn.mockClear();
  mockedGetRequestUid.mockReset();
  mockedLoadUserAndTeam.mockReset();
  mockedMemberRole.mockReset();
  mockedIsTeamAdmin.mockReset();
  mockedResolveReviewerDisplayNames.mockReset();

  mockedGetRequestUid.mockResolvedValue("caller-uid");
  mockedLoadUserAndTeam.mockResolvedValue({ user: { email: "caller@test.com" }, team: { id: TEAM_ID, members: [] } });
  mockedMemberRole.mockReturnValue("admin");
  mockedIsTeamAdmin.mockReturnValue(true);
  mockedResolveReviewerDisplayNames.mockImplementation(async (uids: string[]) => new Map(uids.map((uid) => [uid, `Name-${uid}`])));
});

import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import LegacyReviewListItem from "@/components/teamGovernance/LegacyReviewListItem";
import { CONSENSUS_WITHHELD_TEXT } from "@/lib/panel/independentVoices";

const pm = (modelId: string, status: string, provider?: string) => ({ modelId, status, rawTextTruncated: `${modelId} text`, ...(provider ? { provider } : {}) });
function seedRun(runId: string, perModel: unknown[] | undefined) {
  pathStore.set(`runs/${runId}`, { userId: "owner-uid", ...(perModel ? { runDocument: { perModel } } : {}) });
}
async function legacyItems(): Promise<Record<string, any>> {
  const body = await (await GET(buildRequest(""))).json();
  return Object.fromEntries(body.items.filter((i: any) => i.kind === "legacy").map((i: any) => [i.teamRunId, i]));
}
const html = (item: unknown) => renderToStaticMarkup(createElement(LegacyReviewListItem, { item } as never)).replace(/<!-- -->/g, "");

// Phase 0 (L16, O15 = yes; owner Option C): the Team review queue is governance-queue metadata, so the DTO keeps the
// STORED consensusScore (35933c8); `consensusWithheld` is additive and LegacyReviewListItem presents the reason instead
// of the number (legacyConsensusText). Every "withheld" case below asserts the stored score AND the additive reason.
describe("GET /api/teams/runs?version=1 — legacy consensus score vs the linked run's independent executing models", () => {
  it("two DeepSeek substitutions / one independent model → withheld (insufficient); two independent → shown plainly", async () => {
    seedRun("r-ds2", [pm("chatgpt", "substituted", "deepseek"), pm("claude", "substituted", "deepseek")]);
    // C-c (CC-01): verified scenarios record each ok row's runtime provider (the shared gate).
    seedRun("r-one", [pm("chatgpt", "ok", "openai"), pm("claude", "failed")]);
    seedRun("r-two", [pm("chatgpt", "ok", "openai"), pm("grok", "ok", "xai")]);
    seedRun("r-mixed", [pm("chatgpt", "substituted", "deepseek"), pm("claude", "substituted", "deepseek"), pm("grok", "ok", "xai")]);
    for (const [id, runId] of [["ds2", "r-ds2"], ["one", "r-one"], ["two", "r-two"], ["mixed", "r-mixed"]]) teamRunDocs.set(id, legacyDoc({ runId, consensusScore: 72 }));
    const by = await legacyItems();
    for (const id of ["ds2", "one"]) {
      expect([id, by[id].consensusScore, by[id].consensusWithheld]).toEqual([id, 72, "insufficient_independent_models"]);
      expect(html(by[id])).toContain(CONSENSUS_WITHHELD_TEXT.insufficient_independent_models);
      expect(html(by[id])).not.toMatch(/Consensus \d+\/100/);
    }
    for (const id of ["two", "mixed"]) {
      expect([id, by[id].consensusScore, "consensusWithheld" in by[id]]).toEqual([id, 72, false]);
      expect(html(by[id])).toContain("<span>Consensus 72/100</span>");
      expect(html(by[id])).not.toContain("independence");
    }
  });

  it("C-c (CC-01/CC-17): provider-less (pre-6.2a) and registry-rejected rows → withheld as unverified", async () => {
    seedRun("r-pre62a", [pm("chatgpt", "ok"), pm("grok", "ok")]);
    seedRun("r-rejected", [pm("chatgpt", "ok", "None"), pm("grok", "ok", "grok")]);
    teamRunDocs.set("pre62a", legacyDoc({ runId: "r-pre62a", consensusScore: 72 }));
    teamRunDocs.set("rejected", legacyDoc({ runId: "r-rejected", consensusScore: 72 }));
    const by = await legacyItems();
    for (const id of ["pre62a", "rejected"]) {
      expect([id, by[id].consensusScore, by[id].consensusWithheld]).toEqual([id, 72, "independence_unverified"]);
      expect(html(by[id])).toContain(CONSENSUS_WITHHELD_TEXT.independence_unverified);
    }
  });

  it("missing provenance (run without persisted rows) → withheld as unverified", async () => {
    seedRun("r-old", undefined);
    teamRunDocs.set("old", legacyDoc({ runId: "r-old", consensusScore: 64 }));
    const by = await legacyItems();
    expect([by.old.consensusScore, by.old.consensusWithheld]).toEqual([64, "independence_unverified"]);
    expect(html(by.old)).toContain(CONSENSUS_WITHHELD_TEXT.independence_unverified);
  });

  it("run read failure during enrichment → withheld as unverified (never shown unproven)", async () => {
    seedRun("r-two", [pm("chatgpt", "ok"), pm("grok", "ok")]);
    teamRunDocs.set("two", legacyDoc({ runId: "r-two", consensusScore: 72 }));
    getAllShouldThrow = true;
    getAllSucceedForFirstCalls = 1; // the read-domain guard succeeds; enrichment reads fail
    const by = await legacyItems();
    expect([by.two.consensusScore, by.two.consensusWithheld]).toEqual([72, "independence_unverified"]);
  });

  // Review of 8584211, MAJOR — claim-verification rows are judged from `verifications/{verificationId}`.
  const vrow = (modelId: string, status: "ok" | "parse_error" | "failed", extra: Record<string, unknown> = {}) => ({
    modelId,
    status,
    verdict: status === "ok" ? "accurate" : status,
    confidence: "high",
    summary: `${modelId} summary`,
    correctParts: [],
    incorrectParts: [],
    unverifiableParts: [],
    ...extra,
  });
  function seedVerification(id: string, modelResults: unknown[] | undefined, selectedModels?: string[]) {
    pathStore.set(`verifications/${id}`, {
      userId: "owner-uid",
      claim: "c",
      consensusScore: 92,
      ...(modelResults ? { modelResults } : {}),
      ...(selectedModels ? { selectedModels } : {}),
    });
  }
  const claimDoc = (verificationId: string) => legacyDoc({ type: "verification", runId: null, verificationId, consensusScore: 92 });

  it("claim row: three requested models, one answered → no consensus score (insufficient), never 'Consensus 92/100'", async () => {
    // C-b (CB-01): the answering row records its provider (the shared gate verifies it).
    seedVerification("v-one", [vrow("chatgpt", "ok", { provider: "openai" }), vrow("claude", "failed"), vrow("grok", "parse_error")], ["chatgpt", "claude", "grok"]);
    teamRunDocs.set("claim-one", claimDoc("v-one"));
    const by = await legacyItems();
    expect([by["claim-one"].consensusScore, by["claim-one"].consensusWithheld]).toEqual([92, "insufficient_independent_models"]);
    expect(html(by["claim-one"])).toContain(CONSENSUS_WITHHELD_TEXT.insufficient_independent_models);
    expect(html(by["claim-one"])).not.toMatch(/Consensus \d+\/100/);
  });

  it("claim row: slots answered by one substitute provider (DeepSeek) are one model → insufficient", async () => {
    seedVerification(
      "v-ds",
      [vrow("chatgpt", "ok", { substituted: true, provider: "deepseek" }), vrow("claude", "ok", { substituted: true, provider: "deepseek" }), vrow("grok", "failed")],
      ["chatgpt", "claude", "grok"]
    );
    teamRunDocs.set("claim-ds", claimDoc("v-ds"));
    const by = await legacyItems();
    expect([by["claim-ds"].consensusScore, by["claim-ds"].consensusWithheld]).toEqual([92, "insufficient_independent_models"]);
  });

  it("claim row: two independent executing models answered → score shown plainly", async () => {
    seedVerification("v-two", [vrow("chatgpt", "ok", { provider: "openai" }), vrow("claude", "ok", { provider: "anthropic" }), vrow("grok", "failed")], ["chatgpt", "claude", "grok"]);
    teamRunDocs.set("claim-two", claimDoc("v-two"));
    const by = await legacyItems();
    expect([by["claim-two"].consensusScore, "consensusWithheld" in by["claim-two"]]).toEqual([92, false]);
    expect(html(by["claim-two"])).toContain("<span>Consensus 92/100</span>");
  });

  // R5 (review record 16, section F, MAJOR-1): the legacy Team queue presents the claim score on the SAME shared basis as
  // the governance queue — four slots answered by one DeepSeek substitute + Perplexity is two models, but the score was
  // computed over five slot responses, so it carries the R4 qualifier.
  it("claim row: slots collapsed onto one substitute + one own model → score qualified as slot responses (R5 MAJOR-1)", async () => {
    const ds = { substituted: true, provider: "deepseek" };
    seedVerification(
      "v-mix",
      [
        vrow("chatgpt", "ok", ds),
        vrow("claude", "ok", ds),
        vrow("gemini", "ok", ds),
        vrow("grok", "ok", ds),
        vrow("perplexity", "ok", { provider: "perplexity", verdict: "inaccurate" }),
      ],
      ["chatgpt", "claude", "gemini", "grok", "perplexity"]
    );
    seedVerification("v-own", [vrow("chatgpt", "ok", { provider: "openai" }), vrow("claude", "ok", { provider: "anthropic" })], ["chatgpt", "claude"]);
    seedRun("r-mixed", [pm("chatgpt", "substituted", "deepseek"), pm("claude", "substituted", "deepseek"), pm("grok", "ok", "xai")]);
    teamRunDocs.set("claim-mix", claimDoc("v-mix"));
    teamRunDocs.set("claim-own", claimDoc("v-own"));
    teamRunDocs.set("research-mixed", legacyDoc({ runId: "r-mixed", consensusScore: 72 }));
    const by = await legacyItems();
    expect([by["claim-mix"].consensusScore, "consensusWithheld" in by["claim-mix"], by["claim-mix"].consensusBasis]).toEqual([92, false, "slot_responses"]);
    expect(html(by["claim-mix"])).toContain("<span>Consensus 92/100 (computed over panel slot responses, not independent corroboration)</span>");
    expect(html(by["claim-mix"])).not.toContain("<span>Consensus 92/100</span>");
    // Controls: one own model per slot → plain; a research row never carries the claim basis.
    expect("consensusBasis" in by["claim-own"]).toBe(false);
    expect(html(by["claim-own"])).toContain("<span>Consensus 92/100</span>");
    expect("consensusBasis" in by["research-mixed"]).toBe(false);
    expect(html(by["research-mixed"])).toContain("<span>Consensus 72/100</span>");
  });

  it("claim row: a verification read failure never yields a basis marker (withheld as unverified instead)", async () => {
    const ds = { substituted: true, provider: "deepseek" };
    seedVerification("v-mix", [vrow("chatgpt", "ok", ds), vrow("perplexity", "ok", { provider: "perplexity", verdict: "inaccurate" }), vrow("claude", "ok", ds)]);
    teamRunDocs.set("claim-mix", claimDoc("v-mix"));
    getAllShouldThrow = true;
    getAllSucceedForFirstCalls = 1;
    const by = await legacyItems();
    expect([by["claim-mix"].consensusWithheld, "consensusBasis" in by["claim-mix"]]).toEqual(["independence_unverified", false]);
  });

  it("claim row: missing / incomplete executing attribution → unverified (never presumed independent)", async () => {
    seedVerification("v-none", undefined);
    seedVerification("v-partial", [vrow("chatgpt", "ok"), vrow("claude", "ok")], ["chatgpt", "claude", "grok"]);
    seedVerification("v-unknown", [vrow("chatgpt", "ok"), vrow("mystery-model", "ok")]);
    seedVerification("v-nostatus", [vrow("chatgpt", "ok"), { ...vrow("claude", "ok"), status: undefined }]);
    // C-b (CB-01): own-provider rows without a recorded provider (every stored own-provider claim row) are unverified.
    seedVerification("v-providerless", [vrow("chatgpt", "ok"), vrow("claude", "ok"), vrow("grok", "failed")], ["chatgpt", "claude", "grok"]);
    const ids = ["v-none", "v-partial", "v-unknown", "v-nostatus", "v-providerless"];
    for (const id of ids) teamRunDocs.set(id, claimDoc(id));
    const by = await legacyItems();
    for (const id of ids) {
      expect([id, by[id].consensusScore, by[id].consensusWithheld]).toEqual([id, 92, "independence_unverified"]);
      expect(html(by[id])).toContain(CONSENSUS_WITHHELD_TEXT.independence_unverified);
    }
  });

  it("claim row: verification document absent, or its read fails → unverified", async () => {
    teamRunDocs.set("claim-missing", claimDoc("v-missing"));
    let by = await legacyItems();
    // The read-domain guard hides a row whose canonical verification is absent (never listed, so never scored).
    expect(by["claim-missing"]).toBeUndefined();
    seedVerification("v-two", [vrow("chatgpt", "ok"), vrow("claude", "ok")], ["chatgpt", "claude"]);
    teamRunDocs.clear();
    teamRunDocs.set("claim-two", claimDoc("v-two"));
    getAllShouldThrow = true;
    getAllSucceedForFirstCalls = 1; // the read-domain guard succeeds; enrichment reads fail
    getAllCallCount = 0;
    by = await legacyItems();
    expect([by["claim-two"].consensusScore, by["claim-two"].consensusWithheld]).toEqual([92, "independence_unverified"]);
  });

  it("claim rows are read in one batched verifications read (no per-row reads)", async () => {
    for (const n of [1, 2, 3]) {
      seedVerification(`v-b${n}`, [vrow("chatgpt", "ok"), vrow("claude", "ok")], ["chatgpt", "claude"]);
      teamRunDocs.set(`b${n}`, claimDoc(`v-b${n}`));
    }
    const spy = jest.spyOn(mockAdminDb, "getAll");
    await legacyItems();
    const verificationCalls = spy.mock.calls.filter((args: any[]) => args.some((r: any) => String(r.__path).startsWith("verifications/") ));
    // One read-domain call (guard) + one enrichment call — each carrying all three refs.
    for (const call of verificationCalls) expect(call.filter((r: any) => String(r.__path).startsWith("verifications/"))).toHaveLength(3);
    expect(verificationCalls.length).toBeGreaterThanOrEqual(2);
    spy.mockRestore();
  });

  it("no stored score: nothing withheld, no run read needed", async () => {
    seedRun("r-ds2", [pm("chatgpt", "substituted", "deepseek"), pm("claude", "substituted", "deepseek")]);
    teamRunDocs.set("none", legacyDoc({ runId: "r-ds2", consensusScore: null }));
    const by = await legacyItems();
    expect([by.none.consensusScore, "consensusWithheld" in by.none]).toEqual([null, false]);
    expect(html(by.none)).toContain("No consensus score");
  });
});

describe("applyLegacyConsensusIndependence (pure)", () => {
  const { applyLegacyConsensusIndependence } = jest.requireActual("@/lib/governance/teamReviewQueueEnrichment");
  const base = { kind: "legacy", teamRunId: "t", createdAt: "x", policyFlags: [], blockedByPolicy: false, governanceReviewRequired: false, consensusScore: 70 };
  it("research row: shown only when independent; null independence (unreadable run) → unverified", () => {
    expect(applyLegacyConsensusIndependence({ ...base, runId: "r" }, "independent")).toEqual({ ...base, runId: "r" });
    expect(applyLegacyConsensusIndependence({ ...base, runId: "r" }, "insufficient")).toEqual({ ...base, runId: "r", consensusWithheld: "insufficient_independent_models" });
    expect(applyLegacyConsensusIndependence({ ...base, runId: "r" }, null)).toEqual({ ...base, runId: "r", consensusWithheld: "independence_unverified" });
  });
  it("a row naming neither a run nor a verification → unverified; a claim row is judged like a research row", () => {
    expect(applyLegacyConsensusIndependence({ ...base }, "independent")).toEqual({ ...base, consensusWithheld: "independence_unverified" });
    expect(applyLegacyConsensusIndependence({ ...base, verificationId: "v" }, null)).toEqual({ ...base, verificationId: "v", consensusWithheld: "independence_unverified" });
    expect(applyLegacyConsensusIndependence({ ...base, verificationId: "v" }, "insufficient")).toEqual({ ...base, verificationId: "v", consensusWithheld: "insufficient_independent_models" });
    expect(applyLegacyConsensusIndependence({ ...base, verificationId: "v" }, "independent")).toEqual({ ...base, verificationId: "v" });
  });
});

describe("legacy Team review decisions on research reports are never shown as a current verified approval", () => {
  const decision = (action: string) => ({ action, decidedBy: "admin-uid", decidedAt: "2026-07-27T01:00:00.000Z", notes: "private note" });
  it("approved projection of a research run: unverified (no content binding) — labelled as a snapshot, never plain 'Approved'", async () => {
    pathStore.set("runs/r-a", { userId: "owner-uid", synthesizedAt: fakeTimestamp("2026-07-26T23:59:00.000Z") });
    teamRunDocs.set("a", legacyDoc({ runId: "r-a", humanDecision: decision("approved") }));
    const by = await legacyItems();
    expect(by.a.humanDecisionVersionState).toBe("unverified");
    const h = html(by.a);
    expect(h).toContain("Approval recorded — record version not verified");
    expect(h).not.toMatch(/>Approved</);
    expect(h).not.toContain("private note"); // reviewer notes stay out of the queue, as before
  });
  it("the run was synthesised again after the projection: superseded — 'Approved for an earlier version'", async () => {
    pathStore.set("runs/r-b", { userId: "owner-uid", synthesizedAt: fakeTimestamp("2026-07-28T00:00:00.000Z") });
    teamRunDocs.set("b", legacyDoc({ runId: "r-b", humanDecision: decision("approved") }));
    const by = await legacyItems();
    expect(by.b.humanDecisionVersionState).toBe("superseded");
    expect(html(by.b)).toContain("Approved for an earlier version — not approved for the current report");
  });
  it("a newer projection of the same run supersedes the older decision", async () => {
    pathStore.set("runs/r-c", { userId: "owner-uid" });
    teamRunDocs.set("old", legacyDoc({ runId: "r-c", humanDecision: decision("approved"), timestamp: fakeTimestamp("2026-07-27T00:00:00.000Z") }));
    teamRunDocs.set("new", legacyDoc({ runId: "r-c", timestamp: fakeTimestamp("2026-07-29T00:00:00.000Z") }));
    const by = await legacyItems();
    expect(by.old.humanDecisionVersionState).toBe("superseded");
  });
  it("a failed run read never yields a verified approval", async () => {
    pathStore.set("runs/r-d", { userId: "owner-uid", synthesizedAt: fakeTimestamp("2026-07-28T00:00:00.000Z") });
    teamRunDocs.set("d", legacyDoc({ runId: "r-d", humanDecision: decision("approved") }));
    getAllShouldThrow = true;
    getAllSucceedForFirstCalls = 1; // the binding read succeeds; every enrichment read fails
    const by = await legacyItems();
    expect(by.d.humanDecisionVersionState).not.toBe("verified");
    expect(html(by.d)).not.toMatch(/>Approved</);
  });
  it("rejections and escalations are shown as recorded (never lowered)", async () => {
    teamRunDocs.set("e", legacyDoc({ runId: "r-e", humanDecision: decision("rejected") }));
    teamRunDocs.set("f", legacyDoc({ runId: "r-f", humanDecision: decision("escalated") }));
    const by = await legacyItems();
    expect(html(by.e)).toContain("Rejected");
    expect(html(by.f)).toContain("Escalated");
  });
  it("a decision recorded by the record's own owner is marked as such — never presented as an independent review", async () => {
    const own = { ...decision("rejected"), decidedBy: "rec-owner" };
    teamRunDocs.set("o1", legacyDoc({ runId: "r-o1", userId: "rec-owner", humanDecision: own }));
    teamRunDocs.set("o2", legacyDoc({ runId: "r-o2", userId: "someone-else", humanDecision: own }));
    const by = await legacyItems();
    expect(by.o1.humanDecisionByRecordOwner).toBe(true);
    expect(html(by.o1)).toContain("Recorded by the record&#x27;s owner — not an independent review");
    expect(by.o2.humanDecisionByRecordOwner).toBeUndefined();
    expect(html(by.o2)).not.toContain("not an independent review");
    // the owner's own decision does not take a flagged record out of review; another admin's decision does
    expect(by.o1.governanceReviewRequired).toBe(true);
    expect(by.o2.governanceReviewRequired).toBe(false);
    // the same rule on the unversioned list's flagged filter
    const flagged = await (await GET(new NextRequest("http://localhost/api/teams/runs?flagged=true"))).json();
    const ids = JSON.stringify(flagged.runs);
    expect(ids).toContain('"o1"');
    expect(ids).not.toContain('"o2"');
  });
  it("an ID of '.' or '..' is refused as a bad request on the decision route", async () => {
    const { POST } = await import("@/app/api/teams/runs/[runId]/decision/route");
    for (const id of [".", ".."]) {
      const res = await POST(new NextRequest(`http://localhost/api/teams/runs/x/decision`, { method: "POST", body: JSON.stringify({ action: "rejected", expectedDecidedAt: null }) }), { params: Promise.resolve({ runId: id }) } as never);
      expect(res.status).toBe(400);
    }
  });
  it("an older payload without the field (or a stale client cache) is labelled unverified", () => {
    const item = { kind: "legacy", teamRunId: "x", runId: "r-x", createdAt: "2026-07-27T00:00:00.000Z", policyFlags: [], consensusScore: null, humanDecision: { action: "approved", decidedAt: "2026-07-27T01:00:00.000Z", reviewer: { displayName: "A" } } };
    expect(html(item)).toContain("Approval recorded — record version not verified");
  });
  it("a claim-verification projection (single-version record) reads 'Approved' only for a decision bound to it", async () => {
    pathStore.set("verifications/v-1", { userId: "owner-uid", modelResults: [] });
    const g = { ...legacyDoc(), runId: null, verificationId: "v-1", type: "verification" };
    teamRunDocs.set("g", { ...g, humanDecision: boundTeamRunDecision("g", g) });
    const by = await legacyItems();
    expect(by.g).toBeDefined();
    expect(by.g.humanDecisionVersionState).toBe("verified");
    expect(html(by.g)).toMatch(/>Approved</);
  });
  it("a claim projection's legacy (unbound) approval, or a binding forged by the record's owner, is never plain 'Approved'", async () => {
    pathStore.set("verifications/v-2", { userId: "owner-uid", modelResults: [] });
    pathStore.set("verifications/v-3", { userId: "owner-uid", modelResults: [] });
    teamRunDocs.set("h", { ...legacyDoc({ humanDecision: decision("approved") }), runId: null, verificationId: "v-2", type: "verification" });
    const i = { ...legacyDoc(), runId: null, verificationId: "v-3", type: "verification" };
    const forged = { ...boundTeamRunDecision("i", i), decidedBy: "owner-uid" };
    teamRunDocs.set("i", { ...i, humanDecision: forged });
    const by = await legacyItems();
    for (const row of [by.h, by.i]) {
      expect(row.humanDecisionVersionState).toBe("unverified");
      expect(html(row)).toContain("Approval recorded — record version not verified");
      expect(html(row)).not.toMatch(/>Approved</);
    }
  });
});
