/**
 * Review decisions and synthesis (route level). A stored report that carries a human governance decision is returned as
 * stored; it is replaced only through a server-verified SYSTEM_ADMIN forced regeneration, which supersedes the decision.
 * Harness follows serverAuthoritativeInputs.spec.ts (fake Firestore, mocked model client).
 */
import { installDeletionTombstoneCollection } from "@/lib/workspaces/__tests__/helpers/deletionTombstoneCollection";
jest.mock("@/lib/env", () => ({ OPENAI_API_KEY: "test-key", ANTHROPIC_API_KEY: "test-key" }));
jest.mock("@/lib/firebase/auth-helpers", () => ({ verifySessionCookie: jest.fn().mockResolvedValue({ uid: "test-uid" }) }));
jest.mock("@/lib/firebase/auth", () => ({ verifyIdToken: jest.fn() }));
jest.mock("@/lib/security/rateLimit", () => ({
  checkRateLimit: jest.fn().mockResolvedValue({ allowed: true, remaining: 19, resetAt: new Date() }),
}));

const runDocs = new Map<string, Record<string, unknown>>();
const runWrites: Array<{ id: string; fields: Record<string, unknown> }> = [];
const eventWrites: Array<Record<string, unknown>> = [];
let failTransactions = false;
let mockReadNo = 0;
const mockRunReads: Array<{ data: Record<string, unknown> | undefined; updateTime: unknown }> = [];
const mockAdminDb = {
  runTransaction: async (fn: (tx: any) => Promise<unknown>) => {
    if (failTransactions) throw Object.assign(new Error("aborted"), { code: 10 });
    const buffered: Array<() => Promise<unknown>> = [];
    const result = await fn({
      get: (ref: any) => ref.get(),
      update: (ref: any, f: unknown) => void buffered.push(() => ref.update(f)),
      set: (ref: any, f: unknown, o?: unknown) => void buffered.push(() => ref.set(f, o)),
      create: (ref: any, f: unknown) => void buffered.push(() => (ref.create ? ref.create(f) : ref.set(f))),
    });
    for (const w of buffered) await w();
    return result;
  },
  collection: (name: string) => ({
    doc: (id: string) => ({
      get: jest.fn().mockImplementation(async () => {
        if (name === "users") return { exists: true, data: () => ({ email: "user@example.com" }) };
        const data = runDocs.get(id);
        // each read carries its own update-time object, so the test can tell WHICH read the route passed on.
        const updateTime = { readNo: ++mockReadNo, isEqual: () => false };
        if (name === "runs") mockRunReads.push({ data: data ? structuredClone(data) : undefined, updateTime });
        return { exists: !!data, data: () => (data ? structuredClone(data) : undefined), updateTime };
      }),
      update: jest.fn().mockImplementation(async (fields: Record<string, unknown>) => {
        if (name === "runs") runWrites.push({ id, fields });
        const next: Record<string, unknown> = { ...(runDocs.get(id) || {}) };
        for (const [k, v] of Object.entries(fields)) {
          if (v && typeof v === "object" && (v as { constructor?: { name?: string } }).constructor?.name?.includes("DeleteTransform")) delete next[k];
          else next[k] = v;
        }
        runDocs.set(id, next);
      }),
      set: jest.fn().mockImplementation(async (fields: Record<string, unknown>, opts?: { merge?: boolean }) => {
        if (name === "runs") runWrites.push({ id, fields });
        runDocs.set(id, { ...(opts?.merge ? runDocs.get(id) || {} : {}), ...fields });
      }),
      collection: () => ({
        add: jest.fn().mockResolvedValue({ id: "event-id" }),
        doc: () => ({ create: async (f: Record<string, unknown>) => void eventWrites.push(f), set: async (f: Record<string, unknown>) => void eventWrites.push(f) }),
      }),
    }),
  }),
};
jest.mock("@/lib/firebase/admin", () => ({ adminDb: mockAdminDb }));
installDeletionTombstoneCollection(mockAdminDb);
jest.mock("@/lib/workspaces/runWorkspaceIntegrity", () => ({
  validateRunWorkspaceAssociation: jest.fn(async () => ({ classification: "legacy" })),
}));
const mockedEvaluate = jest.fn().mockResolvedValue({ governanceStatus: "approved" });
jest.mock("@/lib/governance/evaluateAndStore", () => ({ evaluateAndStoreGovernance: (...a: unknown[]) => mockedEvaluate(...a) }));
const mockedTeamPipeline = jest.fn().mockResolvedValue({});
jest.mock("@/lib/governance/teamGovernancePipeline", () => ({
  ...jest.requireActual("@/lib/governance/teamGovernancePipeline"),
  applyTeamGovernancePipeline: (...a: unknown[]) => mockedTeamPipeline(...a),
}));
let mockPrivilegedOk = false;
let mockPrivilegedUid = "test-uid";
const mockedPrivileged = jest.fn(async () => (mockPrivilegedOk ? { ok: true, actor: { uid: mockPrivilegedUid } } : { ok: false, status: 403 }));
jest.mock("@/lib/admin/privilegedAccess", () => ({ requirePrivilegedAccess: (...a: unknown[]) => mockedPrivileged(...(a as [])) }));

const NEW_SYNTHESIS = {
  executiveSummary: "New synthesis.",
  keyFindings: [{ claim: "New claim.", confidence: "Medium", evidenceRefs: [], modelsSupporting: ["chatgpt", "claude"] }],
  disagreements: [],
  biasAndBlindSpots: [],
  openQuestions: [],
  methodology: "Cross-model comparison.",
};
let duringGeneration: (() => void) | null = null;
const mockCreate = jest.fn().mockImplementation(async () => {
  duringGeneration?.();
  return { choices: [{ message: { content: JSON.stringify(NEW_SYNTHESIS) } }] };
});
jest.mock("openai", () => jest.fn().mockImplementation(() => ({ chat: { completions: { create: (...a: unknown[]) => mockCreate(...a) } } })));
jest.mock("@anthropic-ai/sdk", () => jest.fn().mockImplementation(() => ({ messages: { create: jest.fn() } })));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/synthesize-panel/route";
import { bindLegacyReviewFields, legacyReviewBinding, legacyReviewedContent } from "@/lib/governance/legacyReviewBinding";

const STORED_REPORT = { executiveSummary: "Reviewed synthesis.", keyFindings: [], disagreements: [], biasAndBlindSpots: [], openQuestions: [], methodology: "m" };
const PER_MODEL = [
  { modelId: "chatgpt", status: "ok", rawTextTruncated: "Alpha text that is long enough to be a usable model response for synthesis purposes here." },
  { modelId: "claude", status: "ok", rawTextTruncated: "Bravo text that is long enough to be a usable model response for synthesis purposes here." },
];
function persistRun(extra: Record<string, unknown> = {}) {
  runDocs.set("run-1", { userId: "test-uid", question: "Q?", runDocument: { question: "Q?", perModel: PER_MODEL }, ...extra });
}
/** A stored report whose input hash differs from the current computation. */
function persistReviewed(status: "approved" | "blocked" | "needs_review") {
  const base = { userId: "test-uid", question: "Q?", runDocument: { question: "Q?", perModel: PER_MODEL }, synthesizedStructuredReport: STORED_REPORT, schemaVersion: 1, synthesisInputHash: "stale-hash" };
  runDocs.set("run-1", { ...base, governanceStatus: status, governanceReviewedBy: "reviewer-1", governanceReviewedAt: "2026-11-01T00:00:00.000Z", governanceReviewComment: "ok", ...bindLegacyReviewFields(base) });
}
function post(body: Record<string, unknown> = {}, query = "") {
  return POST(new NextRequest(`http://localhost/api/synthesize-panel${query}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
    runId: "run-1",
    // Syntactically validated, then ignored (the persisted run is authoritative).
    question: "Q?",
    results: [
      { modelId: "chatgpt", text: "client text a", status: "ok" },
      { modelId: "claude", text: "client text b", status: "ok" },
    ],
    ...body,
  }) }));
}
const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  runDocs.clear();
  runWrites.length = 0;
  eventWrites.length = 0;
  mockCreate.mockClear();
  mockedEvaluate.mockClear();
  mockedTeamPipeline.mockClear();
  mockedPrivileged.mockClear();
  mockPrivilegedOk = false;
  mockPrivilegedUid = "test-uid";
  failTransactions = false;
  duringGeneration = null;
  process.env = { ...ORIGINAL_ENV };
});
afterAll(() => {
  process.env = ORIGINAL_ENV;
});

describe.each(["approved", "blocked"] as const)("a stored report with a human %s decision", (status) => {
  it("is returned as stored on a regular request with a changed input hash: no model call, no write, no evaluation, no projection", async () => {
    persistReviewed(status);
    const res = await post();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.report).toEqual(STORED_REPORT);
    expect(body.reviewHeld).toBe(true);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(runWrites).toEqual([]);
    expect(mockedEvaluate).not.toHaveBeenCalled();
    expect(mockedTeamPipeline).not.toHaveBeenCalled();
    expect(runDocs.get("run-1")!.governanceStatus).toBe(status);
    expect(legacyReviewBinding(runDocs.get("run-1"))).toBe("current");
  });
  it("forceRegenerate from a non-admin is ignored even with debug / non-production environment flags", async () => {
    persistReviewed(status);
    (process.env as Record<string, string>).NEXT_PUBLIC_DEBUG = "true";
    (process.env as Record<string, string>).NODE_ENV = "development";
    const res = await post({ forceRegenerate: true }, "?forceRegenerate=true");
    expect(mockedPrivileged).toHaveBeenCalled();
    expect((await res.json()).report).toEqual(STORED_REPORT);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(runWrites).toEqual([]);
    expect(runDocs.get("run-1")!.governanceStatus).toBe(status);
  });
  it("a SYSTEM_ADMIN forced regeneration writes new content and supersedes the decision (never inherits it)", async () => {
    persistReviewed(status);
    mockPrivilegedOk = true;
    const res = await post({ forceRegenerate: true });
    expect(res.status).toBe(200);
    const stored = runDocs.get("run-1")!;
    expect(stored.synthesizedStructuredReport).not.toEqual(STORED_REPORT);
    // An approval returns to review; a block is never lowered, even by a forced (owner-only) regeneration.
    expect(stored.governanceStatus).toBe(status === "blocked" ? "blocked" : "needs_review");
    expect(stored.governanceReviewedBy).toBeUndefined();
    expect(stored.governanceReviewSuperseded).toMatchObject({ pending: true, priorStatus: status, priorReviewedBy: "reviewer-1" });
    expect(eventWrites.some((e) => e.action === "review_superseded")).toBe(true);
    expect(legacyReviewBinding(stored)).toBe("content_changed");
  });
});

it("a privileged principal other than the authorized requester cannot force regeneration", async () => {
  persistReviewed("blocked");
  mockPrivilegedOk = true;
  mockPrivilegedUid = "some-other-admin";
  const res = await post({ forceRegenerate: true });
  expect((await res.json()).report).toEqual(STORED_REPORT);
  expect(mockCreate).not.toHaveBeenCalled();
  expect(runDocs.get("run-1")!.governanceStatus).toBe("blocked");
});

it("without a human decision a changed input hash regenerates exactly as before", async () => {
  persistRun({ synthesizedStructuredReport: STORED_REPORT, schemaVersion: 1, synthesisInputHash: "stale-hash" });
  const res = await post();
  expect(res.status).toBe(200);
  expect(mockCreate).toHaveBeenCalled();
  expect(runDocs.get("run-1")!.synthesizedStructuredReport).not.toEqual(STORED_REPORT);
  expect(mockedEvaluate).toHaveBeenCalled();
});

it("the evaluation is given the revision of the exact read its input came from (digest AND update time of that read)", async () => {
  persistRun({ synthesizedStructuredReport: STORED_REPORT, schemaVersion: 1, synthesisInputHash: "stale-hash" });
  mockRunReads.length = 0;
  await post();
  const arg = mockedEvaluate.mock.calls[0][0] as { evaluatedContent: unknown; evaluatedUpdateTime: unknown };
  const source = mockRunReads.find((r) => r.updateTime === arg.evaluatedUpdateTime);
  expect(source).toBeDefined();
  expect(arg.evaluatedContent).toEqual(legacyReviewedContent(source!.data!));
  // That read is the post-store one: it already holds the new report.
  expect(source!.data!.synthesizedStructuredReport).not.toEqual(STORED_REPORT);
});

it("a decision committed while a first synthesis is being generated makes the store hold (no overwrite, no evaluation)", async () => {
  persistRun({ synthesizedStructuredReport: STORED_REPORT, schemaVersion: 1, synthesisInputHash: "stale-hash" });
  duringGeneration = () => {
    const cur = runDocs.get("run-1")!;
    runDocs.set("run-1", { ...cur, governanceStatus: "blocked", governanceReviewedBy: "reviewer-1", governanceReviewedAt: "2026-11-02T00:00:00.000Z", ...bindLegacyReviewFields(cur) });
  };
  const res = await post();
  const body = await res.json();
  expect(mockCreate).toHaveBeenCalled();
  expect(body.report).toEqual(STORED_REPORT);
  expect(body.reviewHeld).toBe(true);
  expect(runDocs.get("run-1")!.synthesizedStructuredReport).toEqual(STORED_REPORT);
  expect(runDocs.get("run-1")!.governanceStatus).toBe("blocked");
  expect(mockedEvaluate).not.toHaveBeenCalled();
  expect(mockedTeamPipeline).not.toHaveBeenCalled();
});

describe("a failed store never shows unstored content next to a human decision", () => {
  it("decided run with a stored report: the stored report is returned", async () => {
    persistRun({ synthesizedStructuredReport: STORED_REPORT, schemaVersion: 1, synthesisInputHash: "stale-hash" });
    duringGeneration = () => {
      const cur = runDocs.get("run-1")!;
      runDocs.set("run-1", { ...cur, governanceStatus: "approved", governanceReviewedBy: "reviewer-1", governanceReviewedAt: "2026-11-02T00:00:00.000Z", ...bindLegacyReviewFields(cur) });
      failTransactions = true;
    };
    const body = await (await post()).json();
    expect(body.report).toEqual(STORED_REPORT);
    expect(body.reviewHeld).toBe(true);
  });
  it("decided run with no stored report: an error, never the unstored report", async () => {
    persistRun();
    duringGeneration = () => {
      const cur = runDocs.get("run-1")!;
      runDocs.set("run-1", { ...cur, governanceStatus: "approved", governanceReviewedBy: "reviewer-1", governanceReviewedAt: "2026-11-02T00:00:00.000Z" });
      failTransactions = true;
    };
    const res = await post();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body).not.toHaveProperty("report");
  });
  it("undecided run: a failed store still returns the new report (unchanged behaviour)", async () => {
    persistRun();
    duringGeneration = () => {
      failTransactions = true;
    };
    const res = await post();
    expect(res.status).toBe(200);
    expect((await res.json()).report).toBeTruthy();
  });
});

it("adaptive runs are still refused by legacy synthesis (409, no write)", async () => {
  persistRun({ adaptiveOutput: { not: "parseable" } });
  const res = await post();
  expect(res.status).toBe(409);
  expect(runWrites).toEqual([]);
  expect(mockCreate).not.toHaveBeenCalled();
});

describe("changes requested → the owner submits a revised version explicitly", () => {
  it("submitRevision on a changes-requested report generates a new version that supersedes the decision and needs a new review", async () => {
    persistReviewed("needs_review");
    const res = await post({ submitRevision: true });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(mockCreate).toHaveBeenCalled();
    expect(body.report).not.toEqual(STORED_REPORT);
    const stored = runDocs.get("run-1")!;
    expect(stored.synthesizedStructuredReport).not.toEqual(STORED_REPORT);
    expect(stored.governanceStatus).toBe("needs_review");
    expect(stored.governanceReviewedBy).toBeUndefined();
    expect(stored.governanceReviewSuperseded).toMatchObject({ pending: true, reason: "revision_submitted", priorStatus: "needs_review", priorReviewedBy: "reviewer-1", priorReviewComment: "ok" });
    expect(eventWrites.some((e) => e.action === "review_superseded" && e.reason === "revision_submitted")).toBe(true);
    expect(legacyReviewBinding(stored)).toBe("content_changed");
  });

  it("without submitRevision, a changes-requested report is returned as stored (no silent replacement)", async () => {
    persistReviewed("needs_review");
    const body = await (await post()).json();
    expect(body.report).toEqual(STORED_REPORT);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it.each(["approved", "blocked"] as const)("submitRevision over a %s decision is refused (409) before any model call or write", async (status) => {
    persistReviewed(status);
    const before = { ...runDocs.get("run-1")! };
    const res = await post({ submitRevision: true });
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("revision_not_requested");
    expect(mockCreate).not.toHaveBeenCalled();
    expect(runDocs.get("run-1")).toEqual(before);
  });

  it("submitRevision with no human decision is refused (409)", async () => {
    persistRun({ synthesizedStructuredReport: STORED_REPORT, schemaVersion: 1, synthesisInputHash: "stale-hash", governanceStatus: "needs_review" });
    const res = await post({ submitRevision: true });
    expect(res.status).toBe(409);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("an approval recorded while the revision is generated: the revision is not saved (409 review_changed), the approval stands", async () => {
    persistReviewed("needs_review");
    duringGeneration = () => {
      const cur = runDocs.get("run-1")!;
      runDocs.set("run-1", { ...cur, governanceStatus: "approved", governanceReviewedBy: "reviewer-2", governanceReviewedAt: "2026-12-03T00:00:00.000Z", ...bindLegacyReviewFields(cur) });
    };
    const res = await post({ submitRevision: true });
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("review_changed");
    const stored = runDocs.get("run-1")!;
    expect(stored.synthesizedStructuredReport).toEqual(STORED_REPORT);
    expect(stored.governanceStatus).toBe("approved");
    expect(legacyReviewBinding(stored)).toBe("current");
    expect(mockedEvaluate).not.toHaveBeenCalled();
  });

  it("a failed store during a revision is reported as not saved (503), never as a reviewer decision", async () => {
    persistReviewed("needs_review");
    failTransactions = true;
    const res = await post({ submitRevision: true });
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("synthesis_not_stored");
  });
});

it("a forced regeneration started while another synthesis is in flight runs its own generation (never answered by the other request)", async () => {
  persistRun({ synthesizedStructuredReport: STORED_REPORT, schemaVersion: 1, synthesisInputHash: "stale-hash" });
  mockPrivilegedOk = true;
  let second: Promise<Response> | null = null;
  duringGeneration = () => {
    if (second) return;
    duringGeneration = null;
    second = post({ forceRegenerate: true });
  };
  const first = await post();
  expect(first.status).toBe(200);
  const res = await second!;
  expect(res.status).toBe(200);
  // Two generations: the forced request did not join the regular one's in-flight promise.
  expect(mockCreate).toHaveBeenCalledTimes(2);
});

it("an UNPRIVILEGED forceRegenerate flag does not buy a separate generation (joins the in-flight one)", async () => {
  persistRun({ synthesizedStructuredReport: STORED_REPORT, schemaVersion: 1, synthesisInputHash: "stale-hash" });
  mockPrivilegedOk = false;
  let second: Promise<Response> | null = null;
  // Hold the first generation open, so a request that wrongly ran separately would reach its own model call (and not a
  // cache hit on the first request's stored result).
  mockCreate.mockImplementationOnce(async () => {
    second = post({ forceRegenerate: true });
    await new Promise((r) => setTimeout(r, 400));
    return { choices: [{ message: { content: JSON.stringify(NEW_SYNTHESIS) } }] };
  });
  await post();
  await second!;
  expect(mockCreate).toHaveBeenCalledTimes(1);
});
