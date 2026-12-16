/**
 * Universal approval provenance.
 *
 * Invariant: no screen, export or API-derived approval presentation claims a CURRENT approval without evidence that the
 * decision covers the current report version. Only a recorded content digest equal to the current content establishes
 * VERIFIED; timestamps may prove SUPERSEDED, never VERIFIED; anything else is UNVERIFIED. Missing provenance fails closed.
 *
 * Fixtures are the exact shapes Production (6808b145) stores:
 *  - automated: governanceMeta = { policyVersion, evaluatedAt (ISO), scoreFamily, scoreThresholdsInEffect }, no digest;
 *  - human (reviewer or admin override): governanceReviewedBy (uid), governanceReviewedAt (ISO), governanceReviewComment,
 *    no governanceReviewedContent;
 *  - synthesizedAt = Timestamp.now() of the synthesis write.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Timestamp } from "firebase-admin/firestore";
import {
  bindLegacyReviewFields,
  legacyDecisionProvenance,
  legacyDecisionVersionState,
  legacyPolicyReasonsBinding,
  legacyReviewBinding,
  legacyReviewedContent,
  governanceVersionStateFor,
  supersedeAutomatedStatusForNewContent,
} from "@/lib/governance/legacyReviewBinding";
import { governanceStatusPresentation } from "@/lib/governance/approvalPresentation";
import { legacyDecisionLabel } from "@/lib/governance/legacyDecisionLabels";

jest.mock("@/hooks/useUserPlan", () => ({ useUserPlan: () => ({ plan: "full", governanceAssignedReviewerEmail: null }) }));
jest.mock("next/link", () => ({ __esModule: true, default: ({ children }: { children: unknown }) => children }));

const REPORT = { executiveSummary: "Production report", keyFindings: [{ claim: "A" }] };
const META = (evaluatedAt: string) => ({ policyVersion: 3, evaluatedAt, scoreFamily: "research_synthesis_v1", scoreThresholdsInEffect: { minConsensusToAvoidReview: 60, minConsensusToAvoidReviewSource: "default" } });
function base(synthesizedAt: string | null = "2026-11-20T10:00:00.000Z"): Record<string, unknown> {
  return {
    userId: "owner-1",
    userEmail: "owner@example.test",
    question: "q",
    status: "complete",
    createdAt: Timestamp.fromDate(new Date("2026-11-20T09:59:00.000Z")),
    synthesizedStructuredReport: REPORT,
    schemaVersion: 1,
    ...(synthesizedAt ? { synthesizedAt: Timestamp.fromDate(new Date(synthesizedAt)) } : {}),
  };
}
/** A historical human decision (Production: no digest). */
function humanRun(status: "approved" | "blocked" | "needs_review", reviewedAt: unknown, synthesizedAt: string | null = "2026-11-20T10:00:00.000Z") {
  return { ...base(synthesizedAt), governanceStatus: status, governanceReviewedBy: "reviewer-1", governanceReviewedAt: reviewedAt, governanceReviewComment: "Checked the sources.", governanceMeta: META("2026-11-20T10:00:05.000Z") } as Record<string, unknown>;
}
/** A historical automated decision (Production: no digest). */
function policyRun(status: "approved" | "blocked", evaluatedAt: unknown, synthesizedAt: string | null = "2026-11-20T10:00:00.000Z", extraMeta: Record<string, unknown> = {}) {
  return { ...base(synthesizedAt), governanceStatus: status, governanceReasons: ["Consensus below threshold"], governanceMeta: { ...META(evaluatedAt as string), evaluatedAt, ...extraMeta } } as Record<string, unknown>;
}

describe("historical HUMAN decisions", () => {
  it("reviewed AFTER the last synthesis, no digest: UNVERIFIED — 'Human approval not tied to a verified report version'", () => {
    const run = humanRun("approved", "2026-11-20T11:00:00.000Z");
    expect(legacyReviewBinding(run)).toBe("unbound");
    expect(legacyDecisionVersionState(run)).toBe("unverified");
    const p = legacyDecisionProvenance(run);
    expect(legacyDecisionLabel("approved", p.decidedBy, p.versionBinding).label).toBe("Human approval not tied to a verified report version");
  });
  it("synthesised AFTER the review (the report changed since): SUPERSEDED — shown as history, never as covering this version", () => {
    const run = humanRun("approved", "2026-11-20T09:59:50.000Z");
    expect(legacyReviewBinding(run)).toBe("content_changed");
    expect(legacyDecisionVersionState(run)).toBe("superseded");
    const p = legacyDecisionProvenance(run);
    expect(p).toEqual({ decidedBy: "human", versionBinding: "not_current" });
    expect(legacyDecisionLabel("approved", p.decidedBy, p.versionBinding).label).toMatch(/earlier version — not approved for this version/);
  });
  it("equal timestamps are not proof of a change: UNVERIFIED, not superseded and never verified", () => {
    const run = humanRun("approved", "2026-11-20T10:00:00.000Z");
    expect(legacyDecisionVersionState(run)).toBe("unverified");
  });
  it.each([
    ["missing review time", undefined],
    ["non-ISO review time", "Nov 20, 2026"],
    ["calendar-invalid review time (Feb 31)", "2026-02-31T10:00:00.000Z"],
    ["hour 24", "2026-11-20T24:00:00.000Z"],
    ["second 60", "2026-11-20T09:59:60.000Z"],
    ["a number", 1763632790000],
  ])("ambiguous metadata (%s): UNVERIFIED — never inferred either way", (_n, reviewedAt) => {
    expect(legacyDecisionVersionState(humanRun("approved", reviewedAt))).toBe("unverified");
  });
  it("no synthesis time recorded: UNVERIFIED", () => {
    expect(legacyDecisionVersionState(humanRun("approved", "2026-11-20T09:00:00.000Z", null))).toBe("unverified");
  });
  it("a decision bound by digest to exactly this content: VERIFIED; any content change: SUPERSEDED", () => {
    const run = { ...humanRun("approved", "2026-11-20T11:00:00.000Z") };
    Object.assign(run, bindLegacyReviewFields(run));
    expect(legacyDecisionVersionState(run)).toBe("verified");
    expect(legacyDecisionVersionState({ ...run, synthesizedStructuredReport: { executiveSummary: "edited" } })).toBe("superseded");
  });
  it("no digest is ever constructed for a historical decision from the current content", () => {
    const run = humanRun("approved", "2026-11-20T11:00:00.000Z");
    const before = JSON.stringify(run);
    legacyDecisionVersionState(run);
    legacyDecisionProvenance(run);
    expect(JSON.stringify(run)).toBe(before);
    expect(run.governanceReviewedContent).toBeUndefined();
  });
  it("a historical human BLOCK of unknown version stays a block on every surface (never bypassed)", () => {
    for (const at of ["2026-11-20T11:00:00.000Z", "2026-11-20T09:00:00.000Z", undefined]) {
      const run = humanRun("blocked", at);
      expect(run.governanceStatus).toBe("blocked");
      const v = legacyDecisionVersionState(run);
      expect(v).not.toBe("verified");
      expect(governanceStatusPresentation("blocked", v)!.label).toBe("Blocked");
      const p = legacyDecisionProvenance(run);
      expect(legacyDecisionLabel("blocked", p.decidedBy, p.versionBinding).label).toMatch(/^Blocked/);
    }
  });
});

describe("historical AUTOMATED decisions (timestamps never verify)", () => {
  it("evaluated after synthesis, no digest: UNVERIFIED", () => {
    expect(legacyDecisionVersionState(policyRun("approved", "2026-11-20T10:00:05.000Z"))).toBe("unverified");
  });
  it("synthesised after evaluation: SUPERSEDED", () => {
    expect(legacyDecisionVersionState(policyRun("approved", "2026-11-20T09:59:00.000Z"))).toBe("superseded");
  });
  it("an update-time revision check (no digest) and no recorded supersession: UNVERIFIED, not verified", () => {
    const run = policyRun("approved", "2026-11-20T10:00:05.000Z", "2026-11-20T10:00:00.000Z", { revisionCheck: "update_time" });
    expect(legacyPolicyReasonsBinding(run)).toBe("unknown");
    expect(legacyDecisionVersionState(run)).toBe("unverified");
  });
  it("a calendar-invalid evaluation time never proves anything: UNVERIFIED", () => {
    expect(legacyDecisionVersionState(policyRun("approved", "2026-02-31T10:00:00.000Z", "2026-03-01T00:00:00.000Z"))).toBe("unverified");
  });
  it("a recorded evaluated digest equal to the content: VERIFIED", () => {
    const run = policyRun("approved", "2026-11-20T10:00:05.000Z");
    (run.governanceMeta as Record<string, unknown>).evaluatedContent = legacyReviewedContent(run);
    expect(legacyDecisionVersionState(run)).toBe("verified");
  });
  it("claims and videos are single-version records; research runs never take that shortcut", () => {
    expect(governanceVersionStateFor("verifications", { governanceStatus: "approved" })).toBe("verified");
    expect(governanceVersionStateFor("videoVerifications", { governanceStatus: "blocked" })).toBe("verified");
    expect(governanceVersionStateFor("verifications", { governanceStatus: "needs_review" })).toBeNull();
    expect(governanceVersionStateFor("runs", policyRun("approved", "2026-11-20T10:00:05.000Z"))).toBe("unverified");
  });
});

describe("a re-opened supersession never keeps an earlier closure's resolution keys", () => {
  /** Firestore set(..., { merge: true }) semantics for nested maps. */
  const deepMerge = (a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...a };
    for (const [k, v] of Object.entries(b)) {
      out[k] = v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" ? deepMerge(out[k] as Record<string, unknown>, v as Record<string, unknown>) : v;
    }
    return out;
  };
  it("after an evaluation closed the earlier record, the next supersession's merged record reads as open only", () => {
    const run = policyRun("approved", "2026-11-20T10:00:05.000Z");
    (run.governanceMeta as Record<string, unknown>).evaluatedContent = legacyReviewedContent(run);
    (run.governanceMeta as Record<string, unknown>).automatedSuperseded = { pending: false, resolvedAt: "2026-11-20T10:00:06.000Z", resolvedByEvaluationId: "ev-1", resolvedBy: "human_decision" };
    const after = { ...run, synthesizedStructuredReport: { executiveSummary: "v2" } };
    const s = supersedeAutomatedStatusForNewContent(run, after, "2026-11-21T00:00:00.000Z", "content_regenerated");
    expect(s).not.toBeNull();
    const merged = deepMerge(run, s!.patch);
    const rec = (merged.governanceMeta as Record<string, Record<string, unknown>>).automatedSuperseded;
    expect(rec.pending).toBe(true);
    expect(rec.resolvedAt ?? null).toBeNull();
    expect(rec.resolvedBy ?? null).toBeNull();
    expect(rec.resolvedByEvaluationId ?? null).toBeNull();
  });
});

describe("D — fail-closed rendering on every reader category", () => {
  const { OrgGovernanceStatusLine } = jest.requireActual("@/components/governance/OrgGovernanceStatusLine");
  const { GovernanceChip } = jest.requireActual("@/components/shared/GovernanceChip");
  const { queueStatusChip } = jest.requireActual("@/components/governance/GovernanceDashboard");
  const { adminGovernanceStatusText } = jest.requireActual("@/components/admin/AdminRunsTab");
  const line = (p: Record<string, unknown>) => renderToStaticMarkup(createElement(OrgGovernanceStatusLine, { status: "approved", ...p })).replace(/<[^>]+>/g, " ");
  const chip = (p: Record<string, unknown>) => renderToStaticMarkup(createElement(GovernanceChip, { status: "approved", ...p }));

  it("result-page title: first render / team member / failed or unauthorised read (no provenance at all) is never 'Approved'", () => {
    const t = line({});
    expect(t).toContain("Governance: Approval version not verified");
    expect(t).not.toContain("Governance: Approved");
  });
  it("result-page title: human decision without a verified version", () => {
    const t = line({ governanceDecidedBy: "human", governanceReviewBinding: "unbound", governanceVersionState: "unverified", governanceReviewedByUid: "reviewer-1", governanceReviewedAt: "2026-11-20T11:00:00.000Z" });
    expect(t).toContain("Governance: Human approval not tied to a verified report version");
    expect(t).toMatch(/Reviewed by/); // the reviewer is preserved
  });
  it("result-page title: a historical human approval of an earlier version keeps reviewer and date as history", () => {
    const t = line({ governanceDecidedBy: "human", governanceReviewBinding: "content_changed", governanceVersionState: "superseded", governanceReviewedByUid: "reviewer-1", governanceReviewedAt: "2026-11-20T09:00:00.000Z" });
    expect(t).not.toContain("Governance: Approved");
    expect(t).toMatch(/An earlier version was approved by reviewer-1 · .*that decision does not cover this version/);
  });
  it("result-page title: verified only with the server's 'verified'", () => {
    expect(line({ governanceDecidedBy: "policy", governanceVersionState: "verified" })).toContain("Governance: Approved");
    for (const v of ["unverified", "superseded", "VERIFIED", "current", null, undefined]) expect(line({ governanceDecidedBy: "policy", governanceVersionState: v })).not.toContain("Governance: Approved");
  });
  it("awaiting review promises no reviewer assessment", () => {
    const t = renderToStaticMarkup(createElement(OrgGovernanceStatusLine, { status: "needs_review" })).replace(/<[^>]+>/g, " ");
    expect(t).toContain("Governance: Awaiting review");
    expect(t).not.toMatch(/reviewer will assess/i);
  });
  it("shared chip (History, workspace cards, team lists): no version state → 'Approval not verified'", () => {
    expect(chip({})).toContain(">Approval not verified<");
    expect(chip({ versionState: "superseded" })).toContain(">Earlier version approved<");
    expect(chip({ versionState: "verified" })).toContain(">Approved<");
  });
  it("queue chip, Actions-cell and modal label: research rows without a version state (incl. a failed full read) are never 'Approved'", () => {
    expect(queueStatusChip({ governanceStatus: "approved", collection: "runs" }).label).toBe("Approval version not verified");
    expect(queueStatusChip({ governanceStatus: "approved", collection: "runs", reviewBinding: "unbound", governanceVersionState: "unverified" }).label).toBe("Approval version not verified");
    expect(queueStatusChip({ governanceStatus: "approved", collection: "runs", governanceVersionState: "superseded" }).label).toBe("Not approved for this version");
    expect(queueStatusChip({ governanceStatus: "approved", collection: "runs", governanceVersionState: "verified" }).label).toBe("Approved");
    expect(queueStatusChip({ governanceStatus: "blocked", collection: "runs" }).label).toBe("Blocked (version not verified)");
    expect(queueStatusChip({ governanceStatus: "approved", collection: "verifications" }).label).toBe("Approved");
  });
  it("admin list and detail: never the bare 'approved' without a verified version", () => {
    expect(adminGovernanceStatusText("approved", undefined)).toBe("approved · version not verified");
    expect(adminGovernanceStatusText("approved", "superseded")).toBe("approved · earlier version");
    expect(adminGovernanceStatusText("approved", "verified")).toBe("approved");
    expect(adminGovernanceStatusText("blocked", "unverified")).toBe("blocked · version not verified");
    expect(adminGovernanceStatusText("needs_review", undefined)).toBe("needs_review");
    expect(adminGovernanceStatusText(null, undefined)).toBe("none");
  });
  it("export history and review screens: a snapshot without recorded provenance — every Production rendition — is not worded as an approval on screen", () => {
    const l = legacyDecisionLabel("approved", "unrecorded", null, "screen").label;
    expect(l).toBe("Approval not verified for this report version — approval basis not recorded");
    expect(l).not.toMatch(/^Approved/);
    const { governanceLabel } = jest.requireActual("@/components/adaptive/exportHistoryFormat");
    expect(governanceLabel({ family: "legacy", status: "approved" })).toBe(l);
  });
  it("a re-rendered historical PDF/DOCX keeps the wording it was issued with (byte-identical re-render), which already says the basis was not recorded", () => {
    expect(legacyDecisionLabel("approved", "unrecorded", null).label).toBe("Reviewed and approved"); // Production-issued wording
  });
});

describe("D — API projections carry the authoritative version state", () => {
  it("run summaries (History, workspace, team project lists): the classification of the stored run", () => {
    const { toRunSummaryBase } = jest.requireActual("@/lib/runs/runSummary");
    expect(toRunSummaryBase("r1", policyRun("approved", "2026-11-20T10:00:05.000Z")).governanceVersionState).toBe("unverified");
    expect(toRunSummaryBase("r2", humanRun("approved", "2026-11-20T09:00:00.000Z")).governanceVersionState).toBe("superseded");
    expect(toRunSummaryBase("r3", { ...base(), governanceStatus: "needs_review" }).governanceVersionState).toBeUndefined();
  });
  it("run read payload (result page, owner / reviewer / team views)", async () => {
    const { buildRunReadPayload } = jest.requireActual("@/lib/runs/runReadPayload");
    const resolveReviewRouting = async () => "not_configured";
    const p = await buildRunReadPayload({ mayReadDecisionContent: true, runId: "r1", data: humanRun("approved", "2026-11-20T11:00:00.000Z"), viewerRole: "team_member", resolveReviewRouting });
    expect(p.governanceStatus).toBe("approved");
    expect(p.governanceVersionState).toBe("unverified");
    const q = await buildRunReadPayload({ mayReadDecisionContent: true, runId: "r1", data: { ...base(), governanceStatus: "needs_review" }, viewerRole: "owner", resolveReviewRouting });
    expect("governanceVersionState" in q).toBe(false);
  });
});
