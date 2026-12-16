/**
 * POST /api/governance/review — a research-run decision records the exact report content it was made on, and closes a
 * pending "new review required" state. Harness copied from workspaceIntegrity.spec.ts.
 */
import { installDeletionTombstoneCollection } from "@/lib/workspaces/__tests__/helpers/deletionTombstoneCollection";

const mockedResolveGovernanceRequestUser = jest.fn();
jest.mock("@/lib/governance/authCheck", () => ({
  resolveGovernanceRequestUser: (...args: any[]) => mockedResolveGovernanceRequestUser(...args),
}));
const mockedResolveVisibleUserIds = jest.fn();
jest.mock("@/lib/governance/governanceVisibleUserIds", () => ({
  resolveGovernanceVisibleUserIds: (...args: any[]) => mockedResolveVisibleUserIds(...args),
  runOwnerVisibleInGovernance: (visibleUserIds: string[] | null, ownerUid: string) =>
    visibleUserIds === null || visibleUserIds.includes(ownerUid),
  governanceQueuePlanForbiddenResponse: () => new Response(null, { status: 403 }),
}));
jest.mock("@/lib/governance/auditLog", () => ({ writeAuditEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/firestore/sanitizeForFirestore", () => ({ sanitizeForFirestore: (v: unknown) => v }));

const runDocs = new Map<string, Record<string, unknown>>();
function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    const b = out[k];
    const plain = (x: unknown) => typeof x === "object" && x !== null && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype;
    out[k] = plain(v) && plain(b) ? deepMerge(b as Record<string, unknown>, v as Record<string, unknown>) : v;
  }
  return out;
}
let beforeTransactionRead: (() => Promise<void> | void) | null = null;
/** Research deletion integrity: research-run audit rows and events are now created in guarded transactions. */
const createdDocs: Array<{ collection: string; data: unknown }> = [];
const mockAdminDb: any = {
  collection: (name: string) => ({
    doc: (id: string) => ({
      create: jest.fn().mockImplementation(async (data: unknown) => void createdDocs.push({ collection: name, data })),
      get: async () => {
        const data = runDocs.get(id);
        return { exists: !!data, data: () => data };
      },
      update: jest.fn().mockImplementation(async (fields: Record<string, unknown>) => {
        runDocs.set(id, { ...(runDocs.get(id) || {}), ...fields });
      }),
      // Firestore set-merge merges nested maps recursively (a shallow spread would wrongly drop nested history fields).
      set: jest.fn().mockImplementation(async (fields: Record<string, unknown>, opts?: { merge?: boolean }) => {
        const existing = opts?.merge ? runDocs.get(id) || {} : {};
        runDocs.set(id, opts?.merge ? deepMerge(existing, fields) : { ...fields });
      }),
      collection: (sub: string) => ({
        add: jest.fn().mockResolvedValue({ id: "event-id" }),
        doc: () => ({ create: async (data: unknown) => void createdDocs.push({ collection: `${name}/${id}/${sub}`, data }) }),
      }),
    }),
  }),
  // Buffered: writes apply only when the callback completes, as a committed transaction would.
  runTransaction: async (fn: (txn: unknown) => Promise<unknown>) => {
    // Lets a test change the run after the reviewer was shown it and before the decision transaction reads it.
    if (beforeTransactionRead) await beforeTransactionRead();
    const buffered: Array<() => Promise<unknown>> = [];
    const result = await fn({
      get: (ref: any) => ref.get(),
      set: (ref: any, data: unknown, opts?: unknown) => void buffered.push(() => ref.set(data, opts)),
      create: (ref: any, data: unknown) => void buffered.push(() => ref.create(data)),
    });
    for (const w of buffered) await w();
    return result;
  },
};
jest.mock("@/lib/firebase/admin", () => ({ adminDb: mockAdminDb }));
// Research deletion integrity: the deletion-tombstone collection every review transaction reads.
installDeletionTombstoneCollection(mockAdminDb);

const mockedGetWorkspace = jest.fn();
jest.mock("@/lib/firestore/workspaces", () => ({ getWorkspace: (...args: any[]) => mockedGetWorkspace(...args) }));
jest.mock("@/lib/env", () => ({ WORKSPACES_ENABLED: true }));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/governance/review/route";
import { legacyReviewBinding, legacyReviewedContent } from "@/lib/governance/legacyReviewBinding";
import { computeReportReviewContentFingerprint } from "@/lib/governance/reportReviewContent";

function validWorkspace(ownerUid: string, overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    id: `personal-${ownerUid}`,
    type: "personal",
    name: "Personal Workspace",
    ownerUserId: ownerUid,
    createdAt: "2026-08-14T00:00:00.000Z",
    updatedAt: "2026-08-14T00:00:00.000Z",
    ...overrides,
  };
}

/** The reference the queue showed for the run as it is now (or an explicit one). */
const SHOWN = Symbol("shown-now");
const OMIT = Symbol("omit");
function buildRequest(runId: string, collection = "runs", action = "approved", reviewedContent: unknown = SHOWN) {
  const ref =
    reviewedContent === SHOWN ? (collection === "runs" ? legacyReviewedContent(runDocs.get(runId)) : undefined) : reviewedContent === OMIT ? undefined : reviewedContent;
  return new NextRequest("http://localhost/api/governance/review", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // A block requires a comment.
    body: JSON.stringify({
      runId,
      collection,
      action,
      ...(action === "approved" ? {} : { comment: "Reason given." }),
      ...(ref === undefined ? {} : { reviewedContent: ref }),
    }),
  });
}

beforeEach(() => {
  runDocs.clear();
  createdDocs.length = 0;
  beforeTransactionRead = null;
  jest.clearAllMocks();
  mockedResolveGovernanceRequestUser.mockResolvedValue({ ok: true, uid: "reviewer-uid", email: "reviewer@test.com" });
  mockedResolveVisibleUserIds.mockResolvedValue({ ok: true, visibleUserIds: null });
  mockedGetWorkspace.mockImplementation(async () => ({ status: "not_found" }));
});

const REPORT = { executiveSummary: "The report the reviewer saw." };

describe("research-run decisions are bound to the reviewed content", () => {
  it.each(["approved", "blocked"])("%s records the content digest; the decision is then 'current'", async (action) => {
    runDocs.set("run-1", { userId: "owner-a", question: "q", status: "complete", synthesizedStructuredReport: REPORT, governanceStatus: "needs_review" });
    const expected = legacyReviewedContent(runDocs.get("run-1"))!;
    const res = await POST(buildRequest("run-1", "runs", action));
    expect(res.status).toBe(200);
    const stored = runDocs.get("run-1")!;
    expect(stored.governanceReviewedContent).toEqual(expected);
    expect(legacyReviewBinding(stored)).toBe("current");
    // Later different content is reported as changed, never as reviewed.
    expect(legacyReviewBinding({ ...stored, synthesizedStructuredReport: { executiveSummary: "Different." } })).toBe("content_changed");
  });
  it("a decision closes a pending new-review state", async () => {
    runDocs.set("run-2", { userId: "owner-a", question: "q", status: "complete", synthesizedStructuredReport: REPORT, governanceStatus: "needs_review", governanceReviewSuperseded: { pending: true, priorStatus: "approved" } });
    await POST(buildRequest("run-2", "runs", "approved"));
    expect((runDocs.get("run-2")!.governanceReviewSuperseded as Record<string, unknown>).pending).toBe(false);
    expect(legacyReviewBinding(runDocs.get("run-2"))).toBe("current");
  });
  it("verification decisions are unchanged (no content binding written)", async () => {
    runDocs.set("ver-1", { userId: "owner-a", claim: "q", governanceStatus: "needs_review" });
    await POST(buildRequest("ver-1", "verifications"));
    expect(runDocs.get("ver-1")).not.toHaveProperty("governanceReviewedContent");
  });
});

describe("the decision applies only to the report version the reviewer was shown", () => {
  const settled = () => ({ userId: "owner-a", question: "q", status: "complete", synthesizedStructuredReport: REPORT, governanceStatus: "needs_review" });
  const untouched = (id: string, before: Record<string, unknown>) => {
    expect(runDocs.get(id)).toEqual(before);
    expect(createdDocs).toHaveLength(0);
  };

  it.each([
    ["missing", OMIT],
    ["null", null],
    ["malformed digest", { profile: "rrc-v1/legacy-review", algorithm: "sha256", digest: "abc" }],
    ["wrong profile", { profile: "rrc-v1", algorithm: "sha256", digest: "a".repeat(64) }],
  ])("a research decision with a %s content reference is refused (400) with no write", async (_label, ref) => {
    runDocs.set("run-r", settled());
    const before = { ...runDocs.get("run-r")! };
    const res = await POST(buildRequest("run-r", "runs", "approved", ref));
    expect(res.status).toBe(400);
    expect((await res.json()).error.fields).toHaveProperty("reviewedContent");
    untouched("run-r", before);
  });

  it("a stale reference (a different report version) is refused 409 content_changed; no later version is substituted", async () => {
    runDocs.set("run-s", settled());
    const stale = legacyReviewedContent({ ...settled(), synthesizedStructuredReport: { executiveSummary: "What the reviewer saw earlier." } });
    const before = { ...runDocs.get("run-s")! };
    const res = await POST(buildRequest("run-s", "runs", "blocked", stale));
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("content_changed");
    untouched("run-s", before);
  });

  it("content changed between viewing and the decision transaction → 409, no decision recorded", async () => {
    runDocs.set("run-t", settled());
    const shown = legacyReviewedContent(runDocs.get("run-t"));
    beforeTransactionRead = () => {
      runDocs.set("run-t", { ...runDocs.get("run-t")!, synthesizedStructuredReport: { executiveSummary: "Changed after viewing." } });
    };
    const res = await POST(buildRequest("run-t", "runs", "approved", shown));
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("content_changed");
    expect(runDocs.get("run-t")).not.toHaveProperty("governanceReviewedBy");
    expect(runDocs.get("run-t")!.governanceStatus).toBe("needs_review");
    expect(createdDocs).toHaveLength(0);
  });

  it("governance-state changes that are not report content do not invalidate the reference", async () => {
    runDocs.set("run-g", settled());
    const shown = legacyReviewedContent(runDocs.get("run-g"));
    beforeTransactionRead = () => {
      runDocs.set("run-g", { ...runDocs.get("run-g")!, governanceReasons: ["re-evaluated"], projectId: "p-2" });
    };
    const res = await POST(buildRequest("run-g", "runs", "approved", shown));
    expect(res.status).toBe(200);
    expect(runDocs.get("run-g")!.governanceReviewedContent).toEqual(shown);
  });

  it.each([
    ["still executing", { status: "running" }],
    ["finished with an error", { status: "error" }],
    ["no stored synthesis", { synthesizedStructuredReport: undefined }],
    ["a Milestone-2 adaptive run (adaptiveOutput)", { adaptiveOutput: { v: 1 } }],
    ["a Milestone-2 adaptive run (governanceRecord)", { governanceRecord: { v: 1 } }],
  ])("a run that is %s takes no legacy decision (409 not_reviewable, no write)", async (_label, patch) => {
    const doc: Record<string, unknown> = { ...settled(), ...patch };
    for (const k of Object.keys(doc)) if (doc[k] === undefined) delete doc[k];
    runDocs.set("run-n", doc);
    const before = { ...runDocs.get("run-n")! };
    const res = await POST(buildRequest("run-n", "runs", "approved"));
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("not_reviewable");
    untouched("run-n", before);
  });

  it("a legacy-active adaptive schema run (legacyAdaptiveOutput only) remains reviewable", async () => {
    runDocs.set("run-p", { ...settled(), legacyAdaptiveOutput: { schemaId: "procedural" } });
    const res = await POST(buildRequest("run-p", "runs", "approved"));
    expect(res.status).toBe(200);
  });

  it("verification decisions need no content reference (unchanged)", async () => {
    runDocs.set("ver-2", { userId: "owner-a", claim: "q", governanceStatus: "needs_review" });
    const res = await POST(buildRequest("ver-2", "verifications", "approved", OMIT));
    expect(res.status).toBe(200);
  });
});

describe("changes requested on a report awaiting review (incl. a revised version)", () => {
  const pending = () => ({ userId: "owner-a", question: "q", status: "complete", synthesizedStructuredReport: REPORT, governanceStatus: "needs_review" });

  it("changes can be requested on an automatically flagged report (needs_review → needs_review with a recorded decision)", async () => {
    runDocs.set("run-c1", pending());
    const res = await POST(buildRequest("run-c1", "runs", "changes_requested"));
    expect(res.status).toBe(200);
    const stored = runDocs.get("run-c1")!;
    expect(stored.governanceStatus).toBe("needs_review");
    expect(stored.governanceReviewedBy).toBe("reviewer-uid");
    expect(stored.governanceReviewComment).toBe("Reason given.");
    expect(legacyReviewBinding(stored)).toBe("current");
  });

  it("changes can be requested on a revised version; that closes its pending new-review state", async () => {
    runDocs.set("run-c2", { ...pending(), governanceReviewSuperseded: { pending: true, reason: "revision_submitted", priorStatus: "needs_review" } });
    const res = await POST(buildRequest("run-c2", "runs", "changes_requested"));
    expect(res.status).toBe(200);
    expect((runDocs.get("run-c2")!.governanceReviewSuperseded as Record<string, unknown>).pending).toBe(false);
  });

  it("a decision recorded by someone else after this request read the run → 409 conflict, nothing overwritten", async () => {
    runDocs.set("run-c3", pending());
    const shown = legacyReviewedContent(runDocs.get("run-c3"));
    beforeTransactionRead = () => {
      runDocs.set("run-c3", { ...runDocs.get("run-c3")!, governanceReviewedBy: "other-reviewer", governanceReviewedAt: "2026-12-03T00:00:00.000Z", governanceReviewComment: "theirs" });
    };
    const res = await POST(buildRequest("run-c3", "runs", "changes_requested", shown));
    expect(res.status).toBe(409);
    expect(runDocs.get("run-c3")!.governanceReviewedBy).toBe("other-reviewer");
    expect(runDocs.get("run-c3")!.governanceReviewComment).toBe("theirs");
    expect(createdDocs).toHaveLength(0);
  });

  it("approving a report already approved is still refused (unchanged)", async () => {
    runDocs.set("run-c4", { ...pending(), governanceStatus: "approved" });
    expect((await POST(buildRequest("run-c4", "runs", "approved"))).status).toBe(400);
  });
});

describe("no reviewer decides on their own run", () => {
  it.each(["approved", "blocked"] as const)("%s by the run's owner (even with global governance visibility) is refused 403 with no write", async (action) => {
    runDocs.set("run-own", { userId: "reviewer-uid", question: "q", status: "complete", synthesizedStructuredReport: REPORT, governanceStatus: action === "approved" ? "blocked" : "needs_review" });
    const before = { ...runDocs.get("run-own")! };
    const res = await POST(buildRequest("run-own", "runs", action));
    expect(res.status).toBe(403);
    expect(runDocs.get("run-own")).toEqual(before);
    expect(createdDocs).toHaveLength(0);
  });
});

it("a new decision closes a pending supersession WITHOUT erasing the prior-decision history (Firestore nested merge)", async () => {
  const prior = { pending: true, reason: "revision_submitted", priorStatus: "needs_review", priorReviewedBy: "reviewer-0", priorReviewComment: "please fix" };
  runDocs.set("run-h", { userId: "owner-a", question: "q", status: "complete", synthesizedStructuredReport: REPORT, governanceStatus: "needs_review", governanceReviewSuperseded: prior });
  expect((await POST(buildRequest("run-h", "runs", "approved"))).status).toBe(200);
  expect(runDocs.get("run-h")!.governanceReviewSuperseded).toEqual({ ...prior, pending: false });
});

describe("reports over Report Review's 900 KB snapshot limit are bound to their exact content (no override)", () => {
  const big = (summary: string) => ({ userId: "owner-a", question: "q".repeat(1_000_000), status: "complete", synthesizedStructuredReport: { executiveSummary: summary }, governanceStatus: "needs_review" });
  it("a decision on an oversized report records its exact digest; the decision is current", async () => {
    runDocs.set("run-big", big("v1"));
    const res = await POST(buildRequest("run-big", "runs", "approved"));
    expect(res.status).toBe(200);
    const stored = runDocs.get("run-big")!;
    expect(stored.governanceReviewedContent).toEqual(legacyReviewedContent(big("v1")));
    expect(legacyReviewBinding(stored)).toBe("current");
  });
  it("oversized content changed between display and decision → 409 content_changed, nothing recorded", async () => {
    runDocs.set("run-big2", big("v1"));
    const shown = legacyReviewedContent(runDocs.get("run-big2"));
    beforeTransactionRead = () => { runDocs.set("run-big2", big("v2")); };
    const res = await POST(buildRequest("run-big2", "runs", "approved", shown));
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("content_changed");
    expect(runDocs.get("run-big2")).not.toHaveProperty("governanceReviewedBy");
    expect(createdDocs).toHaveLength(0);
  });
  it.each([
    ["an unrepresentable value", () => ({ ...big("v1"), question: "q", questionContext: Object.create({ geo: true }) })],
    ["content beyond the legacy bound", () => ({ ...big("v1"), question: "q".repeat(9 * 1024 * 1024) })],
  ])("%s: still refused as content_unverifiable (no digest invented, no decision recorded) — even a block is never lowered", async (_n, make) => {
    runDocs.set("run-x", { ...make(), governanceStatus: "blocked" });
    // The strongest claim a client could make: the digest an UNBOUNDED computation gives (if one exists). Without the
    // server's bound this claim would match; with it, the content is unverifiable — never content_changed.
    const unbounded = computeReportReviewContentFingerprint(runDocs.get("run-x"), { maxBytes: Number.MAX_SAFE_INTEGER });
    const claimed = { profile: "rrc-v1/legacy-review", algorithm: "sha256", digest: unbounded.ok ? unbounded.fingerprint.digest : "a".repeat(64) };
    const res = await POST(buildRequest("run-x", "runs", "approved", claimed));
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("content_unverifiable");
    expect(runDocs.get("run-x")!.governanceStatus).toBe("blocked");
    expect(runDocs.get("run-x")).not.toHaveProperty("governanceReviewedBy");
    expect(createdDocs).toHaveLength(0);
  });
  it("own-run restriction still applies to oversized reports", async () => {
    runDocs.set("run-own", { ...big("v1"), userId: "reviewer-uid" });
    const res = await POST(buildRequest("run-own", "runs", "approved"));
    expect(res.status).toBe(403);
    expect(runDocs.get("run-own")).not.toHaveProperty("governanceReviewedBy");
  });
});

it("a human decision closes a pending AUTOMATED supersession (current state unambiguous; its history kept)", async () => {
  runDocs.set("run-auto", {
    userId: "owner-a", question: "q", status: "complete", synthesizedStructuredReport: REPORT, governanceStatus: "needs_review",
    governanceMeta: { policyVersion: 3, automatedSuperseded: { pending: true, priorStatus: "approved", priorEvaluationId: "ev-1", reason: "content_regenerated" } },
  });
  const res = await POST(buildRequest("run-auto", "runs", "approved"));
  expect(res.status).toBe(200);
  const meta = runDocs.get("run-auto")!.governanceMeta as Record<string, any>;
  expect(meta.automatedSuperseded).toEqual({ pending: false, resolvedBy: "human_decision", priorStatus: "approved", priorEvaluationId: "ev-1", reason: "content_regenerated" });
  expect(meta.policyVersion).toBe(3);
});
