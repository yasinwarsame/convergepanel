/**
 * Policy-reasons version binding and legacy decision provenance. Same harness as reviewDecisionIntegrity.spec.ts.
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
let mockPlan = "pro";
let mockPolicyLoadFails = false;
let mockEvaluationThrows = false;
jest.mock("@/lib/admin/entitlements", () => ({ getEffectiveEntitlements: jest.fn(async () => ({ planId: mockPlan })) }));
jest.mock("@/lib/governance/governancePolicyStore", () => ({
  loadGovernancePolicy: jest.fn(async () => {
    if (mockPolicyLoadFails) throw new Error("policy store unavailable");
    return { policyVersion: 3 };
  }),
}));
let mockEvaluated: "approved" | "needs_review" | "blocked" = "approved";
let mockEvalCalls = 0;
jest.mock("@/lib/governance/evaluateGovernance", () => ({
  evaluateGovernance: () => {
    mockEvalCalls++;
    if (mockEvaluationThrows) throw new Error("evaluation failed");
    return { status: mockEvaluated, reasons: ["r"], meta: { scoreFamily: "f", scoreThresholdsInEffect: {} } };
  },
}));

import {
  bindLegacyReviewFields,
  legacyDecisionProvenance,
  legacyPolicyReasonsBinding,
  legacyReviewedContent,
  previousLegacyDecision,
  supersedeLegacyReviewPatch,
} from "@/lib/governance/legacyReviewBinding";
import { storeSynthesisRespectingReview } from "@/lib/governance/storeSynthesisRespectingReview";
import { legacyDecisionLabel, legacyPolicyReasonsNote, previousDecisionText } from "@/lib/governance/legacyDecisionLabels";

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
  mockPlan = "pro";
  mockPolicyLoadFails = false;
  mockEvaluationThrows = false;
});

afterEach(() => {
  // evaluateAndStoreGovernance swallows its own errors (non-blocking); a swallowed error would make these tests vacuous.
  expect(consoleError.mock.calls.filter((c) => String(c[0]).includes("Evaluation failed"))).toEqual([]);
  jest.restoreAllMocks();
});


/**
 * policy reasons are bound to the report version they were evaluated against (never recomputed or re-evaluated);
 * decision provenance and the one legacy wording.
 */
describe("reasons are bound to the evaluated content", () => {
  it("the evaluation records the evaluated content's digest and its event id with the reasons; the reasons are current", async () => {
    const r = baseRun();
    db.seed("runs/r1", r);
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: legacyReviewedContent(r) });
    const meta = run().governanceMeta as Record<string, any>;
    expect(meta.evaluatedContent).toEqual(legacyReviewedContent(r));
    expect(typeof meta.evaluationId).toBe("string");
    const ev = db.writeLog.find((w) => w.path === `runs/r1/governanceEvents/${meta.evaluationId}`);
    expect(ev?.data.evaluatedContent).toEqual(legacyReviewedContent(r));
    expect(legacyPolicyReasonsBinding(run())).toBe("current");
  });

  it("recording the binding does not change the run's content digest (governanceMeta is governance state)", async () => {
    const r = baseRun();
    db.seed("runs/r1", r);
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: legacyReviewedContent(r) });
    expect(legacyReviewedContent(run())).toEqual(legacyReviewedContent(r));
  });

  it("content written between the caller's read and the evaluation's commit: the stale result is NOT applied; its event stays attributed to the OLD content", async () => {
    const r = baseRun({ governanceStatus: "needs_review", governanceReasons: ["earlier"] });
    db.seed("runs/r1", r);
    const evaluated = legacyReviewedContent(r);
    let fired = false;
    db.hooks.afterTxReads = async () => {
      if (fired) return;
      fired = true;
      db.seed("runs/r1", { ...db.read("runs/r1")!, synthesizedStructuredReport: REPORT_V2 });
    };
    mockEvaluated = "approved";
    const res = await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: evaluated });
    expect(fired).toBe(true);
    // The current (newer) revision's status, reasons and meta are untouched by the evaluation of the older one.
    expect(run().governanceStatus).toBe("needs_review");
    expect(run().governanceReasons).toEqual(["earlier"]);
    expect(run().governanceMeta).toBeUndefined();
    expect(res).toEqual({ governanceStatus: "needs_review" });
    const last = events().pop()!;
    expect(last).toMatchObject({ action: "evaluated", nextStatus: "approved", applied: false, notAppliedReason: "evaluated_content_superseded" });
    expect(last.evaluatedContent).toEqual(evaluated);
  });

  it("after a revision the reasons describe the earlier version (the new content's digest differs)", async () => {
    const r = baseRun();
    db.seed("runs/r1", r);
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: legacyReviewedContent(r) });
    db.seed("runs/r1", { ...run(), synthesizedStructuredReport: REPORT_V2 });
    expect(legacyPolicyReasonsBinding(run())).toBe("earlier_version");
  });

  it("a held evaluation (human decision recorded) writes no binding onto the run; its event still records what it evaluated", async () => {
    const d = decidedRun("approved");
    db.seed("runs/r1", d);
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: legacyReviewedContent(d) });
    expect(run().governanceMeta).toBeUndefined();
    const last = events().pop()!;
    expect(last.applied).toBe(false);
    expect(last.evaluatedContent).toEqual(legacyReviewedContent(d));
  });

  it("an evaluation without a revision reference cannot prove it evaluated the current revision — not applied, recorded with null (never a computed one)", async () => {
    db.seed("runs/r1", baseRun());
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner" });
    expect(run().governanceStatus).toBeUndefined();
    expect(run().governanceMeta).toBeUndefined();
    // Fingerprintable now, but no evaluated digest: one-sided → treated as a different revision.
    expect(events().pop()).toMatchObject({ applied: false, notAppliedReason: "evaluated_content_superseded", evaluatedContent: null });
  });

  it("a malformed reference is recorded as null and is not applied", async () => {
    db.seed("runs/r1", baseRun());
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: { profile: "x", algorithm: "md5", digest: "zz" } as never });
    expect(run().governanceStatus).toBeUndefined();
    expect(events().pop()).toMatchObject({ applied: false, evaluatedContent: null });
  });

  it("historical runs: no binding → unknown; any supersession record → earlier_version (evaluation never applies after one)", () => {
    expect(legacyPolicyReasonsBinding(baseRun({ governanceReasons: ["x"] }))).toBe("unknown");
    expect(legacyPolicyReasonsBinding(baseRun({ governanceReviewSuperseded: { pending: false } }))).toBe("earlier_version");
    expect(legacyPolicyReasonsBinding(null)).toBe("unknown");
  });
});

describe("decision provenance", () => {
  it("reviewer decisions: bound current / not bound / not current; automated results are policy", () => {
    expect(legacyDecisionProvenance(decidedRun("approved"))).toEqual({ decidedBy: "human", versionBinding: "current" });
    const unbound = { ...baseRun(), governanceStatus: "approved", governanceReviewedBy: "rev", governanceReviewedAt: "2026-10-01T00:00:00.000Z" };
    expect(legacyDecisionProvenance(unbound)).toEqual({ decidedBy: "human", versionBinding: "not_bound" });
    const changed = { ...decidedRun("approved"), synthesizedStructuredReport: REPORT_V2 };
    expect(legacyDecisionProvenance(changed)).toEqual({ decidedBy: "human", versionBinding: "not_current" });
    // no evaluated digest and no proof either way -> version not verified (never read as current).
    expect(legacyDecisionProvenance(baseRun({ governanceStatus: "approved" }))).toEqual({ decidedBy: "policy", versionBinding: "not_bound" });
    expect(legacyDecisionProvenance(baseRun({ governanceStatus: "approved", governanceMeta: { evaluatedContent: legacyReviewedContent(baseRun()) } }))).toEqual({ decidedBy: "policy", versionBinding: null });
    // no evaluated digest and no proof either way -> version not verified (never read as current).
    expect(legacyDecisionProvenance(baseRun({ governanceStatus: "blocked" }))).toEqual({ decidedBy: "policy", versionBinding: "not_bound" });
    expect(legacyDecisionProvenance(baseRun({ governanceStatus: "blocked", governanceMeta: { evaluatedContent: legacyReviewedContent(baseRun()) } }))).toEqual({ decidedBy: "policy", versionBinding: null });
    expect(legacyDecisionProvenance(baseRun({ governanceStatus: "needs_review" }))).toEqual({ decidedBy: "none", versionBinding: null });
  });

  it("a superseded human block stays attributed to a reviewer (earlier version), never to policy; a superseded approval is no decision", () => {
    const b = decidedRun("blocked");
    const sb = { ...b, ...supersedeLegacyReviewPatch(b, "2026-12-01T00:00:00.000Z", "content_regenerated", undefined, { forced: true }) };
    for (const k of ["governanceReviewedBy", "governanceReviewedAt", "governanceReviewComment", "governanceReviewedContent"]) delete (sb as any)[k];
    expect(sb.governanceStatus).toBe("blocked");
    expect(legacyDecisionProvenance(sb)).toEqual({ decidedBy: "human_earlier_version", versionBinding: null });
    const a = decidedRun("approved");
    const sa = { ...a, ...supersedeLegacyReviewPatch(a, "2026-12-01T00:00:00.000Z", "revision_submitted", undefined) };
    for (const k of ["governanceReviewedBy", "governanceReviewedAt", "governanceReviewComment", "governanceReviewedContent"]) delete (sa as any)[k];
    expect(legacyDecisionProvenance(sa)).toEqual({ decidedBy: "none", versionBinding: null });
    expect(previousLegacyDecision(sa)).toEqual({ status: "approved", reviewedByUid: "reviewer-1", reviewedAt: "2026-11-01T00:00:00.000Z", supersededAt: "2026-12-01T00:00:00.000Z", reason: "revision_submitted" });
    expect(previousLegacyDecision(a)).toBeNull();
  });

  it("a new decision after a supersession: provenance is the new decision; the previous one is no longer pending", async () => {
    const a = decidedRun("approved");
    db.seed("runs/r1", a);
    const out = await storeSynthesisRespectingReview(db as never, "r1", { synthesizedStructuredReport: REPORT_V2 }, { forced: true, revision: false });
    expect(out.kind).not.toBe("held");
    const cur = run();
    expect(previousLegacyDecision(cur)?.status).toBe("approved");
    const redecided = { ...cur, governanceStatus: "approved", governanceReviewedBy: "rev-2", governanceReviewedAt: "2026-12-02T00:00:00.000Z", ...bindLegacyReviewFields(cur) };
    expect(legacyDecisionProvenance(redecided)).toEqual({ decidedBy: "human", versionBinding: "current" });
    expect(previousLegacyDecision(redecided)).toBeNull();
  });
});

describe("one wording — an automated or unrecorded basis is never human approval", () => {
  const HUMAN_APPROVAL = /reviewed and approved|approved by a reviewer for this report version/i;
  it.each([
    ["approved", "policy", null],
    ["approved", "unrecorded", null],
    ["approved", "none", null],
    ["approved", "human", "not_bound"],
    ["approved", "human", "not_current"],
  ] as const)("%s / %s / %s is not worded as a reviewer's approval of this version on any screen", (s, by, vb) => {
    expect(legacyDecisionLabel(s, by, vb, "screen").label).not.toMatch(HUMAN_APPROVAL);
    // only a HISTORICAL document (no recorded basis) keeps the wording it was issued with.
    if (by !== "unrecorded") expect(legacyDecisionLabel(s, by, vb).label).not.toMatch(HUMAN_APPROVAL);
    else expect(legacyDecisionLabel(s, by, vb).label).toBe("Reviewed and approved");
  });
  it("only a reviewer's approval bound to this version is worded as such", () => {
    expect(legacyDecisionLabel("approved", "human", "current").label).toBe("Approved by a reviewer for this report version");
  });
  it("an approval not tied to a version says so (requirement A)", () => {
    expect(legacyDecisionLabel("approved", "human", "not_bound").label).toBe("Human approval not tied to a verified report version"); // historical human approval wording
  });
  it("policy results say policy; a reviewer's block is never called a policy block", () => {
    expect(legacyDecisionLabel("approved", "policy", null).label).toBe("Approved by automated policy — no human review");
    expect(legacyDecisionLabel("blocked", "policy", null).label).toBe("Blocked by policy");
    for (const [by, vb] of [["human", "current"], ["human", "not_bound"], ["human", "not_current"], ["human_earlier_version", null]] as const) {
      expect(legacyDecisionLabel("blocked", by, vb).label).not.toMatch(/policy/i);
    }
  });
  it("reasons notes and previous-decision text", () => {
    expect(legacyPolicyReasonsNote("current")).toBeNull();
    expect(legacyPolicyReasonsNote("earlier_version")).toMatch(/earlier version/);
    expect(legacyPolicyReasonsNote("unknown")).toMatch(/not recorded/);
    expect(previousDecisionText("approved", "revision_submitted")).toBe("Approval recorded for an earlier version — superseded because the owner submitted a revised version.");
  });
});

describe("a policy result changes status only for the exact revision it evaluated", () => {
  const { evaluationRevisionCheck } = jest.requireActual("@/lib/governance/evaluateAndStore") as typeof import("@/lib/governance/evaluateAndStore");
  const ts = (n: number) => ({ n, isEqual: (o: { n: number }) => o.n === n }) as unknown as FirebaseFirestore.Timestamp;
  // content too large for Report Review is now fingerprinted for legacy decisions; a value the canonical form cannot
  // represent (a non-plain object, like a GeoPoint) still is not.
  const UNFINGERPRINTABLE = () => baseRun({ synthesizedStructuredReport: { executiveSummary: Object.create({ geo: true }) } });

  it("digests equal → applies by content digest; the applied event records how the revision was checked", async () => {
    const r = baseRun();
    expect(evaluationRevisionCheck(legacyReviewedContent(r), null, r, null)).toEqual({ ok: true, by: "content_digest" });
    db.seed("runs/r1", r);
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: legacyReviewedContent(r) });
    expect(run().governanceStatus).toBe("approved");
    const last = events().pop()!;
    expect(last.revisionCheck).toBe("content_digest");
    expect(last).not.toHaveProperty("applied");
  });
  it("digests differ → not applied (superseded), even when update times match", () => {
    const r = baseRun();
    const v2 = baseRun({ synthesizedStructuredReport: REPORT_V2 });
    expect(evaluationRevisionCheck(legacyReviewedContent(r), ts(1), v2, ts(1))).toEqual({ ok: false, reason: "evaluated_content_superseded" });
  });
  it("unfingerprintable content (unrepresentable value): falls back to the document update time — equal applies, different does not, missing is unverifiable", () => {
    const big = UNFINGERPRINTABLE();
    expect(legacyReviewedContent(big)).toBeNull();
    expect(evaluationRevisionCheck(null, ts(5), big, ts(5))).toEqual({ ok: true, by: "update_time" });
    expect(evaluationRevisionCheck(null, ts(5), big, ts(6))).toEqual({ ok: false, reason: "evaluated_content_superseded" });
    expect(evaluationRevisionCheck(null, null, big, ts(6))).toEqual({ ok: false, reason: "evaluated_revision_unverifiable" });
    expect(evaluationRevisionCheck(null, ts(5), big, null)).toEqual({ ok: false, reason: "evaluated_revision_unverifiable" });
  });
  it("fingerprintable on only one side → superseded (the content changed between the reads)", () => {
    const r = baseRun();
    const big = UNFINGERPRINTABLE();
    expect(evaluationRevisionCheck(legacyReviewedContent(r), ts(1), big, ts(1))).toEqual({ ok: false, reason: "evaluated_content_superseded" });
    expect(evaluationRevisionCheck(null, ts(1), r, ts(1))).toEqual({ ok: false, reason: "evaluated_content_superseded" });
  });
  it("E: a stale evaluation never clears or lowers a human block (held first; the block, reviewer and reasons stay)", async () => {
    const d = decidedRun("blocked");
    db.seed("runs/r1", d);
    mockEvaluated = "approved";
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: legacyReviewedContent(baseRun({ synthesizedStructuredReport: REPORT_V2 })) });
    expect(run().governanceStatus).toBe("blocked");
    expect(run().governanceReviewedBy).toBe("reviewer-1");
    expect(events().pop()).toMatchObject({ applied: false, notAppliedReason: "human_decision_held" });
  });
  it("a stale evaluation never lowers a policy block either: an older 'approved' result leaves the newer revision's block", async () => {
    db.seed("runs/r1", baseRun({ synthesizedStructuredReport: REPORT_V2, governanceStatus: "blocked", governanceReasons: ["policy block on v2"] }));
    mockEvaluated = "approved";
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: legacyReviewedContent(baseRun()) });
    expect(run().governanceStatus).toBe("blocked");
    expect(run().governanceReasons).toEqual(["policy block on v2"]);
  });
  it("F: no re-evaluation on mismatch — the policy is evaluated once; the transaction body re-checks on a retried read only", async () => {
    const r = baseRun();
    db.seed("runs/r1", r);
    let writes = 0;
    db.hooks.afterTxReads = async () => {
      if (writes++ === 0) db.seed("runs/r1", { ...db.read("runs/r1")!, synthesizedStructuredReport: REPORT_V2 });
    };
    mockEvalCalls = 0;
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: legacyReviewedContent(r) });
    expect(mockEvalCalls).toBe(1);
    expect(run().governanceStatus).toBeUndefined();
    expect(events().filter((e) => e.action === "evaluated")).toHaveLength(1);
  });
  it("the audit row of a not-applied evaluation says why", async () => {
    db.seed("runs/r1", baseRun({ synthesizedStructuredReport: REPORT_V2 }));
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: legacyReviewedContent(baseRun()) });
    const audit = db.writeLog.filter((w) => w.path.startsWith("admin_audit_logs/")).pop()?.data;
    expect(audit).toMatchObject({ applied: false, notAppliedReason: "evaluated_content_superseded" });
  });
});

/**
 * a new report revision never inherits an automated status. The transition happens in the SAME transaction as the
 * content write; afterwards only an evaluation of exactly the new revision may set an automated status again.
 */
describe("automated status does not survive new content", () => {
  const evaluateRun = (r: Record<string, unknown>) =>
    loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: legacyReviewedContent(r) });
  const approvedOnV1 = async () => {
    const r = baseRun({ status: "complete" });
    db.seed("runs/r1", r);
    mockEvaluated = "approved";
    await evaluateRun(r);
    expect(run().governanceStatus).toBe("approved");
    expect(legacyDecisionProvenance(run())).toEqual({ decidedBy: "policy", versionBinding: null });
    return r;
  };
  const storeV2 = () => storeSynthesisRespectingReview(db as never, "r1", { synthesizedStructuredReport: REPORT_V2 }, { forced: false });
  const notApproved = () => {
    expect(run().governanceStatus).toBe("needs_review");
    const label = legacyDecisionLabel("needs_review", legacyDecisionProvenance(run()).decidedBy, legacyDecisionProvenance(run()).versionBinding).label;
    expect(label).not.toMatch(/approv/i);
  };

  it("the content write itself moves an automated approval to needs_review, recording the evaluation it came from", async () => {
    const v1 = await approvedOnV1();
    const evaluationId = (run().governanceMeta as Record<string, unknown>).evaluationId;
    expect((await storeV2()).kind).toBe("written");
    notApproved();
    expect((run().governanceMeta as Record<string, unknown> | undefined)?.automatedSuperseded).toEqual({
      pending: true, supersededAt: expect.any(String), reason: "content_regenerated", priorStatus: "approved", priorEvaluationId: evaluationId, priorEvaluatedContent: legacyReviewedContent(v1),
      // cleared resolution keys, so a merged re-opened record never still reads as resolved.
      resolvedAt: null, resolvedBy: null, resolvedByEvaluationId: null,
    });
    // History preserved: the earlier reasons and meta stay bound to v1 and read as an earlier version's.
    expect((run().governanceMeta as Record<string, unknown>).evaluatedContent).toEqual(legacyReviewedContent(v1));
    expect(legacyPolicyReasonsBinding(run())).toBe("earlier_version");
    expect(events().pop()).toMatchObject({ action: "automated_status_superseded", priorStatus: "approved", nextStatus: "needs_review", priorEvaluationId: evaluationId });
  });

  /** The intended failure really happened (non-vacuity), then the expected swallowed error is cleared for the guard. */
  const expectSwallowed = (message: string | null) => {
    const swallowed = consoleError.mock.calls.filter((c) => String(c[0]).includes("Evaluation failed")).map((c) => String((c[1] as Error)?.message));
    expect(swallowed).toEqual(message ? [message] : []);
    consoleError.mockClear();
  };
  it.each([
    ["policy load failure", () => { mockPolicyLoadFails = true; }, "policy store unavailable"],
    ["plan downgrade (free plan: no evaluation)", () => { mockPlan = "free"; }, null],
    ["evaluation failure", () => { mockEvaluationThrows = true; }, "evaluation failed"],
  ] as const)("content change, then %s: the new revision stays not approved", async (_n, breakIt, expected) => {
    await approvedOnV1();
    await storeV2();
    breakIt();
    mockEvalCalls = 0;
    const res = await evaluateRun(run());
    expect(res).toBeNull();
    expectSwallowed(expected);
    if (expected === null) expect(mockEvalCalls).toBe(0); // the downgraded plan really skipped the evaluation
    notApproved();
    expect((run().governanceMeta as Record<string, unknown> | undefined)?.automatedSuperseded).toMatchObject({ pending: true });
  });

  it("content change, then a stale evaluation of the OLD revision: refused; the new revision stays not approved", async () => {
    const v1 = await approvedOnV1();
    await storeV2();
    await evaluateRun(v1);
    notApproved();
    expect(events().pop()).toMatchObject({ applied: false, notAppliedReason: "evaluated_content_superseded" });
  });

  it("a valid evaluation of the NEW revision applies and closes the supersession (history kept)", async () => {
    await approvedOnV1();
    await storeV2();
    await evaluateRun(run());
    expect(run().governanceStatus).toBe("approved");
    expect((run().governanceMeta as Record<string, unknown> | undefined)?.automatedSuperseded).toMatchObject({ pending: false, priorStatus: "approved", resolvedByEvaluationId: expect.any(String) });
    expect(legacyDecisionProvenance(run())).toEqual({ decidedBy: "policy", versionBinding: null });
  });

  it("an automated BLOCK stays in force as an enforcement hold, labelled as an earlier version's block, until the new revision is evaluated", async () => {
    const r = baseRun({ status: "complete" });
    db.seed("runs/r1", r);
    mockEvaluated = "blocked";
    await evaluateRun(r);
    await storeV2();
    expect(run().governanceStatus).toBe("blocked");
    expect((run().governanceMeta as Record<string, unknown> | undefined)?.automatedSuperseded).toMatchObject({ pending: true, priorStatus: "blocked" });
    const prov = legacyDecisionProvenance(run());
    expect(prov).toEqual({ decidedBy: "policy", versionBinding: "not_current" });
    expect(legacyDecisionLabel("blocked", prov.decidedBy, prov.versionBinding).label).toBe("Blocked — an automated policy block on an earlier version remains in force; it has not been reassessed for this version");
    // A failed evaluation never lowers it; a valid evaluation of v2 decides it.
    mockEvaluationThrows = true;
    expect(await evaluateRun(run())).toBeNull();
    expectSwallowed("evaluation failed");
    expect(run().governanceStatus).toBe("blocked");
    mockEvaluationThrows = false;
    mockEvaluated = "approved";
    await evaluateRun(run());
    expect(run().governanceStatus).toBe("approved");
  });

  it("an identical rewrite (same content) changes nothing", async () => {
    const v1 = await approvedOnV1();
    await storeSynthesisRespectingReview(db as never, "r1", { synthesizedStructuredReport: v1.synthesizedStructuredReport }, { forced: false });
    expect(run().governanceStatus).toBe("approved");
    expect((run().governanceMeta as Record<string, unknown> | undefined)?.automatedSuperseded).toBeUndefined();
  });

  it("an identical rewrite of a run whose evaluated revision was never recorded (historical) changes nothing either", async () => {
    // Isolates the identical-rewrite rule: without an evaluated digest, only before == after can leave the status alone.
    const r = baseRun({ status: "complete", governanceStatus: "approved" });
    db.seed("runs/r1", r);
    await storeSynthesisRespectingReview(db as never, "r1", { synthesizedStructuredReport: r.synthesizedStructuredReport }, { forced: false });
    expect(run().governanceStatus).toBe("approved");
    expect((run().governanceMeta as Record<string, unknown> | undefined)?.automatedSuperseded).toBeUndefined();
    // Control: a real change to that same historical run IS superseded.
    await storeV2();
    notApproved();
  });

  it("a human decision owns the status: the automated rule never touches it (block kept, history by the human supersession)", async () => {
    const d = decidedRun("blocked", { status: "complete" });
    db.seed("runs/r1", d);
    await storeSynthesisRespectingReview(db as never, "r1", { synthesizedStructuredReport: REPORT_V2 }, { forced: true });
    expect(run().governanceStatus).toBe("blocked");
    expect((run().governanceMeta as Record<string, unknown> | undefined)?.automatedSuperseded).toBeUndefined();
    expect(run().governanceReviewSuperseded).toMatchObject({ pending: true, priorStatus: "blocked" });
  });

  it("historical data (content changed before this rule existed, never superseded): read as an earlier version's, without migration", () => {
    const r = baseRun({ status: "complete", governanceStatus: "approved", governanceMeta: { evaluatedContent: legacyReviewedContent(baseRun()) }, synthesizedStructuredReport: REPORT_V2 });
    const prov = legacyDecisionProvenance(r);
    expect(prov).toEqual({ decidedBy: "policy", versionBinding: "not_current" });
    expect(legacyDecisionLabel("approved", prov.decidedBy, prov.versionBinding).label).toBe("An automated approval of an earlier version — not approved for this version");
  });

  it("supersession is transactional with the write: a decision-free run read inside the write never pairs new content with the old approval", async () => {
    await approvedOnV1();
    let seenInsideWrite: Record<string, unknown> | null = null;
    db.hooks.afterTxReads = async () => { seenInsideWrite = { ...db.read("runs/r1")! }; };
    await storeV2();
    // Before the commit the old content and the old approval are read together; after it, the new content and needs_review.
    expect(seenInsideWrite!.synthesizedStructuredReport).toEqual(REPORT_V1);
    expect(run().synthesizedStructuredReport).toEqual(REPORT_V2);
    notApproved();
  });
});

/** aggregate counters: one `attempted` and exactly one outcome per evaluation, never per transaction attempt. */
describe("evaluation outcome counters", () => {
  const counters = () =>
    db.writeLog.filter((w) => w.path.startsWith("opsMetrics/governanceEvaluation/days/")).map((w) => Object.keys(w.data).filter((k) => k !== "day"));
  const evaluate = (evaluatedContent: unknown) =>
    loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: evaluatedContent as never });

  it.each([
    ["applied", () => { db.seed("runs/r1", baseRun()); return legacyReviewedContent(baseRun()); }],
    ["refused_stale", () => { db.seed("runs/r1", baseRun({ synthesizedStructuredReport: REPORT_V2 })); return legacyReviewedContent(baseRun()); }],
    ["refused_unverifiable", () => { db.seed("runs/r1", baseRun({ synthesizedStructuredReport: { s: Object.create({ geo: true }) } })); return null; }],
    ["held_by_human_review", () => { const d = decidedRun("approved"); db.seed("runs/r1", d); return legacyReviewedContent(d); }],
  ] as const)("%s: attempted once, that outcome once", async (outcome, seed) => {
    const ref = seed();
    db.writeLog = [];
    await evaluate(ref);
    expect(counters()).toEqual([["attempted"], [outcome]]);
  });

  it("a transaction that retries (a concurrent write between its read and commit) still counts once", async () => {
    db.seed("runs/r1", baseRun());
    let fired = false;
    db.hooks.afterTxReads = async () => {
      if (fired) return;
      fired = true;
      db.seed("runs/r1", { ...db.read("runs/r1")!, synthesizedAt: "2026-12-04T00:00:00.000Z" }); // excluded field: content unchanged
    };
    db.stats = { commits: 0, retries: 0, aborted: 0 };
    db.writeLog = [];
    await evaluate(legacyReviewedContent(baseRun()));
    expect(db.stats.retries).toBeGreaterThanOrEqual(1);
    expect(run().governanceStatus).toBe("approved");
    expect(counters()).toEqual([["attempted"], ["applied"]]);
  });

  it("the counter documents carry only a day and integer increments (no run, user, report or review data)", async () => {
    db.seed("runs/r1", baseRun({ question: "PRIVATE QUESTION TEXT" }));
    db.writeLog = [];
    await evaluate(legacyReviewedContent(baseRun({ question: "PRIVATE QUESTION TEXT" })));
    const docs = db.writeLog.filter((w) => w.path.startsWith("opsMetrics/"));
    for (const w of docs) {
      expect(w.path).toMatch(/^opsMetrics\/governanceEvaluation\/days\/\d{4}-\d{2}-\d{2}$/);
      expect(Object.keys(w.data).every((k) => k === "day" || ["attempted", "applied", "refused_stale", "refused_unverifiable", "held_by_human_review", "refused_run_deleted", "failed"].includes(k))).toBe(true);
      expect(JSON.stringify(w.data)).not.toMatch(/PRIVATE|r1|owner/);
    }
  });

  it("a failed counter write never affects the evaluation", async () => {
    db.seed("runs/r1", baseRun());
    db.hooks.failWrite = (w) => { if (w.path.startsWith("opsMetrics/")) throw new Error("metrics down"); };
    db.writeLog = [];
    await evaluate(legacyReviewedContent(baseRun()));
    expect(db.writeLog.some((w) => w.path.startsWith("opsMetrics/"))).toBe(false); // the failure really happened
    expect(run().governanceStatus).toBe("approved");
  });
});

describe("the automated supersession is recorded in the organization audit log", () => {
  it("one admin_audit_logs row in the same write: transition and ids only, no question text, reasons or comments", async () => {
    db.seed("runs/r1", baseRun({ status: "complete", userEmail: "owner@example.test", question: "PRIVATE QUESTION" }));
    await loadEvaluate().evaluateAndStoreGovernance({ runId: "r1", collection: "runs", input: INPUT, ownerUid: "owner", evaluatedContent: legacyReviewedContent(db.read("runs/r1")!) });
    db.writeLog = [];
    await storeSynthesisRespectingReview(db as never, "r1", { synthesizedStructuredReport: REPORT_V2 }, { forced: false });
    const rows = db.writeLog.filter((w) => w.path.startsWith("admin_audit_logs/"));
    expect(rows).toHaveLength(1);
    expect(rows[0].via).toBe("tx");
    expect(rows[0].data).toMatchObject({ runId: "r1", collection: "runs", runType: "research", action: "automated_status_superseded", byUid: "system", prevStatus: "approved", nextStatus: "needs_review", reason: "content_regenerated", runOwnerUid: "owner" });
    expect(JSON.stringify(rows[0].data)).not.toMatch(/PRIVATE|reasons|comment/i);
  });
});
