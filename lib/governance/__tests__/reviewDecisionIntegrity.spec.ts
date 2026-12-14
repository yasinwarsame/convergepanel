/**
 * Review decisions stay bound to the report content they were made on (research runs, legacy governance path).
 *
 * Invariants:
 *   I1  Automated policy evaluation never replaces a recorded human decision, nor a pending "new review required" state.
 *   I2  Stored content that carries a human decision is not replaced by a regular synthesis store; replacement requires
 *       `forced` (server-verified SYSTEM_ADMIN) and supersedes the decision in the same transaction.
 *   I3  New content never inherits an earlier decision; the earlier decision is kept verbatim as history.
 *   I4  The checks hold when another writer commits between a transaction's reads and its commit.
 * Runs on the shared transactional fake (version-checked commits, retried on conflict). The emulator spec proves the same
 * with real Firestore transactions.
 */
import { FakeTransactionalFirestore } from "@/lib/workspaces/__tests__/helpers/fakeTransactionalFirestore";
import { installDeletionTombstoneCollection } from "@/lib/workspaces/__tests__/helpers/deletionTombstoneCollection";

const db = new FakeTransactionalFirestore();
installDeletionTombstoneCollection(db as unknown as Record<string, unknown>);
const DELETED = Symbol.for("test.fieldDelete");
jest.mock("firebase-admin/firestore", () => {
  // Keep the real FieldValue class (sanitizers check `instanceof FieldValue`); only its delete sentinel is observable here.
  const actual = jest.requireActual("firebase-admin/firestore");
  actual.FieldValue.delete = () => Symbol.for("test.fieldDelete");
  return actual;
});
jest.mock("@/lib/firebase/admin", () => ({
  get adminDb() {
    return db;
  },
}));
jest.mock("@/lib/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("@/lib/admin/entitlements", () => ({ getEffectiveEntitlements: jest.fn(async () => ({ planId: "pro" })) }));
jest.mock("@/lib/governance/governancePolicyStore", () => ({ loadGovernancePolicy: jest.fn(async () => ({ policyVersion: 3 })) }));
let mockEvaluated: "approved" | "needs_review" | "blocked" = "approved";
jest.mock("@/lib/governance/evaluateGovernance", () => ({
  evaluateGovernance: () => ({ status: mockEvaluated, reasons: ["r"], meta: { scoreFamily: "f", scoreThresholdsInEffect: {} } }),
}));

import {
  bindLegacyReviewFields,
  hasLegacyHumanDecision,
  legacyReviewBinding,
  legacyReviewedContent,
  supersedeLegacyReviewPatch,
  isLegacyRevisionRequested,
  checkReviewedContentClaim,
  legacyDecisionEligibility,
} from "@/lib/governance/legacyReviewBinding";
import { mergeRunContentRespectingReview, storeSynthesisRespectingReview } from "@/lib/governance/storeSynthesisRespectingReview";

function loadEvaluate(): typeof import("@/lib/governance/evaluateAndStore") {
  let mod: typeof import("@/lib/governance/evaluateAndStore") | undefined;
  jest.isolateModules(() => {
    mod = require("@/lib/governance/evaluateAndStore");
  });
  return mod!;
}
const INPUT = { consensusScore: 80, evidenceQuality: "strong", question: "q", runType: "research" } as never;
const REPORT_V1 = { executiveSummary: "v1", keyFindings: [{ claim: "A" }] };
const REPORT_V2 = { executiveSummary: "v2", keyFindings: [{ claim: "B" }] };

function baseRun(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { userId: "owner", question: "q", synthesizedStructuredReport: REPORT_V1, schemaVersion: 1, synthesisInputHash: "h-old", ...extra };
}
/** A run with a recorded human decision bound to its current content (as the review route now records it). */
function decidedRun(status: "approved" | "blocked" | "needs_review", extra: Record<string, unknown> = {}) {
  const r = baseRun(extra);
  return { ...r, governanceStatus: status, governanceReviewedBy: "reviewer-1", governanceReviewedAt: "2026-11-01T00:00:00.000Z", governanceReviewComment: "looked at it", ...bindLegacyReviewFields(r) };
}
const run = () => db.read("runs/r1")!;
const events = () => db.writeLog.filter((w) => w.path.startsWith("runs/r1/governanceEvents/")).map((w) => w.data);

let consoleError: jest.SpyInstance;
beforeEach(() => {
  consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  db.docs.clear();
  db.hooks = {};
  db.writeLog = [];
  mockEvaluated = "approved";
});

afterEach(() => {
  // evaluateAndStoreGovernance swallows its own errors (non-blocking); a swallowed error would make these tests vacuous.
  expect(consoleError.mock.calls.filter((c) => String(c[0]).includes("Evaluation failed"))).toEqual([]);
  jest.restoreAllMocks();
});

describe("binding rules (pure)", () => {
  it("recording a decision does not change the digest it records (review state is excluded)", () => {
    const before = legacyReviewedContent(baseRun())!.digest;
    expect(legacyReviewedContent(decidedRun("approved"))!.digest).toBe(before);
  });
  it("different report content gives a different digest", () => {
    expect(legacyReviewedContent(baseRun({ synthesizedStructuredReport: REPORT_V2 }))!.digest).not.toBe(legacyReviewedContent(baseRun())!.digest);
  });
  it("states: none / unbound / current / content_changed", () => {
    expect(legacyReviewBinding(baseRun())).toBe("none");
    const unbound = { ...baseRun(), governanceStatus: "approved", governanceReviewedBy: "u", governanceReviewedAt: "2026-01-01T00:00:00Z" };
    expect(legacyReviewBinding(unbound)).toBe("unbound");
    expect(legacyReviewBinding(decidedRun("approved"))).toBe("current");
    expect(legacyReviewBinding({ ...decidedRun("approved"), synthesizedStructuredReport: REPORT_V2 })).toBe("content_changed");
    expect(legacyReviewBinding({ ...baseRun(), governanceReviewSuperseded: { pending: true } })).toBe("content_changed");
  });
  it("an unbound decision is never reported as current, and no digest is invented for it", () => {
    const unbound = { ...baseRun(), governanceStatus: "blocked", governanceReviewedBy: "u" };
    expect(legacyReviewBinding(unbound)).not.toBe("current");
    expect(unbound).not.toHaveProperty("governanceReviewedContent");
  });
  it("supersession keeps the earlier decision verbatim; a block stays blocked, forced or not", () => {
    const r = decidedRun("blocked");
    expect(supersedeLegacyReviewPatch(r, "2026-12-01T00:00:00.000Z", "content_regenerated", "DEL").governanceStatus).toBe("blocked");
    expect(supersedeLegacyReviewPatch(decidedRun("approved"), "2026-12-01T00:00:00.000Z", "content_regenerated", "DEL").governanceStatus).toBe("needs_review");
    const p = supersedeLegacyReviewPatch(r, "2026-12-01T00:00:00.000Z", "content_regenerated", "DEL", { forced: true });
    expect(p.governanceStatus).toBe("blocked");
    expect(p.governanceReviewSuperseded).toEqual({
      pending: true,
      supersededAt: "2026-12-01T00:00:00.000Z",
      reason: "content_regenerated",
      priorStatus: "blocked",
      priorReviewedBy: "reviewer-1",
      priorReviewedAt: "2026-11-01T00:00:00.000Z",
      priorReviewComment: "looked at it",
      priorReviewedContent: r.governanceReviewedContent,
    });
    for (const f of ["governanceReviewedBy", "governanceReviewedAt", "governanceReviewComment", "governanceReviewedContent"]) expect(p[f]).toBe("DEL");
  });
  it("a new decision closes a pending supersession", () => {
    expect(bindLegacyReviewFields({ ...baseRun(), governanceReviewSuperseded: { pending: true } }).governanceReviewSuperseded).toEqual({ pending: false });
  });
});

/**
 * evaluations in these tests carry the revision of the run as it is when the call starts (as the production caller
 * does), so a hold is refused BY THE HOLD — not by a revision mismatch that would hide a broken hold.
 */
const currentRevision = () => legacyReviewedContent(db.read("runs/r1") ?? {});

describe("I1 — automated evaluation never replaces a human decision", () => {
  it("a human approval stays approved when the policy now evaluates needs_review", async () => {
    db.seed("runs/r1", decidedRun("approved"));
    mockEvaluated = "needs_review";
    const res = await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: currentRevision() });
    expect(run().governanceStatus).toBe("approved");
    expect(res).toEqual({ governanceStatus: "approved" });
    expect(events().pop()).toMatchObject({ action: "evaluated", nextStatus: "needs_review", applied: false, notAppliedReason: "human_decision_held" });
  });
  it("a human block stays blocked when the policy would approve", async () => {
    db.seed("runs/r1", decidedRun("blocked"));
    mockEvaluated = "approved";
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: currentRevision() });
    expect(run().governanceStatus).toBe("blocked");
    expect(run().governanceReviewedBy).toBe("reviewer-1");
    expect(events().pop()).toMatchObject({ applied: false, notAppliedReason: "human_decision_held" });
  });
  it("a pending new-review state is not replaced by an automated approval", async () => {
    db.seed("runs/r1", { ...baseRun(), governanceStatus: "needs_review", governanceReviewSuperseded: { pending: true } });
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: currentRevision() });
    expect(run().governanceStatus).toBe("needs_review");
    expect(events().pop()).toMatchObject({ applied: false, notAppliedReason: "human_decision_held" });
  });
  it("with no human decision the evaluation applies exactly as before (its evaluated revision is current)", async () => {
    db.seed("runs/r1", baseRun());
    mockEvaluated = "approved";
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: legacyReviewedContent(baseRun()) });
    expect(run().governanceStatus).toBe("approved");
    expect(events().pop()).not.toHaveProperty("applied");
  });
  it("I4: a decision committed between the evaluation's read and its commit wins", async () => {
    db.seed("runs/r1", baseRun({ governanceStatus: "needs_review" }));
    mockEvaluated = "approved";
    let fired = false;
    db.hooks.afterTxReads = async () => {
      if (fired) return;
      fired = true;
      const cur = db.read("runs/r1")!;
      db.seed("runs/r1", { ...cur, governanceStatus: "blocked", governanceReviewedBy: "reviewer-1", governanceReviewedAt: "2026-11-02T00:00:00.000Z", ...bindLegacyReviewFields(cur) });
    };
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: currentRevision() });
    expect(fired).toBe(true);
    expect(run().governanceStatus).toBe("blocked");
  });
});

describe("I2/I3 — stored synthesis respects the decision", () => {
  const fields = { synthesizedStructuredReport: REPORT_V2, synthesisInputHash: "h-new", schemaVersion: 1 };
  it("an approved report is not replaced by a regular store (held, nothing written)", async () => {
    db.seed("runs/r1", decidedRun("approved"));
    const before = db.writeLog.length;
    const out = await storeSynthesisRespectingReview(db as never, "r1", fields, { forced: false });
    expect(out.kind).toBe("held");
    expect(db.writeLog.length).toBe(before);
    expect(run().synthesizedStructuredReport).toEqual(REPORT_V1);
    expect(legacyReviewBinding(run())).toBe("current");
  });
  it("a blocked report is not replaced, so the block cannot be lifted by regenerating", async () => {
    db.seed("runs/r1", decidedRun("blocked"));
    expect((await storeSynthesisRespectingReview(db as never, "r1", fields, { forced: false })).kind).toBe("held");
    mockEvaluated = "approved";
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: currentRevision() });
    expect(run().governanceStatus).toBe("blocked");
  });
  it("a forced store supersedes the decision: new content, back to review, history kept, event recorded", async () => {
    db.seed("runs/r1", decidedRun("approved"));
    const out = await storeSynthesisRespectingReview(db as never, "r1", fields, { forced: true, now: () => "2026-12-01T00:00:00.000Z" });
    expect(out.kind).toBe("superseded");
    const r = run();
    expect(r.synthesizedStructuredReport).toEqual(REPORT_V2);
    expect(r.governanceStatus).toBe("needs_review");
    expect(r.governanceReviewedBy).toBe(DELETED);
    expect(r.governanceReviewSuperseded).toMatchObject({ pending: true, priorStatus: "approved", priorReviewedBy: "reviewer-1", priorReviewComment: "looked at it" });
    expect(events().pop()).toMatchObject({ action: "review_superseded", priorStatus: "approved", nextStatus: "needs_review" });
    // The automated evaluation that follows does not approve the new content.
    mockEvaluated = "approved";
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: currentRevision() });
    expect(run().governanceStatus).toBe("needs_review");
    expect(legacyReviewBinding({ ...run(), governanceReviewedBy: undefined })).toBe("content_changed");
  });
  it("content written after a decision that preceded any report supersedes that decision", async () => {
    db.seed("runs/r1", { userId: "owner", question: "q", governanceStatus: "approved", governanceReviewedBy: "reviewer-1", governanceReviewedAt: "2026-11-01T00:00:00.000Z" });
    expect((await storeSynthesisRespectingReview(db as never, "r1", fields, { forced: false })).kind).toBe("superseded");
    expect(run().governanceStatus).toBe("needs_review");
  });
  it("a human BLOCK recorded before any report is never lowered by a regular store (only a forced store may)", async () => {
    db.seed("runs/r1", { userId: "owner", question: "q", governanceStatus: "blocked", governanceReviewedBy: "reviewer-1", governanceReviewedAt: "2026-11-01T00:00:00.000Z", governanceReviewComment: "no" });
    expect((await storeSynthesisRespectingReview(db as never, "r1", fields, { forced: false })).kind).toBe("superseded");
    expect(run().governanceStatus).toBe("blocked");
    expect(events().pop()).toMatchObject({ action: "review_superseded", priorStatus: "blocked", nextStatus: "blocked", priorReviewedBy: "reviewer-1", forced: false });
    // Automated approval afterwards is held; a further regular store writes content but the block remains.
    mockEvaluated = "approved";
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: currentRevision() });
    expect(run().governanceStatus).toBe("blocked");
    expect((await storeSynthesisRespectingReview(db as never, "r1", { ...fields, synthesisInputHash: "h-3" }, { forced: false })).kind).toBe("written");
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: currentRevision() });
    expect(run().governanceStatus).toBe("blocked");
    expect(legacyReviewBinding(run())).toBe("content_changed");
  });
  it("a changes-requested decision recorded before any report returns to review on first content", async () => {
    db.seed("runs/r1", { userId: "owner", question: "q", governanceStatus: "needs_review", governanceReviewedBy: "reviewer-1", governanceReviewedAt: "2026-11-01T00:00:00.000Z", governanceReviewComment: "fix" });
    expect((await storeSynthesisRespectingReview(db as never, "r1", fields, { forced: false })).kind).toBe("superseded");
    expect(run().governanceStatus).toBe("needs_review");
  });
  it("a FORCED store never lowers a block (forcing is owner-only): content replaced, still blocked, new review required", async () => {
    db.seed("runs/r1", decidedRun("blocked"));
    expect((await storeSynthesisRespectingReview(db as never, "r1", fields, { forced: true })).kind).toBe("superseded");
    expect(run().governanceStatus).toBe("blocked");
    expect(run().governanceReviewSuperseded).toMatchObject({ pending: true, priorStatus: "blocked" });
    expect(events().pop()).toMatchObject({ forced: true, priorStatus: "blocked", nextStatus: "blocked", priorReviewedBy: "reviewer-1" });
  });
  it("with no human decision the store writes exactly as before", async () => {
    db.seed("runs/r1", baseRun());
    expect((await storeSynthesisRespectingReview(db as never, "r1", fields, { forced: false })).kind).toBe("written");
    expect(run().synthesizedStructuredReport).toEqual(REPORT_V2);
    expect(run()).not.toHaveProperty("governanceReviewSuperseded");
  });
  it("I4: a decision committed between the store's read and its commit makes the store hold", async () => {
    db.seed("runs/r1", baseRun({ governanceStatus: "needs_review" }));
    let fired = false;
    db.hooks.afterTxReads = async () => {
      if (fired) return;
      fired = true;
      const cur = db.read("runs/r1")!;
      db.seed("runs/r1", { ...cur, governanceStatus: "approved", governanceReviewedBy: "reviewer-1", governanceReviewedAt: "2026-11-02T00:00:00.000Z", ...bindLegacyReviewFields(cur) });
    };
    const out = await storeSynthesisRespectingReview(db as never, "r1", fields, { forced: false });
    expect(fired).toBe(true);
    expect(out.kind).toBe("held");
    expect(run().synthesizedStructuredReport).toEqual(REPORT_V1);
    expect(legacyReviewBinding(run())).toBe("current");
  });
  it("hasLegacyHumanDecision recognises a decision by reviewer or review time", () => {
    expect(hasLegacyHumanDecision({ governanceReviewedBy: "u" })).toBe(true);
    expect(hasLegacyHumanDecision({ governanceReviewedAt: "2026-01-01" })).toBe(true);
    expect(hasLegacyHumanDecision({ governanceStatus: "approved" })).toBe(false);
  });
});

describe("changes-requested lifecycle — explicit revision and resubmission", () => {
  const fields = { synthesizedStructuredReport: REPORT_V2, synthesisInputHash: "h-new", schemaVersion: 1 };

  it("revision is requested only by a current changes-requested decision", () => {
    expect(isLegacyRevisionRequested(decidedRun("needs_review"))).toBe(true);
    expect(isLegacyRevisionRequested(decidedRun("approved"))).toBe(false);
    expect(isLegacyRevisionRequested(decidedRun("blocked"))).toBe(false);
    expect(isLegacyRevisionRequested(baseRun({ governanceStatus: "needs_review" }))).toBe(false); // automated needs_review: no human request
    expect(isLegacyRevisionRequested({ ...decidedRun("needs_review"), governanceReviewSuperseded: { pending: true } })).toBe(false);
  });

  it("a submitted revision replaces the version changes were requested on; it needs a new decision; the feedback stays in history", async () => {
    db.seed("runs/r1", decidedRun("needs_review"));
    const out = await storeSynthesisRespectingReview(db as never, "r1", fields, { forced: false, revision: true, now: () => "2026-12-03T00:00:00.000Z" });
    expect(out.kind).toBe("superseded");
    const r = run();
    expect(r.synthesizedStructuredReport).toEqual(REPORT_V2);
    expect(r.governanceStatus).toBe("needs_review");
    expect(r.governanceReviewedBy).toBe(DELETED);
    expect(r.governanceReviewSuperseded).toMatchObject({ pending: true, reason: "revision_submitted", priorStatus: "needs_review", priorReviewedBy: "reviewer-1", priorReviewComment: "looked at it" });
    expect(events().pop()).toMatchObject({ action: "review_superseded", reason: "revision_submitted", forced: false, priorReviewedBy: "reviewer-1", nextStatus: "needs_review" });
    expect(legacyReviewBinding(run())).toBe("content_changed");
    // A second revision before any new decision is not offered (no current changes-requested decision).
    expect(isLegacyRevisionRequested(run())).toBe(false);
  });

  it("automated evaluation cannot clear the pending new review after a revision", async () => {
    db.seed("runs/r1", decidedRun("needs_review"));
    await storeSynthesisRespectingReview(db as never, "r1", fields, { forced: false, revision: true });
    mockEvaluated = "approved";
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: currentRevision() });
    expect(run().governanceStatus).toBe("needs_review");
    expect(legacyReviewBinding(run())).toBe("content_changed");
  });

  it.each(["approved", "blocked"] as const)("a revision request is held over a %s decision (nothing written)", async (status) => {
    db.seed("runs/r1", decidedRun(status));
    const before = db.writeLog.length;
    expect((await storeSynthesisRespectingReview(db as never, "r1", fields, { forced: false, revision: true })).kind).toBe("held");
    expect(db.writeLog.length).toBe(before);
    expect(run().synthesizedStructuredReport).toEqual(REPORT_V1);
  });

  it("without the explicit revision flag a changes-requested report is held as before", async () => {
    db.seed("runs/r1", decidedRun("needs_review"));
    expect((await storeSynthesisRespectingReview(db as never, "r1", fields, { forced: false })).kind).toBe("held");
  });

  it("concurrency: an approval committed between the revision's read and its commit makes the revision hold", async () => {
    db.seed("runs/r1", decidedRun("needs_review"));
    let fired = false;
    db.hooks.afterTxReads = async () => {
      if (fired) return;
      fired = true;
      const cur = db.read("runs/r1")!;
      db.seed("runs/r1", { ...cur, governanceStatus: "approved", governanceReviewedBy: "reviewer-2", governanceReviewedAt: "2026-12-03T00:00:01.000Z", ...bindLegacyReviewFields(cur) });
    };
    const out = await storeSynthesisRespectingReview(db as never, "r1", fields, { forced: false, revision: true });
    expect(fired).toBe(true);
    expect(out.kind).toBe("held");
    expect(run().synthesizedStructuredReport).toEqual(REPORT_V1);
    expect(run().governanceStatus).toBe("approved");
    expect(legacyReviewBinding(run())).toBe("current");
  });
});

describe("reviewer-shown content reference (server-side check)", () => {
  const r = baseRun({ governanceStatus: "needs_review" });
  it("matches only the digest the server computes from the run now", () => {
    const shown = legacyReviewedContent(r)!;
    expect(checkReviewedContentClaim(r, shown)).toEqual({ ok: true, content: shown });
    expect(checkReviewedContentClaim({ ...r, synthesizedStructuredReport: REPORT_V2 }, shown)).toEqual({ ok: false, reason: "content_changed" });
  });
  it("missing / malformed / unverifiable references are refused, never trusted", () => {
    expect(checkReviewedContentClaim(r, undefined)).toEqual({ ok: false, reason: "missing" });
    expect(checkReviewedContentClaim(r, { profile: "rrc-v1/legacy-review", algorithm: "sha256", digest: "x" })).toEqual({ ok: false, reason: "malformed" });
    const unfingerprintable = { ...r, bad: Number.NaN };
    expect(checkReviewedContentClaim(unfingerprintable, legacyReviewedContent(r))).toEqual({ ok: false, reason: "unverifiable" });
  });
  it("a well-formed but fabricated digest is not accepted", () => {
    expect(checkReviewedContentClaim(r, { profile: "rrc-v1/legacy-review", algorithm: "sha256", digest: "0".repeat(64) })).toEqual({ ok: false, reason: "content_changed" });
  });
});

describe("legacy decision eligibility and presentation", () => {
  it("only a complete, synthesized, non-Milestone-2 run is eligible", () => {
    const ok = baseRun({ status: "complete" });
    expect(legacyDecisionEligibility(ok)).toEqual({ ok: true });
    expect(legacyDecisionEligibility({ ...ok, status: "running" })).toEqual({ ok: false, reason: "run_not_complete" });
    expect(legacyDecisionEligibility({ ...ok, synthesizedStructuredReport: undefined })).toEqual({ ok: false, reason: "no_stored_report" });
    expect(legacyDecisionEligibility({ ...ok, adaptiveOutput: {} })).toEqual({ ok: false, reason: "adaptive_run" });
    expect(legacyDecisionEligibility({ ...ok, governanceRecord: {} })).toEqual({ ok: false, reason: "adaptive_run" });
    expect(legacyDecisionEligibility({ ...ok, legacyAdaptiveOutput: {} })).toEqual({ ok: true });
  });
});

describe("execution writers (content added after a run may already be reviewed) never let it inherit a decision", () => {
  it.each(["approved", "needs_review"] as const)("a %s decision is superseded when execution adds content; history kept; back to review", async (status) => {
    db.seed("runs/r1", decidedRun(status));
    await mergeRunContentRespectingReview(db as never, "r1", { legacyAdaptiveOutput: { schemaId: "procedural", v: 1 } });
    const r = run();
    expect(r.legacyAdaptiveOutput).toEqual({ schemaId: "procedural", v: 1 });
    expect(r.governanceStatus).toBe("needs_review");
    expect(r.governanceReviewedBy).toBe(DELETED);
    expect(r.governanceReviewSuperseded).toMatchObject({ pending: true, reason: "content_extended", priorStatus: status, priorReviewedBy: "reviewer-1" });
    expect(events().pop()).toMatchObject({ action: "review_superseded", reason: "content_extended", forced: false });
    expect(legacyReviewBinding(run())).toBe("content_changed");
  });
  it("a human block stays blocked (never lowered by an execution writer)", async () => {
    db.seed("runs/r1", decidedRun("blocked"));
    await mergeRunContentRespectingReview(db as never, "r1", { adaptiveOutput: { v: 1 } });
    expect(run().governanceStatus).toBe("blocked");
    expect(run().governanceReviewSuperseded).toMatchObject({ pending: true, reason: "content_extended", priorStatus: "blocked" });
  });
  it("with no human decision: no human supersession; an AUTOMATED approval of the earlier content stops being current in the same write", async () => {
    db.seed("runs/r1", baseRun({ governanceStatus: "approved" }));
    await mergeRunContentRespectingReview(db as never, "r1", { adaptiveOutput: { v: 1 } });
    expect(run().adaptiveOutput).toEqual({ v: 1 });
    expect(run().governanceStatus).toBe("needs_review");
    expect(run()).not.toHaveProperty("governanceReviewSuperseded");
    expect((run().governanceMeta as Record<string, unknown> | undefined)?.automatedSuperseded).toMatchObject({ pending: true, reason: "content_extended", priorStatus: "approved" });
    expect(events()).toEqual([expect.objectContaining({ action: "automated_status_superseded", priorStatus: "approved", nextStatus: "needs_review" })]);
  });
  it("with no human decision and no automated status, the content is merged exactly as before (no event, no status)", async () => {
    db.seed("runs/r1", baseRun());
    await mergeRunContentRespectingReview(db as never, "r1", { adaptiveOutput: { v: 1 } });
    expect(run().adaptiveOutput).toEqual({ v: 1 });
    expect(run()).not.toHaveProperty("governanceStatus");
    expect((run().governanceMeta as Record<string, unknown> | undefined)?.automatedSuperseded).toBeUndefined();
    expect(events()).toHaveLength(0);
  });
  it("concurrency: a decision committed between the writer's read and its commit is superseded, never inherited", async () => {
    db.seed("runs/r1", baseRun({ governanceStatus: "needs_review", status: "complete" }));
    let fired = false;
    db.hooks.afterTxReads = async () => {
      if (fired) return;
      fired = true;
      const cur = db.read("runs/r1")!;
      db.seed("runs/r1", { ...cur, governanceStatus: "approved", governanceReviewedBy: "reviewer-1", governanceReviewedAt: "2026-12-03T00:00:00.000Z", ...bindLegacyReviewFields(cur) });
    };
    await mergeRunContentRespectingReview(db as never, "r1", { legacyAdaptiveOutput: { v: 2 } });
    expect(fired).toBe(true);
    expect(run().governanceStatus).toBe("needs_review");
    expect(legacyReviewBinding(run())).toBe("content_changed");
  });
});

describe("the real execution persist functions use the review-respecting write", () => {
  it.each([
    ["persistLegacyAdaptiveOutput", "legacyAdaptiveOutput"],
    ["persistAdaptiveOutput", "adaptiveOutput"],
  ] as const)("%s supersedes a recorded decision in the same write", async (fn, field) => {
    db.seed("runs/r1", decidedRun("approved"));
    const runs = require("@/lib/firestore/runs") as Record<string, (id: string, out: unknown) => Promise<{ saved: boolean }>>;
    const out = await runs[fn]("r1", { schemaId: "procedural", v: 3 });
    expect(out.saved).toBe(true);
    expect(run()[field]).toEqual({ schemaId: "procedural", v: 3 });
    expect(run().governanceStatus).toBe("needs_review");
    expect(run().governanceReviewSuperseded).toMatchObject({ pending: true, reason: "content_extended", priorStatus: "approved" });
  });
});

describe("the display record (what users see of an adaptive report) never inherits a decision", () => {
  it("persistAdaptiveDisplayResults supersedes a recorded decision in its own write", async () => {
    const { SCHEMA_REGISTRY } = require("@/lib/adaptiveSchema/schemaRegistry");
    const { validateAdaptiveResponse } = require("@/lib/adaptiveSchema/validator");
    const { persistAdaptiveDisplayResults } = require("@/lib/firestore/adaptiveDisplayResults");
    const answer = {
      cells: [{ subject: "A", attribute: "B", value: "high", verdict: "better" }, { subject: "C", attribute: "B", value: "low", verdict: "worse" }],
      directConclusion: "A leads.", tradeoffs: ["t"], bestUseRecommendations: ["b"], uncertainties: [],
    };
    const adaptive = validateAdaptiveResponse("chatgpt", SCHEMA_REGISTRY.comparison_matrix, JSON.stringify(answer), { silent: true });
    db.seed("runs/r1", decidedRun("approved"));
    const out = await persistAdaptiveDisplayResults({ runId: "r1", schemaId: "comparison_matrix", panelResults: [{ modelId: "chatgpt", status: "ok" }], adaptiveResults: [adaptive] });
    expect(out.status).toBe("saved");
    expect(run().governanceStatus).toBe("needs_review");
    expect(run().governanceReviewSuperseded).toMatchObject({ pending: true, reason: "content_extended", priorStatus: "approved" });
  });
});
