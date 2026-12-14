/**
 * GET /api/governance/queue — every research row carries the server-computed reference of exactly the report version
 * the row's evidence was built from (one full read per row), so the reviewer's decision can be checked against the
 * version they were shown. An earlier decision is never attributed to changed content.
 */
const mockedResolveGovernanceRequestUser = jest.fn();
jest.mock("@/lib/governance/authCheck", () => ({
  resolveGovernanceRequestUser: (...args: any[]) => mockedResolveGovernanceRequestUser(...args),
}));
const mockedResolveVisibleUserIds = jest.fn();
jest.mock("@/lib/governance/governanceVisibleUserIds", () => ({
  resolveGovernanceVisibleUserIdsCached: (...args: any[]) => mockedResolveVisibleUserIds(...args),
  runOwnerVisibleInGovernance: () => true,
  governanceQueuePlanForbiddenResponse: () => new Response(null, { status: 403 }),
}));

/** What the projected listing read returns. */
let listed: Array<{ id: string; data: Record<string, unknown> }> = [];
/** What a full read of runs/{id} returns now (may differ from the listing: content changed in between). */
const fullDocs = new Map<string, Record<string, unknown>>();
let getAllFails = false;
const mockAdminDb: any = {
  collection: (name: string) => {
    if (name === "runs") {
      const snap = () => ({ docs: listed.map((r) => ({ id: r.id, data: () => r.data })) });
      return {
        doc: (id: string) => ({ __runId: id }),
        where: () => ({ orderBy: () => ({ limit: () => ({ select: () => ({ get: async () => snap() }) }) }) }),
        orderBy: () => ({ limit: () => ({ select: () => ({ get: async () => snap() }) }) }),
        limit: () => ({ select: () => ({ get: async () => snap() }) }),
      };
    }
    if (name === "verifications" || name === "videoVerifications") {
      const empty = { docs: [] };
      return {
        where: () => ({ select: () => ({ limit: () => ({ get: async () => empty }) }) }),
        orderBy: () => ({ limit: () => ({ select: () => ({ get: async () => empty }) }) }),
        limit: () => ({ select: () => ({ get: async () => empty }) }),
      };
    }
    return { doc: () => ({ get: async () => ({ exists: false }) }) };
  },
  getAll: async (...refs: any[]) => {
    if (refs.some((r) => r?.__runId) && getAllFails) throw new Error("unavailable");
    return refs.map((r) => {
      const d = r?.__runId ? fullDocs.get(r.__runId) : undefined;
      return { id: r?.__runId ?? "x", exists: !!d, data: () => d };
    });
  },
};
jest.mock("@/lib/firebase/admin", () => ({ adminDb: mockAdminDb }));
jest.mock("@/lib/firestore/workspaces", () => ({ getWorkspace: async () => ({ status: "not_found" }) }));
jest.mock("@/lib/env", () => ({ WORKSPACES_ENABLED: true, ADMIN_EMAILS: "" }));

import { NextRequest } from "next/server";
import { GET } from "@/app/api/governance/queue/route";
import { bindLegacyReviewFields, legacyReviewedContent } from "@/lib/governance/legacyReviewBinding";

/**
 * Deterministic clock. The route lists only runs inside its rolling lookback window (Date.now()-relative), so the
 * fixture date and "now" are pinned together: one day apart, well inside the window and far from its boundary,
 * independent of the real calendar date. Only Date is faked; timers and microtasks stay real.
 */
const FIXTURE_CREATED_AT = new Date("2026-12-02T00:00:00Z");
const TEST_NOW = new Date(FIXTURE_CREATED_AT.getTime() + 24 * 60 * 60 * 1000);

const run = (id: string, summary: string, extra: Record<string, unknown> = {}) => ({
  userId: "owner-a",
  question: `Question ${id}`,
  status: "complete",
  governanceStatus: "needs_review",
  governanceReasons: ["r1"],
  createdAt: FIXTURE_CREATED_AT,
  synthesizedStructuredReport: { executiveSummary: summary, keyFindings: [{ claim: `${summary} finding` }] },
  ...extra,
});

beforeEach(() => {
  jest.useFakeTimers({
    now: TEST_NOW,
    doNotFake: ["hrtime", "nextTick", "performance", "queueMicrotask", "setImmediate", "clearImmediate", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  jest.clearAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  listed = [];
  fullDocs.clear();
  getAllFails = false;
  mockedResolveGovernanceRequestUser.mockResolvedValue({ ok: true, uid: "reviewer-uid", email: "reviewer@test.com" });
  mockedResolveVisibleUserIds.mockResolvedValue({ ok: true, visibleUserIds: null, isSupportAdmin: true, queueScope: "admin_global" });
});

afterEach(() => {
  jest.useRealTimers();
});

async function rows(): Promise<Record<string, any>> {
  const res = await GET(new NextRequest("http://localhost/api/governance/queue"));
  expect(res.status).toBe(200);
  const json = await res.json();
  return Object.fromEntries(json.runs.map((r: any) => [r.runId, r]));
}

it("a research row carries the reference of the full run it was built from", async () => {
  const doc = run("a", "Version one");
  listed = [{ id: "run-a", data: doc }];
  fullDocs.set("run-a", doc);
  const r = (await rows())["run-a"];
  expect(r.reviewContent).toEqual(legacyReviewedContent(doc));
  expect(r.reviewContent.digest).toMatch(/^[0-9a-f]{64}$/);
});

it("content that changed after the listing: the row shows the CURRENT version and carries ITS reference (shown = referenced)", async () => {
  const old = run("b", "Old version", { question: "Old question shown earlier" });
  listed = [{ id: "run-b", data: old }];
  const now = run("b", "New version", { question: "New question now" });
  fullDocs.set("run-b", now);
  const r = (await rows())["run-b"];
  expect(r.question).toBe("New question now");
  expect(r.reviewContent).toEqual(legacyReviewedContent(now));
  expect(r.reviewContent).not.toEqual(legacyReviewedContent(old));
});

it("a run deleted or re-owned since the listing is dropped from the page", async () => {
  listed = [{ id: "run-c", data: run("c", "x") }, { id: "run-d", data: run("d", "y") }];
  fullDocs.set("run-d", { ...run("d", "y"), userId: "someone-else" });
  const r = await rows();
  expect(r).not.toHaveProperty("run-c");
  expect(r).not.toHaveProperty("run-d");
});

it("if the full read fails, rows carry no reference (a decision on them is then refused), never a fabricated one", async () => {
  const doc = run("e", "x");
  listed = [{ id: "run-e", data: doc }];
  fullDocs.set("run-e", doc);
  getAllFails = true;
  const r = (await rows())["run-e"];
  expect(r.reviewContent).toBeNull();
});

it("an earlier decision on changed content is not attributed (binding content_changed); unbound decisions are marked", async () => {
  const base = run("f", "Reviewed version");
  const decided = { ...base, governanceReviewedBy: "rev-1", governanceReviewedAt: "2026-11-01T00:00:00.000Z", governanceReviewComment: "no", ...bindLegacyReviewFields(base) };
  const changed = { ...decided, synthesizedStructuredReport: { executiveSummary: "Changed", keyFindings: [] } };
  const unbound = { ...run("g", "u"), governanceReviewedBy: "rev-2", governanceReviewedAt: "2026-10-01T00:00:00.000Z" };
  listed = [{ id: "run-f", data: changed }, { id: "run-g", data: unbound }];
  fullDocs.set("run-f", changed);
  fullDocs.set("run-g", unbound);
  const r = await rows();
  expect(r["run-f"].reviewBinding).toBe("content_changed");
  expect(r["run-f"]).not.toHaveProperty("governanceReviewedBy");
  expect(r["run-f"]).not.toHaveProperty("governanceReviewComment");
  expect(r["run-g"].reviewBinding).toBe("unbound");
  expect(r["run-g"].governanceReviewedBy).toBe("rev-2");
});

it("a report that cannot take a decision carries no reference (unfinished, unsynthesized, adaptive, unrepresentable, or beyond the bound)", async () => {
  const docs: Record<string, Record<string, unknown>> = {
    "run-incomplete": run("i", "x", { status: "running" }),
    "run-unsynth": (() => { const d: Record<string, unknown> = run("u", "x"); delete d.synthesizedStructuredReport; return d; })(),
    "run-adaptive": run("ad", "x", { adaptiveOutput: { schemaId: "x" } }),
    // a value the canonical form cannot represent exactly still fails closed.
    "run-unrepresentable": run("un", "x", { questionContext: Object.create({ geo: true }) }),
    // beyond the legacy digest's computation bound (8 MiB) still fails closed.
    "run-beyond-bound": run("bb", "x", { question: "q".repeat(9 * 1024 * 1024) }),
    "run-ok": run("ok", "x"),
    // over Report Review's 900,000-byte snapshot limit, but a legacy decision stores only the digest: now decidable.
    "run-over-snapshot-limit": run("h", "x", { question: "q".repeat(1_000_000) }),
  };
  listed = Object.entries(docs).map(([id, data]) => ({ id, data }));
  for (const [id, d] of Object.entries(docs)) fullDocs.set(id, d);
  const r = await rows();
  for (const id of ["run-incomplete", "run-unsynth", "run-adaptive", "run-unrepresentable", "run-beyond-bound"]) expect([id, r[id].reviewContent]).toEqual([id, null]);
  expect(r["run-ok"].reviewContent).toEqual(legacyReviewedContent(docs["run-ok"]));
  expect(r["run-over-snapshot-limit"].reviewContent).toEqual(legacyReviewedContent(docs["run-over-snapshot-limit"]));
  expect(r["run-over-snapshot-limit"].reviewContent.digest).toMatch(/^[0-9a-f]{64}$/);
});

describe("queue DTO fields reviewContent / reviewBinding / governanceReasonsBinding — additive fields", () => {
  it("an older record with none of the new stored fields: typed, non-fabricated defaults (no binding recorded → unknown / none)", async () => {
    const doc = run("h", "Historical"); // no governanceMeta.evaluatedContent, no governanceReviewedContent, no supersession
    listed = [{ id: "run-h", data: doc }];
    fullDocs.set("run-h", doc);
    const r = (await rows())["run-h"];
    expect(r.reviewBinding).toBe("none");
    expect(r.governanceReasonsBinding).toBe("unknown");
    expect(r.reviewContent).toEqual(legacyReviewedContent(doc));
  });
  it("the fields carry only enums and a digest reference: no content, no reviewer, no governance metadata", async () => {
    const doc = run("i", "Private body text", { governanceMeta: { evaluationId: "ev-1", evaluatedContent: legacyReviewedContent(run("i", "Private body text")), scoreFamily: "f" } });
    listed = [{ id: "run-i", data: doc }];
    fullDocs.set("run-i", doc);
    const r = (await rows())["run-i"];
    expect(Object.keys(r.reviewContent).sort()).toEqual(["algorithm", "digest", "profile"]);
    expect(["none", "unbound", "current", "content_changed"]).toContain(r.reviewBinding);
    expect(["current", "earlier_version", "unknown"]).toContain(r.governanceReasonsBinding);
    expect(r.governanceReasonsBinding).toBe("current");
    expect(JSON.stringify([r.reviewContent, r.reviewBinding, r.governanceReasonsBinding])).not.toMatch(/Private body text|ev-1|evaluationId/);
    expect(r).not.toHaveProperty("governanceMeta");
  });
});

describe("governanceVersionState on research rows (the single classification)", () => {
  async function rowsAll(): Promise<Record<string, any>> {
    const res = await GET(new NextRequest("http://localhost/api/governance/queue?status=all"));
    expect(res.status).toBe(200);
    const json = await res.json();
    return Object.fromEntries(json.runs.map((r: any) => [r.runId, r]));
  }
  it("a verified automated approval, a historical human approval and a block are classified; a needs_review row carries none", async () => {
    const verified = run("v1", "Body", { governanceStatus: "approved" });
    (verified as Record<string, unknown>).governanceMeta = { evaluatedContent: legacyReviewedContent(verified) };
    const historicalHuman = run("v2", "Body", { governanceStatus: "approved", governanceReviewedBy: "rev-9", governanceReviewedAt: "2026-10-01T00:00:00.000Z" });
    const blocked = run("v3", "Body", { governanceStatus: "blocked" });
    const pending = run("v4", "Body", { governanceStatus: "needs_review" });
    listed = [{ id: "run-v1", data: verified }, { id: "run-v2", data: historicalHuman }, { id: "run-v3", data: blocked }, { id: "run-v4", data: pending }];
    for (const [id, d] of [["run-v1", verified], ["run-v2", historicalHuman], ["run-v3", blocked], ["run-v4", pending]] as const) fullDocs.set(id, d);
    const r = await rowsAll();
    expect(r["run-v1"].governanceVersionState).toBe("verified");
    expect(r["run-v2"].governanceVersionState).not.toBe("verified");
    expect(r["run-v3"].governanceVersionState).not.toBe("verified");
    expect(r["run-v4"]).not.toHaveProperty("governanceVersionState");
    expect(Object.keys(r).sort()).toEqual(["run-v1", "run-v2", "run-v3", "run-v4"]);
  });
  it("if the full read fails, rows carry no version state (the client shows them unverified), never a fabricated one", async () => {
    const doc = run("v5", "x", { governanceStatus: "approved" });
    (doc as Record<string, unknown>).governanceMeta = { evaluatedContent: legacyReviewedContent(doc) };
    listed = [{ id: "run-v5", data: doc }];
    fullDocs.set("run-v5", doc);
    getAllFails = true;
    const r = (await rowsAll())["run-v5"];
    expect(r).toBeDefined();
    expect(r).not.toHaveProperty("governanceVersionState");
  });
});
