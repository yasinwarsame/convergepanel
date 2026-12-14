/**
 * GET /api/user/run-governance reports whether the recorded human decision covers the run's current report content.
 * Harness copied from teamVerificationContainment.spec.ts.
 */
const mockedResolveRequestIdentity = jest.fn();
jest.mock("@/lib/auth/resolveRequestIdentity", () => ({
  resolveRequestIdentity: (...args: unknown[]) => mockedResolveRequestIdentity(...args),
}));
jest.mock("@/lib/auth/identityResolutionTelemetry", () => ({ logIdentityResolutionFailure: jest.fn() }));
jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockedValidateRunWorkspaceAssociation = jest.fn();
jest.mock("@/lib/workspaces/runWorkspaceIntegrity", () => ({
  validateRunWorkspaceAssociation: (...args: unknown[]) => mockedValidateRunWorkspaceAssociation(...args),
}));

const docs = new Map<string, Record<string, unknown>>();
const collectionsRead: string[] = [];
jest.mock("@/lib/firebase/admin", () => ({
  get adminDb() {
    return {
      collection: (name: string) => ({
        doc: (id: string) => ({
          get: async () => {
            collectionsRead.push(name);
            const data = docs.get(`${name}/${id}`);
            return { exists: !!data, data: () => data };
          },
        }),
      }),
    };
  },
}));

import { NextRequest } from "next/server";
import { GET } from "@/app/api/user/run-governance/route";

import { bindLegacyReviewFields } from "@/lib/governance/legacyReviewBinding";

async function read(id: string, collection = "runs") {
  mockedResolveRequestIdentity.mockResolvedValueOnce({ status: "authenticated", uid: "owner", source: "session_cookie" });
  const res = await GET(new NextRequest(`http://localhost/api/user/run-governance?runId=${id}&collection=${collection}`));
  return (await res.json()) as Record<string, unknown>;
}
const REPORT = { executiveSummary: "reviewed" };
const base = { userId: "owner", question: "q", synthesizedStructuredReport: REPORT };
const decided = { ...base, governanceStatus: "approved", governanceReviewedBy: "reviewer-uid", governanceReviewedAt: "2026-11-01T00:00:00.000Z", governanceReviewComment: "ok" };

beforeEach(() => {
  jest.clearAllMocks();
  docs.clear();
  docs.set("users/reviewer-uid", { email: "reviewer@example.com" });
  mockedValidateRunWorkspaceAssociation.mockResolvedValue({ classification: "legacy" });
});

it("current: decision recorded on exactly this content", async () => {
  docs.set("runs/r1", { ...decided, ...bindLegacyReviewFields(base) });
  expect((await read("r1")).governanceReviewBinding).toBe("current");
});
it("content_changed: content differs from what the decision was recorded on", async () => {
  docs.set("runs/r2", { ...decided, ...bindLegacyReviewFields(base), synthesizedStructuredReport: { executiveSummary: "regenerated" } });
  expect((await read("r2")).governanceReviewBinding).toBe("content_changed");
});
it("unbound: decision recorded before binding existed (no digest invented)", async () => {
  docs.set("runs/r3", decided);
  expect((await read("r3")).governanceReviewBinding).toBe("unbound");
});
it("content_changed: superseded decision awaiting a new review", async () => {
  docs.set("runs/r4", { ...base, governanceStatus: "needs_review", governanceReviewSuperseded: { pending: true } });
  expect((await read("r4")).governanceReviewBinding).toBe("content_changed");
});
it("verifications: not applicable (field absent, response unchanged)", async () => {
  docs.set("verifications/v1", { userId: "owner", claim: "c", governanceStatus: "approved" });
  expect(await read("v1", "verifications")).not.toHaveProperty("governanceReviewBinding");
});

it("content_changed: the earlier reviewer and time are kept as history; the comment is withheld; the version state is superseded", async () => {
  docs.set("runs/r5", { ...decided, ...bindLegacyReviewFields(base), synthesizedStructuredReport: { executiveSummary: "changed" } });
  const body = await read("r5");
  expect(body.governanceReviewBinding).toBe("content_changed");
  expect(body.governanceReviewedBy).toBe("reviewer-uid");
  expect(typeof body.governanceReviewedAt).toBe("string");
  expect(body.governanceReviewComment).toBeNull();
  expect(body.governanceVersionState).toBe("superseded");
});
it("current: attribution returned as before", async () => {
  docs.set("runs/r6", { ...decided, ...bindLegacyReviewFields(base) });
  const body = await read("r6");
  expect(body.governanceReviewedBy).toBe("reviewer-uid");
  expect(body.governanceReviewComment).toBe("ok");
});

describe("governanceDecidedBy is derived from the stored record (never from the client)", () => {
  it.each([
    ["human, bound", () => ({ ...decided, ...bindLegacyReviewFields(base) }), "human"],
    ["human, recorded before binding (historical)", () => decided, "human"],
    ["policy approval (no reviewer recorded)", () => ({ ...base, governanceStatus: "approved" }), "policy"],
    ["policy block", () => ({ ...base, governanceStatus: "blocked" }), "policy"],
    ["automated needs_review", () => ({ ...base, governanceStatus: "needs_review" }), "none"],
    ["superseded reviewer block still in force", () => ({ ...base, governanceStatus: "blocked", governanceReviewSuperseded: { pending: true, priorStatus: "blocked" } }), "human_earlier_version"],
    ["superseded approval awaiting review", () => ({ ...base, governanceStatus: "needs_review", governanceReviewSuperseded: { pending: true, priorStatus: "approved" } }), "none"],
  ] as const)("runs: %s → %s", async (_n, make, expected) => {
    docs.set("runs/p1", make() as Record<string, unknown>);
    expect((await read("p1")).governanceDecidedBy).toBe(expected);
  });
  it.each(["verifications", "videoVerifications"])("%s: human vs policy from the record", async (collection) => {
    docs.set(`${collection}/v1`, { userId: "owner", governanceStatus: "approved", governanceReviewedBy: "reviewer-uid", governanceReviewedAt: "2026-11-01T00:00:00.000Z" });
    expect((await read("v1", collection)).governanceDecidedBy).toBe("human");
    docs.set(`${collection}/v2`, { userId: "owner", governanceStatus: "approved" });
    expect((await read("v2", collection)).governanceDecidedBy).toBe("policy");
  });
  it("a client-supplied provenance query parameter is ignored", async () => {
    docs.set("runs/p2", { ...base, governanceStatus: "approved" });
    mockedResolveRequestIdentity.mockResolvedValueOnce({ status: "authenticated", uid: "owner", source: "session_cookie" });
    const res = await GET(new NextRequest("http://localhost/api/user/run-governance?runId=p2&collection=runs&governanceDecidedBy=human&decidedBy=human"));
    expect(((await res.json()) as Record<string, unknown>).governanceDecidedBy).toBe("policy");
  });
  it("a non-owner gets 403 with no provenance", async () => {
    docs.set("runs/p3", { ...decided, userId: "someone-else" });
    const body = await read("p3");
    expect(body.ok).toBe(false);
    expect(body).not.toHaveProperty("governanceDecidedBy");
  });
});

describe("governanceDecisionVersion for automated decisions", () => {
  const { legacyReviewedContent } = jest.requireActual("@/lib/governance/legacyReviewBinding");
  it.each([
    ["policy decision evaluated on the current content", () => ({ ...base, governanceStatus: "approved", governanceMeta: { evaluatedContent: legacyReviewedContent(base) } }), "policy", null],
    ["policy decision evaluated on an earlier version (historical data)", () => ({ ...base, governanceStatus: "approved", governanceMeta: { evaluatedContent: legacyReviewedContent({ ...base, synthesizedStructuredReport: { executiveSummary: "old" } }) } }), "policy", "not_current"],
    ["automated block held after new content (supersession pending)", () => ({ ...base, governanceStatus: "blocked", governanceMeta: { automatedSuperseded: { pending: true, priorStatus: "blocked" } } }), "policy", "not_current"],
    ["automated approval moved to review by new content", () => ({ ...base, governanceStatus: "needs_review", governanceMeta: { automatedSuperseded: { pending: true, priorStatus: "approved" } } }), "none", null],
  ] as const)("%s", async (_n, make, decidedBy, version) => {
    docs.set("runs/m1", make() as Record<string, unknown>);
    const body = await read("m1");
    expect([body.governanceDecidedBy, body.governanceDecisionVersion]).toEqual([decidedBy, version]);
  });
});

describe("Production-shaped historical rows through the owner read", () => {
  const { Timestamp } = jest.requireActual("firebase-admin/firestore");
  const prodMeta = { policyVersion: 3, evaluatedAt: "2026-11-20T10:00:05.000Z", scoreFamily: "research_synthesis_v1", scoreThresholdsInEffect: { minConsensusToAvoidReview: 60 } };
  it.each([
    ["evaluated after synthesis (normal order): version not verified", Timestamp.fromDate(new Date("2026-11-20T10:00:00.000Z")), "not_bound"],
    ["re-synthesized after evaluation: earlier version", Timestamp.fromDate(new Date("2026-11-21T08:00:00.000Z")), "not_current"],
  ])("%s", async (_n, synthesizedAt, version) => {
    docs.set("runs/h1", { ...base, status: "complete", synthesizedAt, governanceStatus: "approved", governanceReasons: ["r"], governanceMeta: prodMeta });
    const body = await read("h1");
    expect([body.governanceDecidedBy, body.governanceDecisionVersion]).toEqual(["policy", version]);
  });
  it("claims and videos carry no report version: always null", async () => {
    docs.set("verifications/c1", { userId: "owner", governanceStatus: "approved", governanceMeta: prodMeta });
    expect((await read("c1", "verifications")).governanceDecisionVersion).toBeNull();
  });
});
