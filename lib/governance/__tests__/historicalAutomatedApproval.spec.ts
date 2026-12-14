/**
 * historical automated decisions, built from the EXACT document shape Production (6808b145) writes:
 * governanceMeta = evaluateGovernance's meta { policyVersion, evaluatedAt (ISO string), scoreFamily,
 * scoreThresholdsInEffect } — no evaluated-content digest, no evaluation id — and synthesizedAt = Timestamp.now().
 * Classification of an automated decision's version: VERIFIED (recorded digest equals the current content),
 * SUPERSEDED (provably about an earlier version), or UNVERIFIED (cannot be established). Only VERIFIED may read as an
 * approval of the current report; timestamps can prove supersession but never a binding.
 */
import { Timestamp } from "firebase-admin/firestore";
import { legacyDecisionProvenance, legacyPolicyReasonsBinding, legacyReviewedContent, legacyDecisionVersionState } from "@/lib/governance/legacyReviewBinding";
import { legacyDecisionLabel } from "@/lib/governance/legacyDecisionLabels";

const REPORT = { executiveSummary: "Production report", keyFindings: [{ claim: "A" }] };
const prodMeta = (evaluatedAt: string) => ({
  policyVersion: 3,
  evaluatedAt,
  scoreFamily: "research_synthesis_v1",
  scoreThresholdsInEffect: { minConsensusToAvoidReview: 60, minConsensusToAvoidReviewSource: "default" },
});
/** A legacy research run exactly as Production stores it after synthesis + automated evaluation. */
function prodRun(status: "approved" | "blocked" | "needs_review", opts: { evaluatedAt?: string; synthesizedAt?: Date | null; meta?: unknown } = {}) {
  const synthesizedAt = opts.synthesizedAt === undefined ? new Date("2026-11-20T10:00:00.000Z") : opts.synthesizedAt;
  return {
    userId: "owner-1",
    userEmail: "owner@example.test",
    question: "q",
    status: "complete",
    createdAt: Timestamp.fromDate(new Date("2026-11-20T09:59:00.000Z")),
    completedAt: Timestamp.fromDate(new Date("2026-11-20T09:59:30.000Z")),
    synthesizedStructuredReport: REPORT,
    schemaVersion: 1,
    synthesisInputHash: "h",
    ...(synthesizedAt ? { synthesizedAt: Timestamp.fromDate(synthesizedAt) } : {}),
    governanceStatus: status,
    governanceReasons: ["Consensus below threshold"],
    governanceMeta: opts.meta !== undefined ? opts.meta : prodMeta(opts.evaluatedAt ?? "2026-11-20T10:00:05.000Z"),
  } as Record<string, unknown>;
}
const label = (run: Record<string, unknown>) => {
  const p = legacyDecisionProvenance(run);
  return legacyDecisionLabel(run.governanceStatus as never, p.decidedBy, p.versionBinding).label;
};

describe("historical Production rows (no evaluated digest)", () => {
  it("normal order (evaluated after synthesis): UNVERIFIED — never read as an approval of the current report", () => {
    const run = prodRun("approved");
    expect(legacyReviewedContent(run)).not.toBeNull(); // the content itself is fingerprintable; no digest was recorded for the decision
    expect(legacyDecisionProvenance(run)).toEqual({ decidedBy: "policy", versionBinding: "not_bound" });
    expect(legacyPolicyReasonsBinding(run)).toBe("unknown");
    expect(label(run)).toBe("Approved by automated policy — approval version not verified; not confirmed for this report version");
  });
  it("re-synthesized after the evaluation (synthesizedAt > evaluatedAt): SUPERSEDED", () => {
    const run = prodRun("approved", { evaluatedAt: "2026-11-20T10:00:05.000Z", synthesizedAt: new Date("2026-11-21T08:00:00.000Z") });
    expect(legacyDecisionProvenance(run)).toEqual({ decidedBy: "policy", versionBinding: "not_current" });
    expect(legacyPolicyReasonsBinding(run)).toBe("earlier_version");
    expect(label(run)).toBe("An automated approval of an earlier version — not approved for this version");
  });
  it.each([
    ["no synthesizedAt", { synthesizedAt: null }],
    ["evaluatedAt unparseable", { evaluatedAt: "not-a-date" }],
    ["evaluatedAt equal to synthesizedAt", { evaluatedAt: "2026-11-20T10:00:00.000Z" }],
    ["no governanceMeta", { meta: null }],
    ["governanceMeta without evaluatedAt", { meta: { policyVersion: 3 } }],
  ])("%s: UNVERIFIED (timestamps cannot establish the version)", (_n, opts) => {
    const run = prodRun("approved", opts as never);
    expect(legacyDecisionProvenance(run)).toEqual({ decidedBy: "policy", versionBinding: "not_bound" });
    expect(label(run)).not.toMatch(/^Approved by automated policy — no human review$/);
  });
  it("a historical automated BLOCK stays a block (enforcement hold); its version is not claimed", () => {
    expect(label(prodRun("blocked"))).toBe("Blocked by automated policy — the report version it was evaluated against is not recorded");
    expect(label(prodRun("blocked", { synthesizedAt: new Date("2026-11-21T08:00:00.000Z") }))).toMatch(/^Blocked — an automated policy block on an earlier version remains in force/);
  });
  it("timestamps never create a binding: no digest is invented for a historical decision", () => {
    const run = prodRun("approved");
    expect(run.governanceMeta).not.toHaveProperty("evaluatedContent");
    expect(legacyDecisionProvenance(run).versionBinding).not.toBe("current");
    expect(legacyDecisionProvenance(run).versionBinding).not.toBeNull();
  });
});

describe("new records (this branch records the evaluated digest)", () => {
  it("VERIFIED only when the recorded digest equals the current content", () => {
    const base = prodRun("approved");
    const verified = { ...base, governanceMeta: { ...prodMeta("2026-11-20T10:00:05.000Z"), evaluatedContent: legacyReviewedContent(base) } };
    expect(legacyDecisionProvenance(verified)).toEqual({ decidedBy: "policy", versionBinding: null });
    expect(label(verified)).toBe("Approved by automated policy — no human review");
    const changed = { ...verified, synthesizedStructuredReport: { executiveSummary: "regenerated" } };
    expect(legacyDecisionProvenance(changed)).toEqual({ decidedBy: "policy", versionBinding: "not_current" });
  });
});

describe("every viewer of a historical (Production-shaped) automated approval", () => {
  it("status line: title and subtitle never present it as approved for this version", () => {
    jest.isolateModules(() => {
      jest.doMock("@/hooks/useUserPlan", () => ({ useUserPlan: () => ({ plan: "pro", governanceAssignedReviewerEmail: null }) }));
      jest.doMock("next/link", () => ({ __esModule: true, default: ({ children }: { children: unknown }) => children }));
      const { createElement } = require("react");
      const { renderToStaticMarkup } = require("react-dom/server");
      const { OrgGovernanceStatusLine } = require("@/components/governance/OrgGovernanceStatusLine");
      const run = prodRun("approved");
      const p = legacyDecisionProvenance(run);
      const html = renderToStaticMarkup(createElement(OrgGovernanceStatusLine, { status: "approved", governanceDecidedBy: p.decidedBy, governanceDecisionVersion: p.versionBinding }));
      expect(html).toContain("Governance: Approval version not verified");
      expect(html).toContain("not confirmed for this version");
      expect(html).not.toContain("Automatically approved by your organization");
    });
  });
  it("queue chip (from the queue's reasons binding) and the export / export-history label", () => {
    const { queueStatusChip } = jest.requireActual("@/components/governance/GovernanceDashboard");
    const run = prodRun("approved");
    expect(queueStatusChip({ governanceStatus: "approved", collection: "runs", reviewBinding: "none", governanceReasonsBinding: legacyPolicyReasonsBinding(run), governanceVersionState: legacyDecisionVersionState(run) }).label).toBe("Approval version not verified");
    const resynth = prodRun("approved", { synthesizedAt: new Date("2026-11-21T08:00:00.000Z") });
    expect(queueStatusChip({ governanceStatus: "approved", collection: "runs", reviewBinding: "none", governanceReasonsBinding: legacyPolicyReasonsBinding(resynth), governanceVersionState: legacyDecisionVersionState(resynth) }).label).toBe("Not approved for this version");
    // A NEW export of this run records the provenance at export time; its PDF/DOCX wording and the export-history line.
    const { governanceStatusDisplay } = jest.requireActual("@/lib/adaptiveSchema/exportContentDerivation");
    const { governanceLabel } = jest.requireActual("@/components/adaptive/exportHistoryFormat");
    const status = { family: "legacy", status: "approved", approval: legacyDecisionProvenance(run) };
    expect(governanceStatusDisplay({ governanceStatusAtExport: status } as never).label).toBe("Approved by automated policy — approval version not verified; not confirmed for this report version");
    expect(governanceLabel(status as never)).toBe("Approved by automated policy — approval version not verified; not confirmed for this report version");
  });
});

it("an evaluation applied by the update-time check (no digest) is never verified; a later supersession still marks it earlier-version", () => {
  const applied = { ...prodRun("approved"), governanceMeta: { ...prodMeta("2026-11-20T10:00:05.000Z"), revisionCheck: "update_time", evaluatedContent: null } };
  expect(legacyDecisionProvenance(applied)).toEqual({ decidedBy: "policy", versionBinding: "not_bound" });
  expect(legacyDecisionVersionState(applied)).toBe("unverified");
  const superseded = { ...applied, governanceStatus: "needs_review", governanceMeta: { ...(applied.governanceMeta as object), automatedSuperseded: { pending: true, priorStatus: "approved" } } };
  expect(legacyPolicyReasonsBinding(superseded)).toBe("earlier_version");
  const heldBlock = { ...superseded, governanceStatus: "blocked" };
  expect(legacyDecisionProvenance(heldBlock)).toEqual({ decidedBy: "policy", versionBinding: "not_current" });
});
